/** Shared narration contracts used by the extension and the browser overlay. */
export const NARRATION_PLUGIN_ID = "narration";
export const NARRATION_NAMESPACE = "pi-narration";
export const NARRATION_METADATA_VERSION = 1;
export const SESSION_UI_METADATA_CUSTOM_TYPE = "pi-web.session-ui-metadata";

export const NARRATOR_STYLES = ["minimal", "descriptive", "insightful", "conversational", "custom"] as const;
export type NarratorStyle = (typeof NARRATOR_STYLES)[number];

export interface NarrationModelRef {
  provider?: string;
  modelId?: string;
}

export interface NarratorConfig {
  enabled?: boolean;
  model?: NarrationModelRef;
  minIntervalMs?: number;
  style?: NarratorStyle;
  customInstructions?: string;
  inputTokenBudget?: number;
  liveOutputTokens?: number;
  retrospectiveEnabled?: boolean;
  retrospectiveOutputTokens?: number;
}

export interface ResolvedNarratorConfig {
  enabled: boolean;
  provider?: string;
  modelId?: string;
  minIntervalMs: number;
  style: NarratorStyle;
  customInstructions: string;
  inputTokenBudget: number;
  liveOutputTokens: number;
  retrospectiveEnabled: boolean;
  retrospectiveOutputTokens: number;
}

export const NARRATOR_DEFAULTS = {
  enabled: false,
  minIntervalMs: 3_000,
  style: "insightful" as NarratorStyle,
  inputTokenBudget: 4_096,
  liveOutputTokens: 64,
  retrospectiveEnabled: true,
  retrospectiveOutputTokens: 256,
};

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function isStyle(value: unknown): value is NarratorStyle {
  return NARRATOR_STYLES.some((style) => style === value);
}

export function resolveNarratorConfig(value: NarratorConfig | undefined): ResolvedNarratorConfig {
  const config = value ?? {};
  const provider = config.model?.provider?.trim();
  const modelId = config.model?.modelId?.trim();
  return {
    enabled: config.enabled === true,
    ...(provider !== undefined && provider !== "" && modelId !== undefined && modelId !== ""
      ? { provider, modelId }
      : {}),
    minIntervalMs: clamp(config.minIntervalMs, NARRATOR_DEFAULTS.minIntervalMs, 1_000, 60_000),
    style: isStyle(config.style) ? config.style : NARRATOR_DEFAULTS.style,
    customInstructions: (config.customInstructions ?? "").trim().slice(0, 2_000),
    inputTokenBudget: clamp(config.inputTokenBudget, NARRATOR_DEFAULTS.inputTokenBudget, 256, 32_768),
    liveOutputTokens: clamp(config.liveOutputTokens, NARRATOR_DEFAULTS.liveOutputTokens, 16, 512),
    retrospectiveEnabled: config.retrospectiveEnabled !== false,
    retrospectiveOutputTokens: clamp(config.retrospectiveOutputTokens, NARRATOR_DEFAULTS.retrospectiveOutputTokens, 64, 4_096),
  };
}

export function narratorConfigured(config: ResolvedNarratorConfig): boolean {
  return config.enabled && config.provider !== undefined && config.modelId !== undefined;
}

export type NarrationStatus = "active" | "complete" | "failed" | "cancelled";
export type RetrospectiveState = "none" | "pending" | "ready" | "failed";

/** One agent row; the overlay renders these and their timers. */
export interface NarrationRow {
  sessionId: string;
  name: string;
  subagent: boolean;
  status: NarrationStatus;
  summary?: string;
  summaryAt?: number;
  startedAt: number;
  completedAt?: number;
  retrospective?: string;
  retrospectiveState: RetrospectiveState;
}

/** Public session metadata record, published by the extension for the overlay. */
export interface NarrationMetadataRecord {
  v: typeof NARRATION_METADATA_VERSION;
  sessionId: string;
  executionId: string;
  updatedAt: number;
  agent: NarrationRow;
  metrics: {
    succeeded: number;
    failed: number;
    suppressedDuplicates: number;
    skippedUnchanged: number;
    lastLatencyMs?: number;
    lastError?: string;
  };
}

export const NARRATION_MAX_SUMMARY_LENGTH = 400;
export const NARRATION_LIVE_MAX_WORDS = 24;

/** Safe one-line text: control, bidi and zero-width formatting characters stripped. */
export function cleanNarrationText(value: string, maxLength: number): string | undefined {
  const text = value
    // eslint-disable-next-line no-control-regex -- strip C0/C1 controls, bidi overrides and zero-width characters.
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^["'`]+|["'`]+$/gu, "")
    .trim();
  if (text === "") return undefined;
  const clipped = text.length <= maxLength ? text : `${text.slice(0, maxLength).replace(/[\s,;:.]+$/u, "")}…`;
  return clipped === "" ? undefined : clipped;
}

/** Remove credential-shaped values before activity reaches a narration provider. */
export function redactSecrets(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[redacted private key]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/gu, "[redacted]")
    .replace(/\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{8,}\b/gu, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[redacted]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gu, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 [redacted]")
    .replace(/\b(api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|password|passwd)\b(\s*[:=]\s*)(["']?)([^\s"',;}]+)\3/giu, "$1$2$3[redacted]$3")
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/giu, "$1$2:[redacted]@");
}

/**
 * Keep both ends of a long text, biased toward the tail where tool outcomes and
 * errors usually appear. The marker makes the omission explicit to the model.
 */
export function clipHeadTail(value: string, maxLength: number, headRatio = 0.3): string {
  if (value.length <= maxLength) return value;
  const marker = " … ";
  if (maxLength <= marker.length + 2) return value.slice(-maxLength);
  const content = maxLength - marker.length;
  const headLength = Math.max(1, Math.floor(content * Math.min(0.8, Math.max(0.1, headRatio))));
  const tailLength = Math.max(1, content - headLength);
  return `${value.slice(0, headLength).trimEnd()}${marker}${value.slice(-tailLength).trimStart()}`;
}

/** Keep whole words; mark a word-cap truncation with an ellipsis. */
export function clipWords(value: string | undefined, maxWords: number): string | undefined {
  if (value === undefined) return undefined;
  const words = value.split(" ").filter((word) => word !== "");
  if (words.length <= maxWords) return value;
  return `${words.slice(0, maxWords).join(" ")}…`;
}
