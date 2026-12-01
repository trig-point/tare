export interface VendorRequest {
  signal?: AbortSignal;
  vendorCalls?: Partial<Record<"off" | "usda" | "grocy", number>>;
  unsafeEgress?: (payload: string) => boolean;
}

export function countVendorCall(
  options: VendorRequest | undefined,
  vendor: "off" | "usda" | "grocy",
) {
  const calls = options?.vendorCalls;
  if (calls) calls[vendor] = (calls[vendor] ?? 0) + 1;
}

export function vendorSignal(
  options: VendorRequest | undefined,
  timeoutMs: number,
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

function decodePercent(text: string) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let offset = 0; offset < run.length; offset += 3)
      bytes[offset / 3] = Number.parseInt(
        run.slice(offset + 1, offset + 3),
        16,
      );
    return decoder.decode(bytes);
  });
}

export function unsafeVendorUrl(
  url: URL,
  unsafe?: VendorRequest["unsafeEgress"],
  includeOrigin = true,
) {
  if (!unsafe) return false;
  const rawPath = url.pathname;
  if (unsafe(includeOrigin ? url.href : `${rawPath}${url.search}`)) return true;
  if (unsafe(decodePercent(rawPath)) || unsafe(decodePercent(url.search)))
    return true;
  for (const [key, value] of url.searchParams) {
    if (
      unsafe(key) ||
      unsafe(value) ||
      unsafe(decodePercent(key)) ||
      unsafe(decodePercent(value))
    )
      return true;
  }
  return false;
}

export function discardBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

export async function readVendorJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("invalid_response");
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
      if (bytes > 1_000_000) {
        cancel();
        throw new Error("invalid_response");
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}
