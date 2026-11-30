#!/usr/bin/env node
/* Smoke test: drive the extension with a fake Pi host/model and verify the
   published public-metadata record (summary + retrospective + lifecycle). */
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateNarrationText } from "../dist/extension/summarize.js";

const agentDir = await mkdtemp(join(tmpdir(), "narration-smoke-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
await mkdir(join(agentDir, "narration"), { recursive: true });
await writeFile(join(agentDir, "narration", "config.json"), JSON.stringify({
  enabled: true,
  model: { provider: "fake", modelId: "m" },
  minIntervalMs: 1000,
  liveOutputTokens: 64,
  retrospectiveEnabled: true,
}));

const extension = (await import("../dist/extension/index.js")).default;
const handlers = new Map();
const entries = [];
const pi = {
  on: (event, handler) => { handlers.set(event, handler); return () => {}; },
  registerCommand: () => {},
  appendEntry: (customType, data) => { entries.push({ customType, data }); },
};
extension(pi);

let streamCall = 0;
const registry = {
  find: () => ({ provider: "fake", model: {}, reasoning: false }),
  streamSimple: () => (async function* () {
    streamCall += 1;
    if (streamCall === 1) {
      yield { type: "text_delta", delta: "Reading the parser and found the guard." };
      yield { type: "done", message: { content: [{ type: "text", text: "Reading the parser and found the guard." }], usage: { input: 100, output: 8 } } };
    } else {
      yield { type: "done", message: { content: [{ type: "text", text: "Read the parser and confirmed the guard; nothing else changed." }], usage: { input: 200, output: 20 } } };
    }
  })(),
};
const ctx = {
  ui: {},
  sessionManager: {
    getSessionId: () => "01aSmoke0000000000000000",
    getSessionFile: () => join(agentDir, "session.jsonl"),
    getHeader: () => ({}),
    getSessionName: () => "Smoke agent",
  },
  modelRegistry: registry,
};
const emit = async (event, payload = {}) => {
  const handler = handlers.get(event);
  if (handler !== undefined) await handler(payload, ctx);
};
const records = () => entries
  .filter((entry) => entry.customType === "pi-web.session-ui-metadata")
  .map((entry) => entry.data?.metadata?.["pi-narration"])
  .filter(Boolean);

await emit("session_start", { type: "session_start", reason: "new" });
await emit("agent_start", { type: "agent_start" });
await emit("message_start", { type: "message_start", message: { role: "user", content: "Fix the parser" } });
await emit("message_update", { type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "Reading the parser" } });
await new Promise((resolve) => setTimeout(resolve, 2500));

// A mid-run user message is steering, not a new execution.
const beforeSteering = records().at(-1)?.executionId;
await emit("message_start", { type: "message_start", message: { role: "assistant", content: "…" } });
await emit("message_start", { type: "message_start", message: { role: "user", content: "Also inspect the guard" } });
const steeringExecutionStable = records().at(-1)?.executionId === beforeSteering && beforeSteering !== undefined;

await emit("agent_settled", { type: "agent_settled", aborted: false });
await new Promise((resolve) => setTimeout(resolve, 1800));

// Abort plumbing: an aborted request must reject promptly with the reset reason.
const controller = new AbortController();
const hangingRegistry = {
  find: () => ({ provider: "fake", model: {}, reasoning: false }),
  streamSimple: () => (async function* () {
    await new Promise((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    yield { type: "done", message: { content: [] } };
  })(),
};
setTimeout(() => { controller.abort(new Error("Narration execution reset")); }, 40);
let abortWorks = false;
try {
  await generateNarrationText(hangingRegistry, { provider: "fake", modelId: "m" }, {
    systemPrompt: "s", userMessage: "u", maxTokens: 8, timeoutMs: 5_000, signal: controller.signal,
  });
} catch (error) {
  abortWorks = error instanceof Error && /reset/u.test(error.message);
}

// Shutting down mid-run must publish a cancelled row, never leave "active".
await emit("agent_start", { type: "agent_start" });
await emit("message_start", { type: "message_start", message: { role: "user", content: "Next task" } });
await emit("message_update", { type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "Starting" } });
await emit("session_shutdown", { type: "session_shutdown" });

const list = records();
const last = list.at(-1);
const summarySeen = list.some((entry) => typeof entry.agent.summary === "string" && entry.agent.summary.length > 0);
const retroSeen = list.some((entry) => entry.agent.retrospectiveState === "ready");
console.log(JSON.stringify({
  records: list.length,
  summarySeen,
  retroSeen,
  steeringExecutionStable,
  abortWorks,
  lastStatus: last?.agent.status,
  lastSummary: last?.agent.summary,
  lastRetro: last?.agent.retrospective,
  succeeded: last?.metrics.succeeded,
}, null, 1));
if (!summarySeen || !retroSeen || !steeringExecutionStable || !abortWorks || last?.agent.status !== "cancelled") process.exit(1);
