import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { writeTransaction } from "../../../packages/engine/src/db.ts";
import { mealNutritionKinds } from "../../../packages/engine/src/meal-nutrition/index.ts";
import { createOrder } from "../../../packages/engine/src/orders/index.ts";
import {
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "../../../packages/engine/test/support/submit-week.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { ApiError } from "../src/api.ts";
import { findFood } from "../src/food-api.ts";
import { dayName } from "../src/goals-api.ts";
import {
  answerQuestion,
  approveAnswer,
  blankLabel,
  forgetApproval,
  labelAnswer,
  lunchNotice,
  readQuestions,
} from "../src/questions-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { QuestionList, QuestionDeck, deckPosition, extendRound, startRound } =
  await import("../src/questions.tsx");
const signal = new AbortController().signal;

async function withMeals(context: TestContext) {
  const setup = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", setup.admin.request);
  writeTransaction(setup.database, (scope) =>
    createOrder(
      scope,
      setup.admin.user,
      {
        service: "Example meals",
        delivery_date: "2026-02-10",
        status: "scheduled",
        meals: [
          { name: "Example bowl", chef: null, quantity: 1 },
          { name: "Example curry", chef: null, quantity: 1 },
        ],
      },
      mealNutritionKinds,
      "2026-01-01T00:00:00.000Z",
    ),
  );
  return setup.admin.user.id;
}

const withClient = (element: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, element),
  );
const render = (person: number, questions: unknown) =>
  withClient(
    createElement(QuestionList, {
      person,
      questions: questions as never,
      failed: false,
      online: true,
    }),
  );
const question = (
  id: number,
  kind: string,
  answer_schema: Record<string, unknown> = {},
) => ({
  id,
  kind,
  subject_ref: String(id),
  prompt: `Example ${kind}`,
  answer_schema,
  created_at: "2026-01-01T00:00:00.000Z",
});
const deck = (questions: ReturnType<typeof question>[], start: number) =>
  withClient(
    createElement(QuestionDeck, {
      person: 1,
      questions,
      online: true,
      start,
      onClose: () => {},
    }),
  );

test("the questions page shows the waiting count or an empty state", async (context) => {
  const person = await withMeals(context);
  const markup = render(person, await readQuestions(signal));
  assert.match(markup, />2 waiting</);
  assert.match(markup, /Enter label values for Example bowl/);
  assert.match(render(person, []), /No open questions/);
  assert.doesNotMatch(render(person, []), /waiting/);
  const failed = withClient(
    createElement(QuestionList, {
      person,
      questions: undefined,
      failed: true,
      online: true,
    }),
  );
  assert.match(failed, /Couldn’t load questions/);
  assert.match(failed, /<p hidden="">Loading\.\.\.<\/p>/);
});

test("the nutrition form submits, closes the question and adds the food", async (context) => {
  const person = await withMeals(context);
  const [bowl] = (await readQuestions(signal)).filter((question) =>
    question.prompt.includes("Example bowl"),
  );
  assert.ok(bowl);
  await answerQuestion(
    bowl.id,
    labelAnswer({
      ...blankLabel,
      kcal: "600",
      protein_g: " 35 ",
      carbs_g: "60",
      fat_g: "20",
      source: "Example package",
    }),
  );
  const remaining = await readQuestions(signal);
  assert.deepEqual(
    remaining.map((question) => question.prompt),
    ["Enter label values for Example curry (1 whole meal)."],
  );
  assert.match(render(person, remaining), />1 waiting</);
  const found = await findFood("Example bowl", signal);
  assert.deepEqual(
    found.foods.map((food) => [food.name, food.kcal, food.protein_g]),
    [["Example bowl", 600, 35]],
  );
});

test("the sheet shows one question at a time with its answer controls and Skip", () => {
  const questions = [
    question(1, "meal_nutrition"),
    question(2, "held_order_email"),
    question(3, "order_late_list", { target: { type: "existing", id: 1 } }),
    question(4, "order_late_list", { target: { type: "new" } }),
    question(5, "order_delivery_date"),
    question(6, "order_review", { mode: "advisory" }),
    question(7, "order_review", { mode: "blocking" }),
    question(8, "scale_implausible"),
    question(9, "scale_unmapped"),
  ];
  const controls = (start: number) =>
    deck(questions, start).match(
      /type="(date|number)"|>(Save and next|Process email|Discard|Accept|Ignore|Looks right|Keep|Got it|Answer this one with your agent\.)</g,
    );
  const cases: [number, string[]][] = [
    [1, [...Array(5).fill('type="number"'), ">Save and next<"]],
    [2, [">Process email<", ">Discard<"]],
    [3, [">Ignore<"]],
    [4, [">Accept<", ">Ignore<"]],
    [5, ['type="date"', ">Save and next<"]],
    [6, [">Looks right<"]],
    [7, [">Answer this one with your agent.<"]],
    [8, [">Keep<", ">Discard<"]],
    [9, [">Got it<"]],
  ];
  for (const [start, expected] of cases) {
    assert.deepEqual(controls(start), expected, `question ${start}`);
    const markup = deck(questions, start);
    assert.match(markup, />1 of 9</);
    assert.equal(markup.match(/<article/g)?.length, 1);
    assert.match(markup, />Skip for now</);
    assert.doesNotMatch(markup, /textarea|JSON/);
  }
});

