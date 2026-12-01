import test from "node:test";
import assert from "node:assert/strict";
import { clipHeadTail, redactSecrets } from "../dist/shared/narration.js";
import { NarrationBuffer } from "../dist/extension/buffer.js";
import { LIVE_SYSTEM_PROMPT, liveUserMessage } from "../dist/extension/prompts.js";

test("clipHeadTail keeps both the beginning and the outcome tail", () => {
  const value = `STARTUP-LOG ${"middle ".repeat(1_000)}FATAL listener missing`;
  const clipped = clipHeadTail(value, 800);
  assert.ok(clipped.length <= 800, `length ${clipped.length}`);
  assert.match(clipped, /STARTUP-LOG/u);
  assert.match(clipped, /FATAL listener missing/u);
  assert.match(clipped, / … /u);
});

test("clipHeadTail leaves short text untouched", () => {
  assert.equal(clipHeadTail("short result", 100), "short result");
});

test("tool results retain the tail where the failure appears", () => {
  const buffer = new NarrationBuffer({ startedAt: 1_000, inputTokenBudget: 4_096 });
  const head = "--- startup ---\nserver launched\n";
  const tail = "\nFATAL: listener exited with code 1";
  buffer.appendToolEnd("bash", `${head}${"noise ".repeat(1_000)}${tail}`, "error", 1_010);
  const digest = buffer.digest();
  assert.match(digest, /bash \(error\)/u);
  assert.match(digest, /FATAL: listener exited/u);
  assert.match(digest, / … /u);
});

test("buffer trimming drops oldest entries, never the newest", () => {
  const buffer = new NarrationBuffer({ startedAt: 1_000, inputTokenBudget: 64 });
  for (let index = 0; index < 12; index += 1) {
    buffer.appendToolEnd("bash", `oldest-${String(index)} ${"x".repeat(120)} newest-${String(index)}`, "ok", 1_000 + index);
  }
  const digest = buffer.digest();
  assert.match(digest, /newest-11/u);
  assert.doesNotMatch(digest, /oldest-0/u);
});

test("live prompt tells the model later activity supersedes earlier success", () => {
  assert.match(LIVE_SYSTEM_PROMPT, /final activity entries are the newest/u);
  assert.match(LIVE_SYSTEM_PROMPT, /supersedes an earlier successful start/u);
});

test("redactSecrets removes credential shapes without touching ordinary text", () => {
  const input = [
    "api_key=sk-live-secret-12345678",
    "Authorization: Bearer abcdefghijklmnop",
    "https://user:password@example.test/path",
    "AKIAABCDEFGHIJKLMNOP",
    "ghp_abcdefghijklmnop",
    "password: hunter2",
    "ordinary narration text stays",
  ].join("\n");
  const output = redactSecrets(input);
  for (const secret of ["sk-live-secret-12345678", "abcdefghijklmnop", "password@example", "AKIAABCDEFGHIJKLMNOP", "ghp_abcdefghijklmnop", "hunter2"]) {
    assert.ok(!output.includes(secret), `removes ${secret}`);
  }
  assert.match(output, /ordinary narration text stays/u);
});

test("liveUserMessage redacts activity before it reaches the provider", () => {
  const message = liveUserMessage({ digest: "tool output token=super-secret-value", userRequest: "use sk-live-secret-12345678" });
  assert.ok(!message.includes("super-secret-value"));
  assert.ok(!message.includes("sk-live-secret-12345678"));
  assert.match(message, /\[redacted\]/u);
});
