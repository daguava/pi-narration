/** One bounded, abort-raced dedicated-model request; never falls back to a session model. */
export async function generateNarrationText(registry, ref, request) {
    const model = registry.find(ref.provider, ref.modelId);
    if (model === undefined)
        throw new Error(`Narration model is unavailable: ${ref.provider}/${ref.modelId}`);
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(new Error("Narration request timed out")); }, request.timeoutMs);
    timer.unref?.();
    const onAbort = () => { controller.abort(request.signal?.reason ?? new Error("Narration request aborted")); };
    if (request.signal !== undefined) {
        if (request.signal.aborted)
            onAbort();
        else
            request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const aborted = new Promise((_resolve, reject) => {
        if (controller.signal.aborted)
            reject(controller.signal.reason);
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    try {
        const stream = registry.streamSimple(model, {
            systemPrompt: request.systemPrompt,
            messages: [{ role: "user", content: request.userMessage, timestamp: Date.now() }],
        }, { maxTokens: request.maxTokens, signal: controller.signal });
        return await Promise.race([aborted, (async () => {
                let streamed = "";
                let final;
                for await (const event of stream) {
                    if (event.type === "text_delta" && event.delta !== undefined)
                        streamed += event.delta;
                    else if (event.type === "done" && event.message !== undefined)
                        final = event.message;
                    else if (event.type === "error")
                        throw new Error(event.error?.errorMessage ?? "Narration provider failed");
                }
                let text = streamed;
                if (final !== undefined) {
                    const parts = final.content.flatMap((part) => part.type === "text" ? [part.text] : []);
                    // Providers split paragraphs into separate parts; joining with "" glued sentences.
                    text = parts.join(" ");
                }
                return { text };
            })()]);
    }
    finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
    }
}
