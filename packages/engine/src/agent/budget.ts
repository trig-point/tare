import type { LookupAdapters } from "../lookup/index.ts";

type Bucket = "off_search" | "off_product" | "usda";
type Answer = { status: string; statusCode?: number; httpStatus?: number };
/** Per-turn vendor caps; OFF is split because its search limit is a tenth of its product limit. */
export const vendorBudget: Record<Bucket, number> = {
  off_search: 6,
  off_product: 30,
  usda: 40,
};
const offRefusal = { status: "rate_limited", retryAfterMs: 0 };
const usdaRefusal = { status: "error", reason: "http", statusCode: 429 };

/**
 * Wraps the vendor adapters for one turn: a vendor over its cap, or one that
 * already answered rate limited, gets no network call and reports rate limited,
 * so a miss behind it is never definite.
 */
export function budgetAdapters(adapters: LookupAdapters): LookupAdapters {
  const used: Record<Bucket, number> = {
    off_search: 0,
    off_product: 0,
    usda: 0,
  };
  const limited = new Set<string>();
  const limit =
    <Args extends unknown[], Result extends Answer>(
      bucket: Bucket,
      call: (...args: Args) => Promise<Result>,
    ) =>
    async (...args: Args): Promise<Result> => {
      const vendor = bucket === "usda" ? "usda" : "off";
      if (limited.has(vendor) || used[bucket] >= vendorBudget[bucket])
        return (vendor === "usda"
          ? usdaRefusal
          : offRefusal) as unknown as Result;
      used[bucket]++;
      const answer = await call(...args);
      if (
        answer.status === "rate_limited" ||
        answer.statusCode === 429 ||
        answer.httpStatus === 429
      )
        limited.add(vendor);
      return answer;
    };
  return {
    usda: {
      ...adapters.usda,
      search: limit("usda", adapters.usda.search),
      fetchCandidate: limit("usda", adapters.usda.fetchCandidate),
      searchCandidates: limit("usda", adapters.usda.searchCandidates),
      fetchById: limit("usda", adapters.usda.fetchById),
    },
    off: {
      ...adapters.off,
      lookupBarcode: limit("off_product", adapters.off.lookupBarcode),
      searchName: limit("off_search", adapters.off.searchName),
    },
  };
}
