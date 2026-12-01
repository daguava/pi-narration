import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a long tool result reaches the narration model with its failure tail", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "narration-tail-"));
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
  const prompts = [];
  const pi = {
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    registerCommand: () => {},
    appendEntry: () => {},
  };
  narrationExtension(pi);
  const registry = {
    find: () => ({ provider: "fake", model: {}, reasoning: false }),
    streamSimple: (_model, context) => {
      prompts.push(context.messages[0]?.content ?? "");
      return (async function* () {
        yield { type: "done", message: { content: [{ type: "text", text: "Tool reported a listener failure." }] } };
      })();
    },
  };
  const context = {
    ui: {},
    sessionManager: {
      getSessionId: () => "01aTailTest000000000000000",
      getSessionFile: () => join(agentDir, "session.jsonl"),
      getHeader: () => ({}),
      getSessionName: () => "Tail test",
    },
    modelRegistry: registry,
  };
  const emit = async (event, payload = {}) => { await handlers.get(event)?.(payload, context); };

  await emit("session_start", { type: "session_start", reason: "new" });
  await emit("agent_start", { type: "agent_start" });
  await emit("message_start", { type: "message_start", message: { role: "user", content: "Start ComfyUI" } });
  await emit("tool_execution_start", { type: "tool_execution_start", toolName: "bash", args: { command: "start" } });
  await emit("tool_execution_update", {
    type: "tool_execution_update",
    toolCallId: "call-1",
    toolName: "bash",
    args: { command: "start" },
    partialResult: { content: [{ type: "text", text: "Progress: loading model files" }] },
  });
  await emit("tool_execution_end", {
    type: "tool_execution_end",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: `${"startup log ".repeat(400)}\napi_key=sk-live-secret-12345678\nFATAL: listener exited with code 1` }] },
  });

  await new Promise((resolve) => setTimeout(resolve, 1_600));
  await emit("session_shutdown", { type: "session_shutdown" });
  await rm(agentDir, { recursive: true, force: true });

  assert.ok(prompts.length > 0, "model was called");
  assert.ok(prompts.some((prompt) => prompt.includes("FATAL: listener exited with code 1")), "prompt includes the failure tail");
  assert.ok(prompts.some((prompt) => prompt.includes("startup log")), "prompt keeps some leading context");
  assert.ok(prompts.some((prompt) => prompt.includes("Progress: loading model files")), "prompt includes tool progress");
  assert.ok(prompts.every((prompt) => !prompt.includes("sk-live-secret-12345678")), "prompt redacts the secret");
  assert.ok(prompts.some((prompt) => prompt.includes("[redacted]")), "prompt marks redaction");
});
