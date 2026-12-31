export interface BatchInput {
  /** Amount at base scale, in the same unit as `step`. */
  baseAmount: number;
  /** Smallest increment the amount may move by. */
  step: number;
  /** Kcal this input contributes at base scale; 0 for water or salt. */
  baseKcal: number;
}

export interface BatchScaleRequest {
  inputs: readonly BatchInput[];
  containers: number;
  /** Largest kcal one container may hold. */
  cap: number;
  /**
   * The only test of whether amounts (in input order) work. If it holds for
   * some amounts, it must hold for smaller ones.
   */
  fits: (amounts: readonly number[]) => boolean;
}

export type BatchScaleResult =
  | {
      readonly ok: true;
      readonly amounts: readonly number[];
      /** The largest scale whose rounded amounts fit; zero-kcal inputs may sit below it. */
      readonly scale: number;
    }
  | { readonly ok: false; readonly reason: "no_fit" };

const MAX_DOUBLINGS = 64;
const MAX_BISECTIONS = 200;

export function roundedAmount(
  baseAmount: number,
  step: number,
  scale: number,
): number {
  const steps = Math.max(1, Math.floor((baseAmount * scale) / step + 0.5));
  return steps * step;
}

/** Narrows [low, high] to where `isLow` flips; `isLow(low)` holds, `isLow(high)` does not. */
function bisect(
  low: number,
  high: number,
  isLow: (scale: number) => boolean,
): { low: number; high: number } {
  for (let round = 0; round < MAX_BISECTIONS; round += 1) {
    const middle = (low + high) / 2;
    if (middle === low || middle === high) break;
    if (isLow(middle)) low = middle;
    else high = middle;
  }
  return { low, high };
}

function assertValid({ inputs, containers, cap }: BatchScaleRequest): void {
  const positive = (value: number) => Number.isFinite(value) && value > 0;
  const valid =
    inputs.length > 0 &&
    positive(containers) &&
    positive(cap) &&
    inputs.every(
      (input) =>
        positive(input.baseAmount) &&
        positive(input.step) &&
        Number.isFinite(input.baseKcal) &&
        input.baseKcal >= 0,
    );
  if (!valid) {
    throw new RangeError("scaleBatch needs positive amounts, steps and cap");
  }
}

/**
 * Finds the largest scale whose step-rounded amounts still pass `fits`.
 * Kcal inputs take that scale; zero-kcal inputs round at the ideal scale,
 * clamped into the span where the kcal inputs do not change.
 */
export function scaleBatch(request: BatchScaleRequest): BatchScaleResult {
  assertValid(request);
  const { inputs, containers, cap, fits } = request;
  const amountsAt = (scale: number) =>
    inputs.map((input) => roundedAmount(input.baseAmount, input.step, scale));
  const fitsAt = (scale: number) => fits(amountsAt(scale));

  const totalKcal = inputs.reduce((sum, input) => sum + input.baseKcal, 0);
  // Scale 0 rounds every input up to one step: the smallest possible batch.
  if (totalKcal === 0 || !fitsAt(0)) return { ok: false, reason: "no_fit" };

  const idealScale = (cap * containers) / totalKcal;
  let low = 0;
  let high = idealScale;
  for (let doublings = 0; fitsAt(high); doublings += 1) {
    if (doublings >= MAX_DOUBLINGS) {
      throw new RangeError("scaleBatch: fits never rejects larger amounts");
    }
    low = high;
    high *= 2;
  }
  const bestScale = bisect(low, high, fitsAt).low;

  const bestAmounts = amountsAt(bestScale);
  const keepsKcalAmounts = (scale: number) =>
    inputs.every(
      (input, index) =>
        input.baseKcal === 0 ||
        roundedAmount(input.baseAmount, input.step, scale) ===
          bestAmounts[index],
    );
  const spanStart = keepsKcalAmounts(0)
    ? 0
    : bisect(0, bestScale, (scale) => !keepsKcalAmounts(scale)).high;
  const zeroKcalScale = Math.min(bestScale, Math.max(spanStart, idealScale));

  return {
    ok: true,
    scale: bestScale,
    amounts: inputs.map((input, index) =>
      input.baseKcal === 0
        ? roundedAmount(input.baseAmount, input.step, zeroKcalScale)
        : (bestAmounts[index] as number),
    ),
  };
}
