import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadNarratorConfig, narrationConfigPath } from "./config.js";
import { NarrationBuffer } from "./buffer.js";
import { RETRO_SYSTEM_PROMPT, STALE_SUCCESS_RETRY_PROMPT, liveSystemPrompt, liveUserMessage, retrospectiveUserMessage } from "./prompts.js";
import { generateNarrationText } from "./summarize.js";
import { NARRATION_LIVE_MAX_WORDS, NARRATION_MAX_SUMMARY_LENGTH, NARRATION_METADATA_VERSION, NARRATION_NAMESPACE, NARRATOR_STYLES, SESSION_UI_METADATA_CUSTOM_TYPE, cleanNarrationText, clipHeadTail, clipWords, narratorConfigured, redactSecrets, resolveNarratorConfig, } from "../shared/narration.js";
const TICK_MS = 1_000;
const REQUEST_TIMEOUT_MS = 20_000;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const TOOL_PROGRESS_MIN_MS = 2_000;
const MAX_RECORD_BYTES = 15_000;
const RECORD_RETRO_STEPS = [4_000, 2_000, 1_000, 0];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function getString(value, key) {
    if (!isRecord(value))
        return undefined;
    const found = value[key];
    return typeof found === "string" ? found : undefined;
}
function getBoolean(value, key) {
    if (!isRecord(value))
        return undefined;
    const found = value[key];
    return typeof found === "boolean" ? found : undefined;
}
/** Text from a message's string or content-block form, clipped for prompts. */
function messageText(message, limit = 1_200) {
    if (!isRecord(message))
        return "";
    const content = message["content"];
    if (typeof content === "string")
        return content.slice(0, limit);
    if (!Array.isArray(content))
        return "";
    const parts = [];
    for (const part of content) {
        if (getString(part, "type") === "text") {
            const text = getString(part, "text");
            if (text !== undefined)
                parts.push(text);
        }
    }
    return parts.join(" ").slice(0, limit);
}
function valueText(value, limit) {
    if (value === undefined || value === null)
        return "";
    if (typeof value === "string")
        return value.slice(0, limit);
    try {
        return JSON.stringify(value).slice(0, limit);
    }
    catch {
        return "";
    }
}
function toolResultText(result, limit) {
    const content = isRecord(result) ? result["content"] : undefined;
    let text;
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (getString(part, "type") === "text") {
                const value = getString(part, "text");
                if (value !== undefined)
                    parts.push(value);
            }
        }
        if (parts.length > 0)
            text = parts.join(" ");
    }
    if (text === undefined) {
        if (typeof result === "string")
            text = result;
        else {
            try {
                text = JSON.stringify(result) ?? "";
            }
            catch {
                text = String(result);
            }
        }
    }
    // Preserve the outcome tail: startup noise at the head often hides the final error.
    return clipHeadTail(text, limit);
}
function normalize(value) {
    return value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim();
}
function tokens(value) {
    const normalized = normalize(value);
    return new Set(normalized === "" ? [] : normalized.split(" "));
}
function jaccard(left, right) {
    const first = tokens(left);
    const second = tokens(right);
    if (first.size === 0 || second.size === 0)
        return 0;
    let shared = 0;
    for (const token of first)
        if (second.has(token))
            shared += 1;
    return shared / (first.size + second.size - shared);
}
function duplicate(previous, next) {
    if (previous === undefined)
        return false;
    const left = normalize(previous);
    const right = normalize(next);
    if (left === "" || right === "")
        return false;
    return left === right || jaccard(left, right) >= 0.7;
}
/**
 * Strips a leaked subject opener ("The agent is analyzing…") so the line starts with
 * its action verb. Conservative: only known boilerplate subjects and their auxiliaries.
 */
