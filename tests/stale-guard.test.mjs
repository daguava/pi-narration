import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("an unhandled failure forces one latest-only retry instead of keeping stale success", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "narration-stale-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(join(agentDir, "narration"), { recursive: true });
  await writeFile(join(agentDir, "narration", "config.json"), JSON.stringify({
    enabled: true,
    model: { provider: "fake", modelId: "m" },
    minIntervalMs: 1_000,
    retrospectiveEnabled: false,
  }));

  const { default: narrationExtension } = await import("../dist/extension/index.js");
  const handlers = new Map();
  const entries = [];
  const prompts = [];
  const systems = [];
  const pi = {
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    registerCommand: () => {},
    appendEntry: (_type, data) => { entries.push(data?.metadata?.["pi-narration"]); },
  };
  narrationExtension(pi);

  let calls = 0;
  const registry = {
    find: () => ({ provider: "fake", model: {}, reasoning: false }),
    streamSimple: (_model, context) => {
      calls += 1;
      prompts.push(context.messages[0]?.content ?? "");
      systems.push(context.systemPrompt ?? "");
      const text = calls <= 2 ? "ComfyUI started successfully." : "Listener failed; reviewing the failure.";
      return (async function* () {
        yield { type: "done", message: { content: [{ type: "text", text }] } };
      })();
    },
  };
  const context = {
    ui: {},
    sessionManager: {
      getSessionId: () => "01aStaleGuard000000000000000",
      getSessionFile: () => join(agentDir, "session.jsonl"),
      getHeader: () => ({}),
      getSessionName: () => "Stale guard",
    },
    modelRegistry: registry,
  };
  const emit = async (event, payload = {}) => { await handlers.get(event)?.(payload, context); };

  await emit("session_start", { type: "session_start", reason: "new" });
  await emit("agent_start", { type: "agent_start" });
  await emit("message_start", { type: "message_start", message: { role: "user", content: "Start ComfyUI" } });
  await new Promise((resolve) => setTimeout(resolve, 1_600));

  await emit("tool_execution_start", { type: "tool_execution_start", toolName: "bash", args: { command: "check listener" } });
  await emit("tool_execution_end", {
    type: "tool_execution_end",
    toolCallId: "call-fail",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: "startup okay\nFATAL: listener exited with code 1" }] },
  });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  await emit("session_shutdown", { type: "session_shutdown" });
  await rm(agentDir, { recursive: true, force: true });

  const finalSummary = entries.at(-1)?.agent?.summary ?? "";
  assert.ok(calls >= 3, `expected a retry call, saw ${String(calls)} calls`);
  assert.ok(!/started successfully/u.test(finalSummary), `summary still stale: ${finalSummary}`);
  assert.match(finalSummary, /failed|reviewing/u);
  assert.ok(systems.some((system) => system.includes("do not repeat the earlier success")), "retry used the freshness prompt");
});