test("a round starts at the chosen question and keeps answered ones in place", () => {
  assert.deepEqual(startRound([10, 11, 12], 11), [11, 12, 10]);
  assert.deepEqual(startRound([10, 11, 12], 99), [10, 11, 12]);
  // Answering 10 opened 11 and 12; answering 11 must still lead to 12.
  const round = extendRound([10], [11, 12]);
  assert.deepEqual(round, [10, 11, 12]);
  assert.equal(extendRound(round, [12]), round);
  assert.equal(deckPosition(round, new Set([12]), 2), 2);
  assert.equal(deckPosition(round, new Set([10, 11]), 2), 3);
  assert.match(deck([], 0), />All caught up</);
});

test("a week approval shows its dates, keeps one id until answered, and answers a real submit", async (context) => {
  const week = question(11, "approve_week", { week_start: weekStart });
  const markup = deck([week], 11);
  assert.ok(
    markup.includes(`>${dayName("2026-01-04")} to ${dayName("2026-01-10")}<`),
  );
  assert.deepEqual(markup.match(/>(Approve|Change)</g), [
    ">Approve<",
    ">Change<",
  ]);
  const first = approveAnswer(week);
  assert.deepEqual(approveAnswer(week), first);
  forgetApproval(week.id);
  assert.notEqual(approveAnswer(week).mutation_id, first.mutation_id);
  // A recipe draft keeps its payload without an id.
  assert.deepEqual(approveAnswer(question(12, "recipe_draft")), {
    action: "approve",
  });
  const setup = await passingWeek(context);
  context.mock.method(globalThis, "fetch", setup.admin.request);
  await submit(setup.admin, await weekRevision(setup.admin), weekStart);
  const [raised] = await readQuestions(signal);
  assert.equal(raised?.kind, "approve_week");
  await answerQuestion(raised?.id as number, approveAnswer(raised as never));
  assert.deepEqual(await readQuestions(signal), []);
  assert.equal(
    setup.database.prepare("SELECT state FROM plan_weeks").pluck().get(),
    "approved",
  );
});

test("a lunch question shows its hint, Yes and No, and a notice for a closed answer", () => {
  const lunch = question(1, "order_lunch_today", {
    window_start: "10:00",
    window_end: "11:30",
    estimate_cents: 2000,
    payer: "Work",
  });
  const markup = deck([lunch], 1);
  assert.match(markup, />Lunch order</);
  assert.match(markup, />10:00 to 11:30, about \$20\.00, Work</);
  assert.deepEqual(markup.match(/>(Yes|No)</g), [">Yes<", ">No<"]);
  const bare = deck(
    [question(2, "order_lunch_today", { window_start: 10 })],
    2,
  );
  assert.match(bare, />No</);
  assert.doesNotMatch(bare, /question-hint/);
  assert.equal(
    lunchNotice(lunch, new ApiError(409, "order_superseded")),
    "Plan kept",
  );
  assert.equal(
    lunchNotice(lunch, new ApiError(409, "already_answered")),
    "Question closed",
  );
  assert.equal(lunchNotice(lunch, new ApiError(500)), null);
  assert.equal(
    lunchNotice(
      question(3, "approve_week"),
      new ApiError(409, "order_superseded"),
    ),
    null,
  );
});

test("a lunch notice renders inside the open sheet, also after the card has left", () => {
  const lunch = question(1, "order_lunch_today", {});
  const sheet = (questions: ReturnType<typeof question>[]) =>
    withClient(
      createElement(QuestionDeck, {
        person: 1,
        questions,
        online: true,
        start: 1,
        notice: "Plan kept",
        onClose: () => {},
      }),
    );
  assert.match(sheet([lunch]), />Plan kept</);
  const gone = sheet([]);
  assert.match(gone, />All caught up</);
  assert.match(gone, />Plan kept</);
  assert.doesNotMatch(deck([lunch], 1), /Plan kept/);
});

const orderFixture = (kind: string, id: number) => ({
  ...JSON.parse(
    readFileSync(
      new URL(
        `../../../packages/engine/test/fixtures/order-questions/${kind}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  ),
  id,
  created_at: "2026-01-01T00:00:00.000Z",
});

test("a confirm_order question from its fixture shows the cart total with Yes and No", () => {
  const markup = deck([orderFixture("confirm_order", 1)], 1);
  assert.match(markup, />Confirm order</);
  assert.match(markup, /Total \$26\.00/);
  assert.deepEqual(markup.match(/>(Yes|No)</g), [">Yes<", ">No<"]);
});