const SUBJECT_OPENER_RE = /^(?:the\s+)?(?:agent|system|session|assistant|user|repo|repository|latest\s+(?:state|update|activity|development|findings)|current\s+activity|recent\s+activity)(?:\s+(?:is|was|has|have|now|currently|just|appears|seems|remains))?\s+/iu;
export function stripSubjectOpener(value) {
    const match = SUBJECT_OPENER_RE.exec(value);
    if (match === null)
        return value;
    const rest = value.slice(match[0].length);
    if (rest === "")
        return value;
    return `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
}
/** Prefer the actual command from tool args over the raw JSON blob. */
function toolDetailText(toolName, args) {
    if (isRecord(args)) {
        const command = args["command"];
        if (typeof command === "string" && command.trim() !== "")
            return `${toolName}: ${command.trim().slice(0, 800)}`;
    }
    const text = valueText(args, 800);
    return text === "" ? toolName : `${toolName}: ${text}`;
}
/** Prompt examples the live model might recite instead of summarizing. */
const LIVE_PROMPT_EXAMPLES = ["Bypassing the retry cache in judge.py.", "Found the cached result breaking retries."];
const ANTI_ECHO_RETRY_PROMPT = "Your previous reply copied the format examples from the instructions. Describe the newest activity in your own words; never reuse example wording.";
export function echoesExample(summary) {
    const normalized = normalize(summary);
    return LIVE_PROMPT_EXAMPLES.some((example) => jaccard(example, summary) >= 0.6 || normalized.includes(normalize(example).slice(0, 32)));
}
/** A success-shaped line is suspicious after an unhandled failure. */
function looksLikeStaleSuccess(summary) {
    return /\b(started|running|success(?:fully)?|ready|listening|launched|startup)\b/iu.test(summary)
        && !/\b(fail|error|retry|investigat|debug|troubleshoot|stopped|crashed)\b/iu.test(summary);
}
function errorBody(message) {
    const lines = message.split(/\r?\n/u);
    // Provider failures sometimes prepend HTTP status/header lines; publish only body text.
    const body = lines.filter((line) => !/^\s*(?:HTTP\/|authorization\s*:|proxy-authorization\s*:|www-authenticate\s*:|cookie\s*:|set-cookie\s*:|x-[a-z0-9-]+\s*:|api[-_]?key\s*:)/iu.test(line));
    const joined = body.join(" ").trim();
    return joined === "" ? message : joined;
}
function boundedError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const body = errorBody(message)
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [redacted]")
        .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gu, "[redacted]")
        .replace(/\b(api[-_]?key|token|secret|password)\s*[=:]\s*\S+/giu, "$1=[redacted]");
    return body.replace(/\s+/gu, " ").trim().slice(0, 300);
}
function fitsMetadata(bytes) {
    return bytes <= MAX_RECORD_BYTES;
}
function byteLength(value) {
    return new TextEncoder().encode(JSON.stringify(value)).length;
}
/** Keep the published entry under the host's 16 KiB public-metadata cap by trimming text. */
function fitRecord(record) {
    if (fitsMetadata(byteLength(record)))
        return record;
    for (const retroLimit of RECORD_RETRO_STEPS) {
        for (const summaryLimit of [400, 200, 0]) {
            const agent = { ...record.agent };
            if (agent.retrospective !== undefined) {
                if (retroLimit === 0)
                    delete agent.retrospective;
                else
                    agent.retrospective = agent.retrospective.slice(0, retroLimit);
            }
            if (agent.summary !== undefined) {
                if (summaryLimit === 0)
                    delete agent.summary;
                else
                    agent.summary = agent.summary.slice(0, summaryLimit);
            }
            const candidate = { ...record, agent };
            if (fitsMetadata(byteLength(candidate)))
                return candidate;
        }
    }
    const { retrospective: _retro, summary: _summary, ...agent } = record.agent;
    return { ...record, agent };
}
function saveConfig(path, config) {
    return mkdir(dirname(path), { recursive: true })
        .then(() => writeFile(path, `${JSON.stringify(config, null, 1)}\n`, "utf8"));
}
/** Narration for one Pi session, published only as browser-public session metadata. */
export default function narrationExtension(pi) {
    let ctx;
    let state;
    let config = resolveNarratorConfig(undefined);
    let ticker;
    const metrics = { succeeded: 0, failed: 0, suppressedDuplicates: 0, skippedUnchanged: 0, lastLatencyMs: undefined, lastError: undefined };
    const publish = () => {
        if (ctx === undefined || state === undefined)
            return;
        const row = {
            sessionId: state.sessionId,
            name: state.name,
            subagent: state.subagent,
            status: state.status,
            ...(state.summary === undefined ? {} : { summary: state.summary }),
            ...(state.summaryAt === undefined ? {} : { summaryAt: state.summaryAt }),
            startedAt: state.startedAt,
            ...(state.completedAt === undefined ? {} : { completedAt: state.completedAt }),
            ...(state.retrospective === undefined ? {} : { retrospective: state.retrospective }),
            retrospectiveState: state.retrospectiveState,
        };
        const record = fitRecord({
            v: NARRATION_METADATA_VERSION,
            sessionId: state.sessionId,
            executionId: state.executionId,
            updatedAt: Date.now(),
            agent: row,
            metrics: {
                succeeded: metrics.succeeded,
                failed: metrics.failed,
                suppressedDuplicates: metrics.suppressedDuplicates,
                skippedUnchanged: metrics.skippedUnchanged,
                ...(metrics.lastLatencyMs === undefined ? {} : { lastLatencyMs: metrics.lastLatencyMs }),
                ...(metrics.lastError === undefined ? {} : { lastError: metrics.lastError }),
            },
        });
        // Repeat snapshots are pure session-file growth: only publish when the row or metrics changed.
        const signature = JSON.stringify({ executionId: record.executionId, agent: record.agent, metrics: record.metrics });
        if (signature === state.lastPublishedSignature)
            return;
        state.lastPublishedSignature = signature;
        // Plain custom entries are display/state data: they never enter LLM context.
        pi.appendEntry(SESSION_UI_METADATA_CUSTOM_TYPE, {
            version: 1,
            metadata: { [NARRATION_NAMESPACE]: record },
        });
        state.lastPublishedAt = Date.now();
    };
    const resetExecution = (userRequest) => {
        if (state === undefined)
            return;
        state.abort?.abort(new Error("Narration execution reset"));
        state.turnSeq += 1;
        state.executionId = `${state.sessionId}#${String(state.turnSeq)}`;
        state.status = "active";
        // Keep runActive: the run lifecycle owns it, and clearing it here makes the
        // mid-run steering branch below unreachable.
        state.awaitingTurnPrompt = false;
        state.startedAt = Date.now();
        state.completedAt = undefined;
        state.summary = undefined;
        state.summaryAt = undefined;
        state.retrospective = undefined;
        state.retrospectiveState = "none";
        state.lastUserRequest = userRequest.slice(0, 1_200);
        state.lastSummarizedHash = undefined;
        state.lastSignalWatermark = state.buffer.signalWatermark();
        state.consecutiveFailures = 0;
        state.backoffUntil = 0;
        state.failureSeq = 0;
        state.handledFailureSeq = 0;
        state.lastFailureLabel = undefined;
        state.toolProgressAt.clear();
        state.dirty = false;
        state.buffer.reset(state.startedAt, config.inputTokenBudget);
        state.buffer.appendUser(userRequest, state.startedAt);
        state.dirty = true;
        publish();
    };
    const completeExecution = (status) => {
        if (state === undefined)
            return;
        state.runActive = false;
        if (status === "cancelled" || state.status === "active")
            state.status = status;
        state.completedAt = Date.now();
        state.retrospectiveState = config.retrospectiveEnabled && state.buffer.hasContent() ? "pending" : "none";
        publish();
    };
    const failExecution = (reason) => {
        if (state === undefined)
            return;
        state.failureSeq += 1;
        state.lastFailureLabel = "assistant response failed";
        state.status = "failed";
        state.completedAt = state.completedAt ?? Date.now();
        state.buffer.appendStatus(`error: ${boundedError(reason)}`, Date.now());
        state.dirty = true;
        metrics.lastError = boundedError(reason);
        publish();
    };
    const requestRef = () => {
        if (config.provider === undefined || config.modelId === undefined)
            return undefined;
        return { provider: config.provider, modelId: config.modelId };
    };
    const dispatchLive = async (current) => {
        const ref = requestRef();
        if (ctx === undefined || ref === undefined || current.inFlight)
            return;
        current.inFlight = true;
        current.dirty = false;
        const controller = new AbortController();
        current.abort = controller;
        const executionId = current.executionId;
        const hash = current.buffer.inputHash();
        const started = Date.now();
        const requestFailureSeq = current.failureSeq;
        try {
            const outcome = await generateNarrationText(ctx.modelRegistry, ref, {
                systemPrompt: liveSystemPrompt(config),
                userMessage: liveUserMessage({
                    digest: current.buffer.liveDigest(),
                    ...(current.lastUserRequest === undefined ? {} : { userRequest: current.lastUserRequest }),
                }),
                maxTokens: config.liveOutputTokens,
                timeoutMs: REQUEST_TIMEOUT_MS,
                signal: controller.signal,
            });
            if (current.executionId !== executionId || state !== current)
                return;
            metrics.succeeded += 1;
            metrics.lastLatencyMs = Date.now() - started;
            metrics.lastError = undefined;
            current.consecutiveFailures = 0;
            current.backoffUntil = 0;
            current.lastSummarizedHash = hash;
            const normalized = clipWords(stripSubjectOpener(cleanNarrationText(redactSecrets(outcome.text), NARRATION_MAX_SUMMARY_LENGTH) ?? ""), NARRATION_LIVE_MAX_WORDS);
            const normalizedFinal = normalized === "" ? undefined : normalized;
            if (normalizedFinal === undefined) {
                metrics.failed += 1;
                metrics.lastError = "Narration model returned no usable text";
                publish();
                return;
            }
            let summary = normalizedFinal;
            if (echoesExample(summary)) {
                // The model recited a prompt example; retry once with an anti-echo instruction,
                // then discard rather than publish the recital.
                const echoRetryOutcome = await generateNarrationText(ctx.modelRegistry, ref, {
                    systemPrompt: `${liveSystemPrompt(config)}\n\n${ANTI_ECHO_RETRY_PROMPT}`,
                    userMessage: liveUserMessage({
                        digest: current.buffer.recentDigest(),
                        ...(current.lastUserRequest === undefined ? {} : { userRequest: current.lastUserRequest }),
                    }),
                    maxTokens: config.liveOutputTokens,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    signal: controller.signal,
                });
                if (current.executionId !== executionId || state !== current)
                    return;
                metrics.lastLatencyMs = Date.now() - started;
                current.lastSummarizedHash = current.buffer.inputHash();
                const echoRetry = clipWords(stripSubjectOpener(cleanNarrationText(redactSecrets(echoRetryOutcome.text), NARRATION_MAX_SUMMARY_LENGTH) ?? ""), NARRATION_LIVE_MAX_WORDS) ?? "";
                if (echoRetry === "" || echoesExample(echoRetry)) {
                    metrics.failed += 1;
                    metrics.lastError = "Narration model echoed prompt examples";
                    publish();
                    return;
                }
                summary = echoRetry;
            }
            const isDuplicate = duplicate(current.summary, summary) || current.buffer.breadcrumbsList().some((breadcrumb) => duplicate(breadcrumb, summary));
            const staleRisk = current.failureSeq > current.handledFailureSeq && (isDuplicate || looksLikeStaleSuccess(summary));
            if (staleRisk) {
                // One deterministic retry with only the latest activity and no previous-summary anchor.
                const retryFailureSeq = current.failureSeq;
                const retryHash = current.buffer.inputHash();
                const retryOutcome = await generateNarrationText(ctx.modelRegistry, ref, {
                    systemPrompt: `${liveSystemPrompt(config)}\n\n${STALE_SUCCESS_RETRY_PROMPT}`,
                    userMessage: liveUserMessage({
                        digest: current.buffer.recentDigest(),
                        ...(current.lastUserRequest === undefined ? {} : { userRequest: current.lastUserRequest }),
                    }),
                    maxTokens: config.liveOutputTokens,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    signal: controller.signal,
                });
                if (current.executionId !== executionId || state !== current)
                    return;
                metrics.lastLatencyMs = Date.now() - started;
                current.lastSummarizedHash = retryHash;
                current.lastSignalWatermark = current.buffer.signalWatermark();
                const retrySummary = clipWords(stripSubjectOpener(cleanNarrationText(redactSecrets(retryOutcome.text), NARRATION_MAX_SUMMARY_LENGTH) ?? ""), NARRATION_LIVE_MAX_WORDS) || undefined;
                const retryDuplicate = retrySummary !== undefined
                    && (duplicate(current.summary, retrySummary) || current.buffer.breadcrumbsList().some((breadcrumb) => duplicate(breadcrumb, retrySummary)));
                summary = retrySummary !== undefined && !retryDuplicate && !looksLikeStaleSuccess(retrySummary)
                    ? retrySummary
                    : clipWords(cleanNarrationText(`${current.lastFailureLabel ?? "A failure"} — reviewing the failure.`, NARRATION_MAX_SUMMARY_LENGTH), NARRATION_LIVE_MAX_WORDS)
                        ?? "A failure interrupted the latest step.";
                current.handledFailureSeq = retryFailureSeq;
            }
            else if (isDuplicate && !current.buffer.hasNewSignalSince(current.lastSignalWatermark)) {
                // Paraphrase drift with no completed tool, status, or steering event since the
                // last summary: real repetition, not progress. Suppress it.
                metrics.suppressedDuplicates += 1;
                publish();
                return;
            }
            else {
                current.handledFailureSeq = requestFailureSeq;
            }
            current.summary = summary;
            current.summaryAt = Date.now();
            current.lastSignalWatermark = current.buffer.signalWatermark();
            current.buffer.recordBreadcrumb(summary);
            publish();
        }
        catch (error) {
            if (current.executionId !== executionId || state !== current)
                return;
            metrics.failed += 1;
            metrics.lastError = boundedError(error);
            current.consecutiveFailures += 1;
            current.backoffUntil = Date.now() + Math.min(BACKOFF_INITIAL_MS * 2 ** (current.consecutiveFailures - 1), BACKOFF_MAX_MS);
            current.buffer.appendStatus(`narration error: ${metrics.lastError}`, Date.now());
            publish();
        }
        finally {
            current.inFlight = false;
            current.abort = undefined;
        }
    };
    const dispatchRetrospective = async (current) => {
        const ref = requestRef();
        if (ctx === undefined || ref === undefined || current.inFlight)
            return;
        current.inFlight = true;
        const controller = new AbortController();
        current.abort = controller;
        const executionId = current.executionId;
        try {
            const outcome = await generateNarrationText(ctx.modelRegistry, ref, {
                systemPrompt: RETRO_SYSTEM_PROMPT,
                userMessage: retrospectiveUserMessage({
                    digest: current.buffer.digest(),
                    breadcrumbs: current.buffer.breadcrumbsList(),
                    ...(current.lastUserRequest === undefined ? {} : { userRequest: current.lastUserRequest }),
                }),
                maxTokens: config.retrospectiveOutputTokens,
                timeoutMs: REQUEST_TIMEOUT_MS,
                signal: controller.signal,
            });
            if (current.executionId !== executionId || state !== current)
                return;
            const text = cleanNarrationText(redactSecrets(outcome.text), 4_000);
            if (text === undefined) {
                current.retrospectiveState = "failed";
                publish();
                return;
            }
            current.retrospective = text;
            current.retrospectiveState = "ready";
            publish();
        }
        catch (error) {
            if (current.executionId !== executionId || state !== current)
                return;
            current.retrospectiveState = "failed";
            metrics.lastError = boundedError(error);
            publish();
        }
        finally {
            current.inFlight = false;
            current.abort = undefined;
        }
    };
    const tick = async () => {
        if (ctx === undefined || state === undefined)
            return;
        const current = state;
        try {
            config = resolveNarratorConfig(await loadNarratorConfig());
        }
        catch (error) {
            metrics.lastError = boundedError(error);
            return;
        }
        current.buffer.setBudget(config.inputTokenBudget);
        if (!narratorConfigured(config)) {
            if (!current.disabledPublished && current.summary !== undefined) {
                current.disabledPublished = true;
                publish();
            }
            return;
        }
        current.disabledPublished = false;
        const now = Date.now();
        if (current.inFlight || now < current.backoffUntil)
            return;
        if (current.dirty) {
            if (current.buffer.inputHash() === current.lastSummarizedHash) {
                current.dirty = false;
                metrics.skippedUnchanged += 1;
            }
            else if (now - current.lastPublishedAt >= config.minIntervalMs) {
                await dispatchLive(current);
                return;
            }
        }
        if (current.retrospectiveState === "pending")
            await dispatchRetrospective(current);
    };
    pi.on("session_start", (_event, context) => {
        ctx = context;
        const sessionId = context.sessionManager.getSessionId();
        const header = context.sessionManager.getHeader();
        const parent = getString(header, "parentSession");
        state = {
            sessionId,
            sessionFile: context.sessionManager.getSessionFile(),
            subagent: parent !== undefined && parent !== "",
            name: context.sessionManager.getSessionName() ?? "Agent",
            turnSeq: 0,
            executionId: `${sessionId}#0`,
            status: "active",
            runActive: false,
            awaitingTurnPrompt: true,
            startedAt: Date.now(),
            completedAt: undefined,
            summary: undefined,
            summaryAt: undefined,
            retrospective: undefined,
            retrospectiveState: "none",
            lastUserRequest: undefined,
            buffer: new NarrationBuffer({ startedAt: Date.now(), inputTokenBudget: config.inputTokenBudget }),
            lastSignalWatermark: 0,
            dirty: false,
            lastPublishedAt: 0,
            lastPublishedSignature: undefined,
            lastSummarizedHash: undefined,
            inFlight: false,
            abort: undefined,
            consecutiveFailures: 0,
            backoffUntil: 0,
            disabledPublished: false,
            failureSeq: 0,
            handledFailureSeq: 0,
            lastFailureLabel: undefined,
            toolProgressAt: new Map(),
        };
        if (ticker === undefined) {
            ticker = setInterval(() => { void tick(); }, TICK_MS);
            ticker.unref?.();
        }
    });
    pi.on("session_info_changed", (event) => {
        if (state === undefined)
            return;
        const name = event.name?.trim();
        if (name === undefined || name === "")
            return;
        state.name = name;
        publish();
    });
    pi.on("agent_start", () => {
        if (state === undefined)
            return;
        state.runActive = true;
        state.awaitingTurnPrompt = true;
        state.completedAt = undefined;
        if (state.status !== "active")
            state.status = "active";
        publish();
    });
    pi.on("agent_end", () => {
        if (state !== undefined)
            state.runActive = false;
    });
    pi.on("agent_settled", (event) => {
        completeExecution(event.aborted ? "cancelled" : "complete");
    });
    pi.on("message_start", (event) => {
        if (state === undefined)
            return;
        const role = getString(event.message, "role");
        if (role === "user") {
            const text = messageText(event.message, 1_200);
            if (state.runActive && !state.awaitingTurnPrompt) {
                state.buffer.appendUser(text, Date.now(), true);
                state.dirty = true;
                return;
            }
            resetExecution(text);
            return;
        }
        state.awaitingTurnPrompt = false;
        state.buffer.noteActivity(Date.now());
    });
    pi.on("message_update", (event) => {
        if (state === undefined)
            return;
        const update = event.assistantMessageEvent;
        const kind = getString(update, "type");
        const delta = getString(update, "delta");
        state.awaitingTurnPrompt = false;
        if (delta === undefined || delta === "")
            return;
        if (kind === "thinking_delta")
            state.buffer.appendReasoning(delta, Date.now());
        else if (kind === "text_delta")
            state.buffer.appendText(delta, Date.now());
        else
            return;
        state.dirty = true;
    });
    pi.on("tool_execution_start", (event) => {
        if (state === undefined)
            return;
        state.awaitingTurnPrompt = false;
        const detail = toolDetailText(event.toolName, event.args);
        if (event.toolName === "spawn_subsession" || event.toolName === "spawn_session") {
            state.buffer.appendSubagent(detail, Date.now());
        }
        else {
            state.buffer.appendToolStart(event.toolName, detail, Date.now());
        }
        state.dirty = true;
    });
    pi.on("tool_execution_update", (event) => {
        if (state === undefined)
            return;
        state.awaitingTurnPrompt = false;
        const now = Date.now();
        const last = state.toolProgressAt.get(event.toolCallId) ?? 0;
        if (now - last < TOOL_PROGRESS_MIN_MS)
            return;
        const text = toolResultText(event.partialResult, 900);
        if (text === "")
            return;
        state.toolProgressAt.set(event.toolCallId, now);
        while (state.toolProgressAt.size > 32) {
            const oldest = state.toolProgressAt.keys().next().value;
            if (oldest === undefined)
                break;
            state.toolProgressAt.delete(oldest);
        }
        state.buffer.appendToolProgress(event.toolName, text, now);
        state.dirty = true;
    });
    pi.on("tool_execution_end", (event) => {
        if (state === undefined)
            return;
        state.toolProgressAt.delete(event.toolCallId);
        state.buffer.appendToolEnd(event.toolName, toolResultText(event.result, 1_500), event.isError ? "error" : "ok", Date.now());
        if (event.isError) {
            state.failureSeq += 1;
            state.lastFailureLabel = `${event.toolName} failed`;
        }
        state.dirty = true;
    });
    pi.on("message_end", (event) => {
        if (state === undefined)
            return;
        const role = getString(event.message, "role");
        if (role === "assistant" && getString(event.message, "stopReason") === "error") {
            failExecution(getString(event.message, "errorMessage") ?? "assistant response failed");
        }
        else if (role === "toolResult" && getBoolean(event.message, "isError") === true) {
            state.buffer.appendStatus(`${getString(event.message, "toolName") ?? "tool"} failed`, Date.now());
            state.dirty = true;
        }
    });
    pi.on("session_shutdown", () => {
        // An interrupted run must not linger as "active" in saved session metadata.
        if (state !== undefined && state.status === "active") {
            state.status = "cancelled";
            state.completedAt = Date.now();
            state.retrospectiveState = "none";
            publish();
        }
        if (ticker !== undefined)
            clearInterval(ticker);
        ticker = undefined;
        state?.abort?.abort(new Error("Narration session shut down"));
        ctx = undefined;
        state = undefined;
    });
    const narrationCommand = {
        description: "Configure narration (on|off|status|model|style|custom|interval|budget|tokens|retrospective)",
        handler: async (args, commandCtx) => {
            const path = narrationConfigPath();
            let stored;
            try {
                stored = await loadNarratorConfig(path);
            }
            catch (error) {
                await commandCtx.ui.select(`Narration config could not be read: ${boundedError(error)}`, ["Close"]);
                return;
            }
            const show = async (message) => {
                await commandCtx.ui.select(message, ["Close"]);
            };
            const save = async (patch) => {
                const next = { ...stored, ...patch };
                await saveConfig(path, next);
                // Only adopt the in-memory copy after the write succeeds.
                stored = next;
            };
            const statusText = () => {
                const resolved = resolveNarratorConfig(stored);
                const model = resolved.provider === undefined ? "not configured" : `${resolved.provider}/${resolved.modelId ?? ""}`;
                return [
                    `Narration ${resolved.enabled ? "enabled" : "disabled"}.`,
                    `Model: ${model}. Style: ${resolved.style}. Interval: ${String(resolved.minIntervalMs)} ms.`,
                    `Requests: ${String(metrics.succeeded)} ok, ${String(metrics.failed)} failed.`,
                    `Suppressed duplicates: ${String(metrics.suppressedDuplicates)}; unchanged skips: ${String(metrics.skippedUnchanged)}.`,
                    ...(metrics.lastLatencyMs === undefined ? [] : [`Last latency: ${String(metrics.lastLatencyMs)} ms.`]),
                    ...(metrics.lastError === undefined ? [] : [`Last error: ${metrics.lastError}`]),
                ].join("\n");
            };
            const pickModel = async () => {
                const available = commandCtx.modelRegistry.getAvailable();
                const options = available.slice(0, 100).map((model) => `${model.provider}/${model.id}${model.name === undefined ? "" : ` — ${model.name}`}`);
                if (options.length === 0) {
                    await show("No models are available to select as the narration model.");
                    return;
                }
                const choice = await commandCtx.ui.select("Choose the narration model", options);
                if (choice === undefined)
                    return;
                const label = choice.split(" — ")[0] ?? choice;
                const slash = label.indexOf("/");
                if (slash <= 0 || slash === label.length - 1)
                    return;
                const provider = label.slice(0, slash);
                // Model ids may contain slashes (OpenRouter-style names): only the first separates the provider.
                const modelId = label.slice(slash + 1);
                await save({ model: { provider, modelId } });
                await show(`Narration model set to ${provider}/${modelId}.`);
            };
            const editCustom = async () => {
                const current = resolveNarratorConfig(stored).customInstructions;
                const value = await commandCtx.ui.input("Custom narration instructions (empty keeps the default)", current, {});
                if (value === undefined)
                    return;
                const instructions = value.trim();
                await save({ style: "custom", customInstructions: instructions });
                await show(instructions === "" ? "Custom style selected; using the default prompt." : "Custom narration instructions saved.");
            };
            const editNumber = async (key, label, fallback, minimum, maximum) => {
                const current = resolveNarratorConfig(stored)[key];
                const raw = await commandCtx.ui.input(label, String(current ?? fallback), {});
                if (raw === undefined || raw.trim() === "")
                    return;
                const parsed = Math.round(Number(raw));
                if (!Number.isFinite(parsed)) {
                    await show(`Enter a whole number between ${String(minimum)} and ${String(maximum)}.`);
                    return;
                }
                await save({ [key]: Math.min(maximum, Math.max(minimum, parsed)) });
            };
            const trimmed = args.trim().toLowerCase();
            if (trimmed === "on" || trimmed === "off") {
                await save({ enabled: trimmed === "on" });
                await show(`Narration ${trimmed === "on" ? "enabled" : "disabled"}.`);
                return;
            }
            if (trimmed === "status") {
                await show(statusText());
                return;
            }
            if (trimmed === "model") {
                await pickModel();
                return;
            }
            if (trimmed === "style") {
                const choice = await commandCtx.ui.select("Narration style", [...NARRATOR_STYLES]);
                if (choice === "custom")
                    await editCustom();
                else if (choice !== undefined)
                    await save({ style: choice });
                return;
            }
            if (trimmed === "custom") {
                await editCustom();
                return;
            }
            if (trimmed === "interval") {
                const value = await commandCtx.ui.input("Minimum seconds between summaries", "3", {});
                const seconds = Number(value);
                if (Number.isFinite(seconds) && seconds >= 1)
                    await save({ minIntervalMs: Math.round(seconds * 1_000) });
                return;
            }
            if (trimmed === "budget") {
                await editNumber("inputTokenBudget", "Input activity budget in tokens (256–32768)", 4_096, 256, 32_768);
                return;
            }
            if (trimmed === "tokens") {
                await editNumber("liveOutputTokens", "Maximum live summary tokens (16–512)", 96, 16, 512);
                return;
            }
            if (trimmed === "retro-tokens") {
                await editNumber("retrospectiveOutputTokens", "Maximum retrospective tokens (64–4096)", 256, 64, 4_096);
                return;
            }
            if (trimmed === "retrospective") {
                const enabled = resolveNarratorConfig(stored).retrospectiveEnabled;
                await save({ retrospectiveEnabled: !enabled });
                await show(`Retrospectives ${enabled ? "disabled" : "enabled"}.`);
                return;
            }
            if (trimmed === "" || trimmed === "config" || trimmed === "settings") {
                for (;;) {
                    const resolved = resolveNarratorConfig(stored);
                    const choice = await commandCtx.ui.select(`Narration is ${resolved.enabled ? "enabled" : "disabled"} (${resolved.provider ?? "no model"}/${resolved.modelId ?? ""}).`, ["Enable / disable", "Choose model", "Style", "Custom instructions", "Interval", "Input budget", "Live summary tokens", "Retrospectives", "Retrospective tokens", "Status", "Close"]);
                    if (choice === undefined || choice === "Close")
                        return;
                    if (choice === "Enable / disable")
                        await save({ enabled: !resolveNarratorConfig(stored).enabled });
                    else if (choice === "Choose model")
                        await pickModel();
                    else if (choice === "Style") {
                        const style = await commandCtx.ui.select("Narration style", [...NARRATOR_STYLES]);
                        if (style === "custom")
                            await editCustom();
                        else if (style !== undefined)
                            await save({ style: style });
                    }
                    else if (choice === "Custom instructions")
                        await editCustom();
                    else if (choice === "Interval") {
                        const value = await commandCtx.ui.input("Minimum seconds between summaries", "3", {});
                        const seconds = Number(value);
                        if (Number.isFinite(seconds) && seconds >= 1)
                            await save({ minIntervalMs: Math.round(seconds * 1_000) });
                    }
                    else if (choice === "Input budget")
                        await editNumber("inputTokenBudget", "Input activity budget in tokens (256–32768)", 4_096, 256, 32_768);
                    else if (choice === "Live summary tokens")
                        await editNumber("liveOutputTokens", "Maximum live summary tokens (16–512)", 96, 16, 512);
                    else if (choice === "Retrospectives")
                        await save({ retrospectiveEnabled: !resolved.retrospectiveEnabled });
                    else if (choice === "Retrospective tokens")
                        await editNumber("retrospectiveOutputTokens", "Maximum retrospective tokens (64–4096)", 256, 64, 4_096);
                    else if (choice === "Status")
                        await show(statusText());
                }
            }
            await show("Usage: /narration [on|off|status|model|style|custom|interval|budget|tokens|retrospective|retro-tokens]");
        },
    };
    pi.registerCommand("narration", narrationCommand);
}
