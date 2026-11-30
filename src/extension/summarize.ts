import type { AssistantMessage, Model, Api } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SummaryOutcome {
  text: string;
}

interface ModelRegistryLike {
  find(provider: string, modelId: string): Model<Api> | undefined;
  streamSimple(model: Model<Api>, context: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] }, options?: {
    maxTokens?: number;
    reasoning?: never;
    signal?: AbortSignal;
  }): AsyncIterable<{ type: string; delta?: string; error?: { errorMessage?: string }; message?: AssistantMessage }>;
}

/** One bounded, abort-raced dedicated-model request; never falls back to a session model. */
export async function generateNarrationText(
  registry: Pick<ExtensionContext["modelRegistry"], "find" | "streamSimple"> | ModelRegistryLike,
  ref: { provider: string; modelId: string },
  request: { systemPrompt: string; userMessage: string; maxTokens: number; timeoutMs: number; signal?: AbortSignal },
): Promise<SummaryOutcome> {
  const model = registry.find(ref.provider, ref.modelId);
  if (model === undefined) throw new Error(`Narration model is unavailable: ${ref.provider}/${ref.modelId}`);
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(new Error("Narration request timed out")); }, request.timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  const onAbort = (): void => { controller.abort(request.signal?.reason ?? new Error("Narration request aborted")); };
  if (request.signal !== undefined) {
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
  }
  const aborted = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    const stream = registry.streamSimple(model, {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: request.userMessage, timestamp: Date.now() }],
    }, { maxTokens: request.maxTokens, signal: controller.signal });
    return await Promise.race([aborted, (async () => {
      let streamed = "";
      let final: AssistantMessage | undefined;
      for await (const event of stream) {
        if (event.type === "text_delta" && event.delta !== undefined) streamed += event.delta;
        else if (event.type === "done" && event.message !== undefined) final = event.message;
        else if (event.type === "error") throw new Error(event.error?.errorMessage ?? "Narration provider failed");
      }
      let text = streamed;
      if (final !== undefined) {
        const parts = final.content.flatMap((part) => part.type === "text" ? [part.text] : []);
        // Providers split paragraphs into separate parts; joining with "" glued sentences.
        text = parts.join(" ");
      }
      return { text };
    })()]);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
  }
}
