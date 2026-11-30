import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NarratorConfig, NarratorStyle } from "../shared/narration.js";

/** Pi exposes its profile directory through the public env contract. */
export function narrationAgentDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env["PI_CODING_AGENT_DIR"];
  if (configured === undefined || configured === "") return join(home, ".pi", "agent");
  if (configured === "~") return home;
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(home, configured.slice(2));
  return configured;
}

export function narrationConfigPath(agentDir = narrationAgentDir()): string {
  return join(agentDir, "narration", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseNarratorConfig(value: unknown): NarratorConfig {
  if (!isRecord(value)) throw new Error("Narration config must be an object");
  const model = isRecord(value["model"]) ? value["model"] : undefined;
  const provider = model?.["provider"];
  const modelId = model?.["modelId"];
  return {
    ...(typeof value["enabled"] === "boolean" ? { enabled: value["enabled"] } : {}),
    ...(typeof provider === "string" && typeof modelId === "string"
      ? { model: { provider, modelId } }
      : {}),
    ...(typeof value["minIntervalMs"] === "number" ? { minIntervalMs: value["minIntervalMs"] } : {}),
    ...(typeof value["style"] === "string" ? { style: value["style"] as NarratorStyle } : {}),
    ...(typeof value["customInstructions"] === "string" ? { customInstructions: value["customInstructions"] } : {}),
    ...(typeof value["inputTokenBudget"] === "number" ? { inputTokenBudget: value["inputTokenBudget"] } : {}),
    ...(typeof value["liveOutputTokens"] === "number" ? { liveOutputTokens: value["liveOutputTokens"] } : {}),
    ...(typeof value["retrospectiveEnabled"] === "boolean" ? { retrospectiveEnabled: value["retrospectiveEnabled"] } : {}),
    ...(typeof value["retrospectiveOutputTokens"] === "number" ? { retrospectiveOutputTokens: value["retrospectiveOutputTokens"] } : {}),
  };
}

/** Read config fresh per request so edits apply without restarting the session. */
export async function loadNarratorConfig(path = narrationConfigPath()): Promise<NarratorConfig> {
  try {
    return parseNarratorConfig(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    const code = isRecord(error) ? error["code"] : undefined;
    if (code === "ENOENT") return {};
    throw error;
  }
}
