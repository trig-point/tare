import { OperationError } from "../operations/registry.ts";

type Read = { key: string; fetch: () => Promise<unknown> };
type Answer = { value: unknown } | { error: unknown };
export type GrocyReads<Result> = Generator<Read, Result, unknown>;
export type GrocyMemo = Map<string, Answer>;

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
    memo?.set(key, answer);
    step = resume(reads, answer);
  }
  return step.value;
}

// A miss must abort before a write can use incomplete Grocy evidence.
export function replayGrocy<Result>(
  reads: GrocyReads<Result>,
  memo: GrocyMemo,
) {
  let step = reads.next();
  while (!step.done) {
    const answer = memo.get(step.value.key);
    if (!answer) throw new OperationError(409, "grocery_snapshot_stale");
    step = resume(reads, answer);
  }
  return step.value;
}
