import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { dayName } from "./goals-api.ts";
import { clientId } from "./outbox-store.ts";
import { planKey } from "./plan-api.ts";
import { historyKey } from "./profile-api.ts";
import { todayKey } from "./today-api.ts";

export const questionSchema = z.object({
  id: z.number(),
  kind: z.string(),
  subject_ref: z.string(),
  prompt: z.string(),
  answer_schema: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
export type Question = z.infer<typeof questionSchema>;
export type LabelValues = {
  kcal: string;
  protein_g: string;
  carbs_g: string;
  fat_g: string;
  fiber_g: string;
  source: string;
};
export const blankLabel: LabelValues = {
  kcal: "",
  protein_g: "",
  carbs_g: "",
  fat_g: "",
  fiber_g: "",
  source: "",
};

export const questionsKey = (person: number) => ["questions", person] as const;

export async function readQuestions(signal: AbortSignal) {
  return z
    .object({ questions: z.array(questionSchema) })
    .parse(await api("/api/questions", { signal })).questions;
}

export async function answerQuestion(id: number, answer: unknown) {
  return z
    .object({
      id: z.number(),
      status: z.literal("answered"),
      weight_logged: z.boolean().optional(),
    })
    .parse(
      await api("/api/questions/answer", {
        method: "POST",
        body: JSON.stringify({ id, answer }),
      }),
    );
}

export function labelAnswer(values: LabelValues) {
  const number = (value: string) => Number(value.trim());
  return {
    kcal: number(values.kcal),
    protein_g: number(values.protein_g),
    carbs_g: number(values.carbs_g),
    fat_g: number(values.fat_g),
    ...(values.fiber_g.trim() === ""
      ? {}
      : { fiber_g: number(values.fiber_g) }),
    source: values.source.trim(),
  };
}

// An advisory review accepts a bare confirmation; a blocking one needs corrections.
export function advisory(question: Question) {
  return question.answer_schema.mode === "advisory";
}

const approvalIds = new Map<number, string>();

/** Approve for a question; a week approval keeps one id until it is answered, so a retry after a lost reply replays. */
export function approveAnswer(question: Question): {
  action: "approve";
  mutation_id?: string;
} {
  if (question.kind !== "approve_week") return { action: "approve" as const };
  const mutation_id =
    approvalIds.get(question.id) ?? clientId(globalThis.crypto);
  approvalIds.set(question.id, mutation_id);
  return { action: "approve" as const, mutation_id };
}

export const forgetApproval = (id: number) => approvalIds.delete(id);

/** The week an approve_week question is about, as "Sun, Jan 4 to Sat, Jan 10". */
export function weekRange(question: Question) {
  const parsed = z.iso.date().safeParse(question.answer_schema.week_start);
  if (!parsed.success) return null;
  const last = new Date(
    Date.parse(`${parsed.data}T12:00:00Z`) + 6 * 86_400_000,
  );
  return `${dayName(parsed.data)} to ${dayName(last.toISOString().slice(0, 10))}`;
}

const lunchExtras = z.object({
  window_start: z.string(),
  window_end: z.string(),
  estimate_cents: z.number().int().nonnegative(),
  payer: z.string(),
});

/** The window, estimate and payer an order_lunch_today question was raised for, or null when the extras are unusable. */
export function lunchHint(question: Question) {
  const parsed = lunchExtras.safeParse(question.answer_schema);
  if (!parsed.success) return null;
  const { window_start, window_end, estimate_cents, payer } = parsed.data;
  return `${window_start} to ${window_end}, about $${(estimate_cents / 100).toFixed(2)}, ${payer}`;
}

/** Shown on the screen after a lunch answer, because the question leaves the deck once it closes. */
export function lunchNotice(question: Question, error: unknown) {
  if (question.kind !== "order_lunch_today" || !(error instanceof ApiError))
    return null;
  if (error.status === 409 && error.code === "order_superseded")
    return "Plan kept";
  if (error.status === 409 && error.code === "already_answered")
    return "Question closed";
  return null;
}

// The engine puts a recipe's slot, inputs and per-container nutrition here.
export function questionDetails(question: Question) {
  return z.array(z.string()).catch([]).parse(question.answer_schema.details);
}

const lateTarget = z.object({
  target: z.object({ type: z.enum(["new", "existing"]) }),
});

// The engine accepts a late list only into a new order; an existing one can only be ignored.
export function lateTargetIsNew(question: Question) {
  const parsed = lateTarget.safeParse(question.answer_schema);
  return parsed.success && parsed.data.target.type === "new";
}

export async function refreshAnswered(
  client: QueryClient,
  person: number,
  diaryChanged = false,
) {
  await Promise.all([
    client.invalidateQueries({ queryKey: questionsKey(person) }),
    client.invalidateQueries({ queryKey: ["search_foods", person] }),
    client.invalidateQueries({ queryKey: planKey(person) }),
    ...(diaryChanged
      ? [
          client.invalidateQueries({ queryKey: todayKey(person) }),
          client.invalidateQueries({ queryKey: historyKey(person) }),
        ]
      : []),
  ]);
}
