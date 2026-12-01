import { clipHeadTail } from "../shared/narration.js";
const CHARS_PER_TOKEN = 3.5;
const MAX_BREADCRUMBS = 6;
const CLIPS = { reasoning: 1_200, text: 800, toolArgs: 800, toolResult: 1_500, user: 1_200, status: 400 };
function clip(value, limit) {
    const normalized = value.replace(/\s+/gu, " ").trim();
    return normalized.length <= limit ? normalized : `${normalized.slice(0, limit).replace(/[\s,;:.]+$/u, "")}…`;
}
const KIND_LABEL = {
    user: "user request",
    steering: "user steering",
    reasoning: "reasoning",
    text: "assistant",
    toolStart: "tool running",
    toolProgress: "tool progress",
    toolEnd: "tool finished",
    subagent: "subagent",
    status: "status",
};
/** Bounded rolling activity; relative stamps stay stable so provider prefix caching can hit. */
export class NarrationBuffer {
    entries = [];
    retained = 0;
    startedAt = Date.now();
    lastActivityAt = Date.now();
    budgetTokens;
    breadcrumbs = [];
    constructor(options) {
        this.startedAt = options.startedAt;
        this.lastActivityAt = options.startedAt;
        this.budgetTokens = options.inputTokenBudget;
    }
    get lastActivity() {
        return this.lastActivityAt;
    }
    reset(startedAt, inputTokenBudget) {
        this.entries = [];
        this.retained = 0;
        this.startedAt = startedAt;
        this.lastActivityAt = startedAt;
        this.budgetTokens = inputTokenBudget;
        this.breadcrumbs.length = 0;
    }
    setBudget(inputTokenBudget) {
        this.budgetTokens = inputTokenBudget;
        this.trim();
    }
    hasContent() {
        return this.entries.length > 0;
    }
    size() {
        return this.retained;
    }
    digest() {
        return this.entries.map((entry) => this.describe(entry)).join("\n");
    }
    /** Latest entries only, for a freshness retry that must not repeat stale context. */
    recentDigest(maxEntries = 8) {
        return this.entries.slice(-maxEntries).map((entry) => this.describe(entry)).join("\n");
    }
    inputHash() {
        let hash = 0x811c9dc5;
        const digest = this.digest();
        for (let index = 0; index < digest.length; index += 1) {
            hash ^= digest.charCodeAt(index);
            hash = Math.imul(hash, 0x01000193);
        }
        return hash >>> 0;
    }
    breadcrumbsList() {
        return this.breadcrumbs;
    }
    recordBreadcrumb(summary) {
        this.breadcrumbs.push(summary);
        if (this.breadcrumbs.length > MAX_BREADCRUMBS)
            this.breadcrumbs.shift();
    }
    appendUser(text, at, steering = false) {
        this.append({ kind: steering ? "steering" : "user", text: clip(text, CLIPS.user), at });
    }
    appendReasoning(delta, at) {
        this.appendCoalesced("reasoning", undefined, delta, CLIPS.reasoning, at);
    }
    appendText(delta, at) {
        this.appendCoalesced("text", undefined, delta, CLIPS.text, at);
    }
    appendToolStart(name, args, at) {
        const detail = args === "" ? name : `${name}: ${args}`;
        this.append({ kind: "toolStart", text: clip(detail, CLIPS.toolArgs), at });
    }
    appendToolProgress(name, text, at) {
        const detail = text === "" ? `${name}: working` : `${name}: ${text}`;
        this.append({ kind: "toolProgress", text: clipHeadTail(detail, CLIPS.toolResult), at });
    }
    appendToolEnd(name, result, status, at) {
        const detail = result === "" ? `${name} (${status})` : `${name} (${status}): ${result}`;
        // Keep the tail: long tool output often puts the failure or final status there.
        this.append({ kind: "toolEnd", text: clipHeadTail(detail, CLIPS.toolResult), at });
    }
    appendSubagent(text, at) {
        this.append({ kind: "subagent", text: clip(text, CLIPS.user), at });
    }
    appendStatus(text, at) {
        this.append({ kind: "status", text: clip(text, CLIPS.status), at });
    }
    noteActivity(at) {
        this.lastActivityAt = Math.max(this.lastActivityAt, at);
    }
    append(entry) {
        this.entries.push(entry);
        this.retained += entry.text.length;
        this.lastActivityAt = Math.max(this.lastActivityAt, entry.at);
        this.trim();
    }
    appendCoalesced(kind, label, delta, limit, at) {
        if (delta.trim() === "")
            return;
        const last = this.entries[this.entries.length - 1];
        if (last?.kind === kind && last.label === label) {
            const previous = last.text.length;
            last.text = clip(`${last.text}${delta}`, limit);
            last.at = at;
            this.retained += last.text.length - previous;
            this.lastActivityAt = Math.max(this.lastActivityAt, at);
            this.trim();
            return;
        }
        this.append({ kind, ...(label === undefined ? {} : { label }), text: clip(delta, limit), at });
    }
    describe(entry) {
        const seconds = Math.max(0, Math.round((entry.at - this.startedAt) / 1_000));
        const label = entry.label === undefined ? "" : ` ${entry.label}`;
        return `[+${String(seconds)}s] ${KIND_LABEL[entry.kind]}${label}: ${entry.text}`;
    }
    trim() {
        const maxChars = Math.max(1, Math.floor(this.budgetTokens * CHARS_PER_TOKEN));
        while (this.entries.length > 1 && this.retained > maxChars) {
            const removed = this.entries.shift();
            if (removed === undefined)
                return;
            this.retained -= removed.text.length;
        }
    }
}
/** Keep configuration-driven budget authoritative for one execution. */
export function applyBufferBudget(buffer, config) {
    buffer.setBudget(config.inputTokenBudget);
}
