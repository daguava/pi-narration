import test from "node:test";
import assert from "node:assert/strict";
import { clipHeadTail } from "../dist/shared/narration.js";
import { NarrationBuffer } from "../dist/extension/buffer.js";
import { LIVE_SYSTEM_PROMPT } from "../dist/extension/prompts.js";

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
