import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { closePayerCardQuestion } from "../queries/plan-cards/close-payer-card-question.ts";
import { deletePayerCard } from "../queries/plan-cards/delete-payer-card.ts";
import { listCards } from "../queries/plan-cards/list-cards.ts";
import { listPayerCards } from "../queries/plan-cards/list-payer-cards.ts";
import { setPayerCardAsked } from "../queries/plan-cards/set-payer-card-asked.ts";
import { upsertPayerCard } from "../queries/plan-cards/upsert-payer-card.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";
import { readPayers } from "./payers.ts";

const questionKind = "payer_card_missing";

/** A payer name as the engine compares it; SQLite NOCASE folds ASCII only. */
export const payerKey = (name: string) => name.trim().toLowerCase();

/** Each kept choice by payer key. `listed` is the one test of "the card is in the latest list". */
export function payerCards(database: Database, userId: number) {
  return new Map(
    listPayerCards(database, { user_id: userId }).map((row) => [
      row.payer_key,
      {
        card_id: row.card_id,
        listed: Boolean(row.listed),
        asked: Boolean(row.asked),
      },
    ]),
  );
}

function closeQuestion(
  database: Database,
  userId: number,
  key: string,
  at: Date,
) {
  closePayerCardQuestion(
    database,
    { now: at.toISOString() },
    { user_id: userId, subject_ref: key },
  );
}

/**
 * Asks once when an active payer's chosen card is gone, and closes the question when the card is
 * back or the payer is removed. Call it inside the write transaction that changed either.
 */
export function reconcilePayerCards(
  database: Database,
  userId: number,
  at: Date,
  questionKinds: ReadonlyMap<string, QuestionKind> | undefined,
) {
  if (!questionKinds) throw new Error("Question kinds missing");
  const names = new Map(
    readPayers(database, userId).map(({ name }) => [payerKey(name), name]),
  );
  for (const [key, choice] of payerCards(database, userId)) {
    const name = names.get(key);
    const gone = name !== undefined && !choice.listed;
    if (gone === choice.asked) continue;
    if (gone)
      createQuestion(
        database,
        {
          userId,
          kind: questionKind,
          subjectRef: key,
          prompt: `The card for ${name} is not on your account. Its orders are paused.`,
        },
        { now: () => at },
        questionKinds,
      );
    else closeQuestion(database, userId, key, at);
    setPayerCardAsked(
      database,
      { asked: Number(gone) },
      { user_id: userId, payer_key: key },
    );
  }
}

/** Dismissing changes nothing: the order waits until the card returns or the person picks another. */
export function payerCardQuestionKinds(): [string, QuestionKind][] {
  const kind: QuestionKind = {
    name: questionKind,
    answer: zod.strictObject({ action: zod.literal("dismiss") }),
    personOnly: true,
    apply(scope, question) {
      if (question.user_id === null)
        throw new Error("Card question has no owner");
      const choice = payerCards(scopeDatabase(scope), question.user_id).get(
        question.subject_ref,
      );
      return choice && !choice.listed
        ? { status: "applied" }
        : { status: "superseded" };
    },
  };
  return [[kind.name, kind]];
}

function cardsView(database: Database, userId: number) {
  const choices = payerCards(database, userId);
  return {
    cards: listCards(database, { user_id: userId }),
    choices: readPayers(database, userId).flatMap(({ name }) => {
      const choice = choices.get(payerKey(name));
      return choice
        ? [{ payer: name, card_id: choice.card_id, missing: !choice.listed }]
        : [];
    }),
  };
}

const cardsOutput = zod.strictObject({
  cards: zod.array(
    zod.strictObject({
      card_id: zod.string(),
      brand: zod.string(),
      last_four: zod.string(),
    }),
  ),
  choices: zod.array(
    zod.strictObject({
      payer: zod.string(),
      card_id: zod.string(),
      missing: zod.boolean(),
    }),
  ),
});
const shared = {
  path: "/api/plan/payer-cards",
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser",
  admin: false,
} as const;

export const payerCardOperations = [
  defineOperation({
    ...shared,
    name: "read_payment_cards",
    method: "GET",
    input: zod.strictObject({}),
    output: cardsOutput,
    handler(_input, context) {
      const person = operationPerson(context);
      return { status: 200, body: cardsView(context.database, person.id) };
    },
  }),
  defineOperation({
    ...shared,
    name: "set_payer_card",
    method: "POST",
    bodyLimit: 1024,
    input: zod.strictObject({
      payer: zod.string(),
      card_id: zod.string().nullable(),
    }),
    output: cardsOutput,
    handler({ payer, card_id }, context) {
      const person = operationPerson(context);
      const { database, clock } = context;
      const body = writeTransaction(database, () => {
        const key = payerKey(payer);
        const active = readPayers(database, person.id).some(
          ({ name }) => payerKey(name) === key,
        );
        const listed =
          card_id === null ||
          listCards(database, { user_id: person.id }).some(
            (card) => card.card_id === card_id,
          );
        if (!active || !listed)
          throw new OperationError(409, "payer_card_unavailable");
        const current = payerCards(database, person.id).get(key);
        if ((current?.card_id ?? null) !== card_id) {
          closeQuestion(database, person.id, key, clock.now());
          const choice = { user_id: person.id, payer_key: key };
          if (card_id === null) deletePayerCard(database, choice);
          else upsertPayerCard(database, { ...choice, card_id });
        }
        return cardsView(database, person.id);
      });
      return { status: 200, body };
    },
  }),
];
