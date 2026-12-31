const bodyLimitBytes = 1_000_000;

export async function readBoundedBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onOverflow: () => void | Promise<void>,
  signal?: AbortSignal,
): Promise<{ kind: "complete"; chunks: Uint8Array[] } | { kind: "too_large" }> {
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    if (signal?.aborted) cancel();
    signal?.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > bodyLimitBytes) {
        const cancellation = onOverflow();
        if (cancellation) await cancellation;
        return { kind: "too_large" };
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  return { kind: "complete", chunks };
}
