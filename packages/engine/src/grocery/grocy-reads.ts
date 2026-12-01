import { isDeepStrictEqual } from "node:util";
import { OperationError } from "../operations/registry.ts";

type Read = { key: string; fetch: () => Promise<unknown> };
type Answer = { value: unknown } | { error: unknown };
export type GrocyReads<Result> = Generator<Read, Result, unknown>;
const conflict = Symbol("conflicting Grocy reads");
export type GrocyMemo = Map<string | typeof conflict, Answer>;

export function* grocyRead<Value>(
  key: readonly unknown[],
  fetch: () => Promise<Value>,
): GrocyReads<Value> {
  return (yield { key: JSON.stringify(key), fetch }) as Value;
}

function resume<Result>(reads: GrocyReads<Result>, answer: Answer) {
  return "error" in answer
    ? reads.throw(answer.error)
    : reads.next(answer.value);
}

export async function runGrocy<Result>(
  reads: GrocyReads<Result>,
  memo?: GrocyMemo,
) {
  let step = reads.next();
  while (!step.done) {
    const { key, fetch } = step.value;
    let answer: Answer;
    try {
      answer = { value: await fetch() };
    } catch (error) {
      answer = { error };
    }
    if (memo) {
      const prior = memo.get(key);
      if (prior && !isDeepStrictEqual(prior, answer))
        memo.set(conflict, answer);
      memo.set(key, answer);
    }
    step = resume(reads, answer);
  }
  return step.value;
}

// Replay needs complete and consistent Grocy evidence before a write.
export function replayGrocy<Result>(
  reads: GrocyReads<Result>,
  memo: GrocyMemo,
) {
  if (memo.has(conflict))
    throw new OperationError(409, "grocery_snapshot_stale");
  let step = reads.next();
  while (!step.done) {
    const answer = memo.get(step.value.key);
    if (!answer) throw new OperationError(409, "grocery_snapshot_stale");
    step = resume(reads, answer);
  }
  return step.value;
}
