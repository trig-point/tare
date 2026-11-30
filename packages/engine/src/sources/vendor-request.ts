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

export function unsafeVendorUrl(
  url: URL,
  unsafe?: VendorRequest["unsafeEgress"],
  includeOrigin = true,
) {
  if (!unsafe) return false;
  return (
    unsafe(includeOrigin ? url.href : `${url.pathname}${url.search}`) ||
    [...url.searchParams.values()].some((value) => unsafe(value))
  );
}

export function discardBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

export async function readVendorJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("invalid_response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 1_000_000) {
        void reader.cancel().catch(() => undefined);
        throw new Error("invalid_response");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
