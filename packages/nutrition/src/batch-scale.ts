export interface BatchInput {
  baseAmount: number;
  step: number;
  baseKcal: number;
}

export interface BatchScaleRequest {
  inputs: readonly BatchInput[];
  containers: number;
  cap: number;
  fits: (amounts: readonly number[]) => boolean;
}

export type BatchScaleResult =
  | { readonly ok: true; readonly amounts: readonly number[] }
  | { readonly ok: false; readonly reason: "no_fit" };

export function scaleBatch(_request: BatchScaleRequest): BatchScaleResult {
  return { ok: false, reason: "no_fit" };
}
