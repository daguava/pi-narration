import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("/narration is primary, /narrator aliases it, and bare opens every setting", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "narration-command-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const { default: narrationExtension } = await import("../dist/extension/index.js");
  const commands = new Map();
  const pi = {
    on: () => () => {},
    registerCommand: (name, definition) => { commands.set(name, definition); },
    appendEntry: () => {},
  };
  narrationExtension(pi);
  await rm(agentDir, { recursive: true, force: true });

  const primary = commands.get("narration");
  assert.ok(primary, "registers /narration");
  assert.equal(commands.get("narrator"), primary, "/narrator uses the same command definition");
  assert.match(primary.description, /budget/u);

  let seen;
  await primary.handler("", {
    ui: {
      select: async (message, options) => {
        seen = { message, options };
        return "Close";
      },
      input: async () => undefined,
    },
    modelRegistry: { getAvailable: () => [] },
  });

  for (const label of [
    "Enable / disable", "Choose model", "Style", "Custom instructions", "Interval",
    "Input budget", "Live summary tokens", "Retrospectives", "Retrospective tokens", "Status", "Close",
  ]) {
    assert.ok(seen.options.includes(label), `menu includes ${label}`);
  }
});
