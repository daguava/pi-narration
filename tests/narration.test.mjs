import test from "node:test";
import assert from "node:assert/strict";
import { clipHeadTail, redactSecrets } from "../dist/shared/narration.js";
import { NarrationBuffer } from "../dist/extension/buffer.js";
import { LIVE_SYSTEM_PROMPT, liveUserMessage } from "../dist/extension/prompts.js";
import { stripSubjectOpener, echoesExample } from "../dist/extension/index.js";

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
  assert.match(LIVE_SYSTEM_PROMPT, /starts with an action verb/u);
  assert.match(LIVE_SYSTEM_PROMPT, /Never open with/u);
});

test("stripSubjectOpener removes leaked boilerplate subjects", () => {
  assert.equal(stripSubjectOpener("The agent is analyzing the logs."), "Analyzing the logs.");
  assert.equal(stripSubjectOpener("The system confirmed the model loaded."), "Confirmed the model loaded.");
  assert.equal(stripSubjectOpener("The latest state shows tests passing."), "Shows tests passing.");
  assert.equal(stripSubjectOpener("Running the test suite."), "Running the test suite.");
  assert.equal(stripSubjectOpener("The"), "The");
});

test("echoesExample catches recited prompt examples", () => {
  assert.equal(echoesExample("Found the cached result breaking retries."), true);
  assert.equal(echoesExample("found the cached result breaking retries in judge.py"), true);
  assert.equal(echoesExample("Bypassing the retry cache in judge.py."), true);
  assert.equal(echoesExample("Reading the session routes and fixing the loader."), false);
  assert.equal(echoesExample("The edit applied cleanly and tests pass."), false);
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

test("liveUserMessage puts the goal in a background slot and the digest last", () => {
  const message = liveUserMessage({ digest: "[+30s] tool finished: bash: ls", userRequest: "Fix the build" });
  assert.doesNotMatch(message, /Previous summary/u, "no previous-summary anchor");
  assert.ok(message.indexOf("Background goal") < message.indexOf("Recent activity"), "goal comes first");
  assert.ok(message.endsWith("bash: ls"), "digest holds the final position");
  assert.match(message, /context only/u);
});

test("liveDigest keeps only the newest entries within the budget", () => {
  const buffer = new NarrationBuffer({ startedAt: 1_000, inputTokenBudget: 4_096 });
  for (let index = 0; index < 20; index += 1) buffer.appendToolEnd("bash", `step-${String(index)} done`, "ok", 1_000 + index);
  const digest = buffer.liveDigest();
  assert.match(digest, /step-19 done/u);
  assert.ok(!digest.includes("step-5 done"), "old history excluded even when the budget would allow it");
  assert.ok(digest.split("\n").length <= 10, "bounded to the newest entries");
});

test("liveDigest never returns an empty window while entries exist", () => {
  const buffer = new NarrationBuffer({ startedAt: 1_000, inputTokenBudget: 256 });
  buffer.appendToolEnd("bash", `result ${"x".repeat(2_000)}`, "ok", 1_000);
  const digest = buffer.liveDigest();
  assert.match(digest, /bash \(ok\)/u);
  // A single entry that exceeds the budget is kept whole rather than dropped: the tail is newest.
  assert.ok(digest.length <= 1_600, "bounded by the per-entry clip cap");
});

test("signal watermark gates duplicates on completed activity only", () => {
  const buffer = new NarrationBuffer({ startedAt: 1_000, inputTokenBudget: 4_096 });
  const mark = buffer.signalWatermark();
  buffer.appendText("assistant chatter", 1_010);
  buffer.appendReasoning("more reasoning", 1_011);
  assert.equal(buffer.hasNewSignalSince(mark), false, "text and reasoning are not signals");
  buffer.appendToolStart("bash", "ls", 1_012);
  assert.equal(buffer.hasNewSignalSince(mark), false, "a tool starting is not a completed signal");
  buffer.appendToolEnd("bash", "ok", "ok", 1_013);
  assert.equal(buffer.hasNewSignalSince(mark), true, "a finished tool is a signal");
  buffer.appendStatus("error: boom", 1_014);
  assert.equal(buffer.hasNewSignalSince(buffer.signalWatermark()), false, "a fresh mark sees nothing new");
});
