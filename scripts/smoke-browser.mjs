#!/usr/bin/env node
/* Smoke test: activate the browser plugin in happy-dom with fake session data. */
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost:8504/" });
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.innerHeight = 900;
globalThis.innerWidth = 1400;
globalThis.ResizeObserver = class { observe() {} disconnect() {} };

let selected = { id: "parent-1", cwd: "/s/p" };
let fetchCount = 0;
const record = (agent, executionId = "exec-1") => ({
  "pi-narration": { v: 1, sessionId: agent.sessionId, executionId, updatedAt: Date.now(), agent,
    metrics: { succeeded: 1, failed: 0, suppressedDuplicates: 0, skippedUnchanged: 0 } },
});
const parentPath = "/s/p/session.jsonl";
const sessionsFor = (id) => {
  const now = Date.now();
  if (id === "parent-1") return [
    { id: "parent-1", path: parentPath, metadata: record({ sessionId: "parent-1", name: "Parent", subagent: false, status: "active", summary: "**Parsing** the `config` loader", summaryAt: now, startedAt: now - 5_000, retrospectiveState: "none" }) },
    // Trailing separator must still match the host-normalized parent path.
    { id: "child-1", path: "/s/c/session.jsonl", parentSessionPath: `${parentPath}/`, agentSubsession: true, metadata: record({ sessionId: "child-1", name: "Helper", subagent: true, status: "complete", summary: "Found **two** stale imports", summaryAt: now, startedAt: now - 4_000, completedAt: now - 2_000, retrospectiveState: "none" }) },
    // A fork has the parent path but is not an agent subsession.
    { id: "fork-1", path: "/s/f/session.jsonl", parentSessionPath: parentPath, metadata: record({ sessionId: "fork-1", name: "Fork", subagent: false, status: "complete", summary: "Forked conversation", summaryAt: now, startedAt: now - 3_000, completedAt: now - 1_000, retrospectiveState: "none" }) },
    // A retrospective-only child must not render a blank row in the parent view.
    { id: "child-2", path: "/s/c2/session.jsonl", parentSessionPath: parentPath, agentSubsession: true, metadata: record({ sessionId: "child-2", name: "Retro", subagent: true, status: "complete", startedAt: now - 3_000, completedAt: now - 1_000, retrospective: "Only a retrospective", retrospectiveState: "ready" }) },
  ];
  if (id === "parent-2") return [
    { id: "parent-2", path: "/s/p2/session.jsonl", metadata: record({ sessionId: "parent-2", name: "Second", subagent: false, status: "active", summary: "Reading the **session** routes", summaryAt: now, startedAt: now - 2_000, retrospectiveState: "none" }, "exec-2") },
  ];
  if (id === "parent-4") return [
    { id: "parent-4", path: "/s/p4/session.jsonl", metadata: record({ sessionId: "parent-4", name: "Fourth", subagent: false, status: "complete", summary: "Final live line before the retro", summaryAt: now, startedAt: now - 9_000, completedAt: now - 4_000, retrospective: "Accomplished the migration and verified the schema.", retrospectiveState: "ready" }) },
  ];
  return [{ id, path: "/s/bad/session.jsonl", metadata: { "pi-narration": { v: 1, sessionId: id, executionId: "bad", updatedAt: now, agent: { sessionId: id, status: "nonsense" } } } }];
};
globalThis.fetch = async (url, options) => {
  fetchCount += 1;
  if (options?.signal?.aborted) throw new Error("aborted");
  return { ok: true, json: async () => sessionsFor(selected.id) };
};

const composer = document.createElement("prompt-editor");
document.body.appendChild(composer);

const plugin = (await import("../dist/browser/index.js")).default;
const listeners = [];
const selection = {
  getSnapshot: () => ({ selectedMachine: { id: "local" }, selectedSession: { id: selected.id, cwd: selected.cwd, archived: false, pending: false } }),
  subscribe: (listener) => { listeners.push(listener); return () => {}; },
};
const result = plugin.activate({
  apiVersion: 5,
  pluginId: "narration",
  runtimePluginId: "narration",
  html: () => "",
  svg: () => "",
  signal: new AbortController().signal,
  lifetimeSignal: new AbortController().signal,
  selection,
});
const switchTo = (id, cwd) => {
  selected = { id, cwd };
  const snapshot = selection.getSnapshot();
  for (const listener of listeners) listener(snapshot);
};
const host = document.querySelector("[data-plugin='pi-narration']");
const snapshotUi = () => {
  const rows = [...host.shadowRoot.querySelectorAll(".row")];
  return {
    rows: rows.length,
    texts: rows.map((row) => row.querySelector(".text")?.textContent ?? ""),
    checks: rows.map((row) => row.querySelector(".check")?.textContent ?? null),
    shimmer: rows.map((row) => row.querySelector(".text")?.classList.contains("shimmer") ?? null),
    strong: rows.map((row) => row.querySelector(".text strong")?.textContent ?? null),
    code: rows.map((row) => row.querySelector(".text code")?.textContent ?? null),
    title: rows.map((row) => row.querySelector(".text")?.title ?? ""),
    strip: rows.map((row) => row.classList.contains("done-strip")),
    rowTitle: rows.map((row) => row.title ?? ""),
    unsafe: host.shadowRoot.querySelectorAll("a, img, script").length,
  };
};

await new Promise((resolve) => setTimeout(resolve, 1_300));
const initial = snapshotUi();
const fetchAtSwitch = fetchCount;
switchTo("parent-2", "/s/p2");
await new Promise((resolve) => setTimeout(resolve, 700));
const afterSwitch = snapshotUi();
const fetchAfterSwitch = fetchCount;
switchTo("parent-3", "/s/bad");
await new Promise((resolve) => setTimeout(resolve, 300));
const malformedHidden = host.style.display === "none";
// The retrospective shows for ~10s, then the row reverts to the last live line.
switchTo("parent-4", "/s/p4");
await new Promise((resolve) => setTimeout(resolve, 1_400));
const retroShown = snapshotUi().texts[0] ?? "";
await new Promise((resolve) => setTimeout(resolve, 11_000));
const retroHidden = snapshotUi().texts[0] ?? "";
const summary = {
  initial,
  afterSwitch,
  switchRepolled: fetchAfterSwitch > fetchAtSwitch,
  malformedIgnored: malformedHidden,
  retroShown,
  retroHidden,
  composerMargin: composer.style.marginTop,
};
await result.dispose();
summary.disposed = document.querySelector("[data-plugin='pi-narration']") === null;
summary.marginRestored = composer.style.marginTop === "";
console.log(JSON.stringify(summary, null, 1));
const ok = initial.rows === 2
  && initial.texts[0] === "Parsing the config loader"
  // The completed child collapses into the bottom strip: names only, summary in the tooltip.
  && initial.strip[1] === true
  && initial.texts[1] === "Helper"
  && initial.checks[1] === "✓"
  && initial.rowTitle[1].includes("Found two stale imports")
  && initial.strong[0] === "Parsing" && initial.code[0] === "config"
  && initial.title[0] === "Parsing the config loader" && initial.unsafe === 0
  && afterSwitch.rows === 1
  && afterSwitch.texts[0] === "Reading the session routes" && afterSwitch.strong[0] === "session"
  && summary.switchRepolled && summary.malformedIgnored
  && summary.retroShown === "Accomplished the migration and verified the schema."
  && summary.retroHidden === "Final live line before the retro"
  && summary.disposed && summary.marginRestored;
if (!ok) process.exit(1);
