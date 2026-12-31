import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import {
  MutationObserver,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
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
import { foodMatchesQuery } from "../src/food-api.ts";
import { dayName } from "../src/goals-api.ts";
import {
  answerNotice,
  answerQuestion,
  answerSuperseded,
  approveAnswer,
  blankLabel,
  dollarsToCents,
  forgetApproval,
  labelAnswer,
  orderChoices,
  readQuestions,
} from "../src/questions-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const {
  QuestionList,
  QuestionDeck,
  deckPosition,
  extendRound,
  openingQuestion,
  startRound,
} = await import("../src/questions.tsx");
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

test("a day sign-off card lists the entries and says when the day changed", () => {
  const prompt = "Sign off 2026-01-01? 1 entry, 100 kcal.";
  const signOff = {
    ...question(1, "sign_off_day", { details: ["Example soup: 100 kcal"] }),
    prompt,
  };
  const markup = deck([signOff], 1);
  for (const text of [
    "Day sign-off",
    prompt,
    "Example soup: 100 kcal",
    "Not yet",
  ])
    assert.ok(markup.includes(`>${text}<`), text);
  assert.match(markup, />Sign off</);
  const superseded = new ApiError(409, "order_superseded");
  assert.equal(answerNotice(signOff, superseded), "Day changed");
  assert.equal(answerSuperseded(signOff, superseded), true);
  const closed = new ApiError(409, "already_answered");
  assert.equal(answerNotice(signOff, closed), "Question closed");
});

test("a requested question opens first even when another is ahead of it, and a missing one falls back", () => {
  const open = [question(4, "meal_nutrition"), question(9, "approve_week")];
  assert.equal(openingQuestion(open, 9), 9);
  assert.equal(openingQuestion(open, 5), 4);
  assert.equal(openingQuestion(open, undefined), 4);
});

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
  const found = await foodMatchesQuery(person, "Example bowl").queryFn({
    client: new QueryClient(),
    signal,
  });
  assert.deepEqual(
    found.map((food) => [food.name, food.kcal, food.protein_g]),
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

test("a lunch question shows its hint and Yes and No", () => {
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
  assert.equal(answerNotice(lunch, new ApiError(500, "internal")), null);
  const bare = deck(
    [question(2, "order_lunch_today", { window_start: 10 })],
    2,
  );
  assert.match(bare, />No</);
  assert.doesNotMatch(bare, /question-hint/);
});

for (const [code, text] of [
  ["order_superseded", "Plan kept"],
  ["already_answered", "Question closed"],
] as const)
  test(`a lunch answer refused with ${code} clears the notice, then reports ${text}`, async (context) => {
    context.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const client = new QueryClient();
    const mutations = context.mock.method(client, "defaultMutationOptions");
    const notices: (string | null)[] = [];
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(QuestionDeck, {
          person: 1,
          questions: [question(1, "order_lunch_today", {})],
          online: true,
          start: 1,
          onNotice: (notice) => notices.push(notice),
          onClose: () => {},
        }),
      ),
    );
    const [options] = mutations.mock.calls[0]?.arguments ?? [];
    await assert.rejects(
      new MutationObserver<unknown, Error, unknown>(
        client,
        options as never,
      ).mutate({ action: "yes" }),
      { status: 409, code },
    );
    assert.deepEqual(notices, [null, text]);
  });

test("a freeze notice shows its prompt and a Frozen control, and a notice for a closed answer", () => {
  const notice = question(1, "freeze_container", {});
  const markup = deck([notice], 1);
  assert.deepEqual(markup.match(/<button[^>]*>Frozen<\/button>/g)?.length, 1);
  assert.equal(
    answerNotice(notice, new ApiError(409, "order_superseded")),
    "No longer needed",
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

const withoutCart = (fixture: ReturnType<typeof orderFixture>) => ({
  ...fixture,
  answer_schema: { ...fixture.answer_schema, cart: null },
});
const buttons = (markup: string) =>
  markup.match(/>(Yes|No|Approve once|Skip|Placed|Not placed|Abandoned)</g);

test("a confirm_order question from its fixture shows the cart total, and Yes sends yes", () => {
  const confirm = orderFixture("confirm_order", 1);
  const markup = deck([confirm], 1);
  assert.match(markup, />Confirm order</);
  assert.match(markup, />1 x Example bowl, \$19\.50</);
  assert.match(markup, />Total \$26\.00, tip \$3\.00 \(3\.1 mi\)</);
  assert.match(markup, />Deliver to work</);
  assert.match(markup, />Not in the cart</);
  assert.match(markup, />Example oat milk \(2\), no match</);
  assert.deepEqual(buttons(markup), [">Yes<", ">No<"]);
  assert.deepEqual(orderChoices(confirm), [
    ["Yes", { action: "yes" }],
    ["No", { action: "no" }],
  ]);
});

test("a cart with no distance, or none recorded, says so and keeps its buttons", () => {
  const confirm = orderFixture("confirm_order", 1);
  const { distance_miles: _stored, ...older } = confirm.answer_schema.cart;
  for (const cart of [older, { ...older, distance_miles: null }]) {
    const markup = deck(
      [{ ...confirm, answer_schema: { ...confirm.answer_schema, cart } }],
      1,
    );
    assert.match(markup, />Total \$26\.00, tip \$3\.00 \(distance unknown\)</);
    assert.deepEqual(buttons(markup), [">Yes<", ">No<"]);
  }
});

test("the bad weather line shows only for a cart whose tip includes an extra", () => {
  const confirm = orderFixture("confirm_order", 1);
  const line = />Tip includes \$2\.00 for bad weather</;
  assert.match(deck([confirm], 1), line);
  const { weather_extra_cents: _stored, ...cart } = confirm.answer_schema.cart;
  const answer_schema = { ...confirm.answer_schema, cart };
  const without = deck([{ ...confirm, answer_schema }], 1);
  assert.doesNotMatch(without, /bad weather/);
});

test("an order_over_limit question shows the amount and reason, with Approve once and Skip", () => {
  const over = orderFixture("order_over_limit", 2);
  const markup = deck([over], 2);
  assert.match(markup, />Your own money \$11\.00</);
  assert.match(markup, />Over the lunch budget</);
  assert.deepEqual(buttons(markup), [">Approve once<", ">Skip<"]);
  assert.deepEqual(orderChoices(over), [
    ["Approve once", { action: "approve_once" }],
    ["Skip", { action: "skip" }],
  ]);
});

test("an order_uncertain question prefills only a reported total and sends no total for the others", () => {
  const uncertain = orderFixture("order_uncertain", 3);
  const markup = deck([uncertain], 3);
  assert.match(markup, />Placed total \$36\.50</);
  assert.match(markup, />Over by \$11\.50</);
  assert.match(markup, /value="36\.50"/);
  assert.deepEqual(buttons(markup), [
    ">Placed<",
    ">Not placed<",
    ">Abandoned<",
  ]);
  assert.deepEqual(orderChoices(uncertain), [
    ["Not placed", { action: "not_placed" }],
    ["Abandoned", { action: "abandoned" }],
  ]);
  const unreported = deck(
    [
      {
        ...uncertain,
        answer_schema: {
          ...uncertain.answer_schema,
          placed_total_cents: null,
          overage_cents: null,
        },
      },
    ],
    3,
  );
  assert.match(unreported, />Placed total unknown</);
  assert.match(unreported, /placeholder="36\.00" value=""/);
});

test("the card names the restaurant and states the meal's nutrition without inventing zeros", () => {
  const confirm = orderFixture("confirm_order", 1);
  const known = {
    ...{ kcal: 610, kcal_low: 550, kcal_high: 700, provenance: "estimated" },
    ...{ protein_g: 45, carbs_g: null, fat_g: 18 },
  };
  const card = (nutrition: object | null, ...quantities: string[]) => {
    const items = quantities.map((quantity) => ({
      ...confirm.answer_schema.cart.items[0],
      quantity,
    }));
    const restaurant = { name: "Example Grill", item: "Bowl", nutrition };
    const cart = { ...confirm.answer_schema.cart, items };
    const answer_schema = { ...confirm.answer_schema, cart, restaurant };
    return deck([{ ...confirm, answer_schema }], 1);
  };
  assert.match(
    card(known, "1"),
    />Example Grill<.*>1 x Example bowl.*>610 kcal \(550 to 700\), 45 g protein, 18 g fat\. Estimated<.*>Total /,
  );
  assert.match(card(null, "1"), />Nutrition unknown</);
  assert.match(
    card(known, "2"),
    />1,220 kcal \(1,100 to 1,400\).*36 g fat for 2\./,
  );
  assert.match(card(known, "2", "1"), />Bowl: 610 kcal.*18 g fat each\./);
});

test("spending controls are withheld when the cart cannot be shown", () => {
  const markup = deck([withoutCart(orderFixture("confirm_order", 1))], 1);
  assert.match(markup, />Reload to see the cart\.</);
  assert.deepEqual(buttons(markup), [">No<"]);
  assert.deepEqual(
    buttons(deck([withoutCart(orderFixture("order_over_limit", 2))], 2)),
    [">Skip<"],
  );
  assert.deepEqual(
    buttons(deck([withoutCart(orderFixture("order_uncertain", 3))], 3)),
    [">Placed<", ">Not placed<", ">Abandoned<"],
  );
});

test("a superseded order answer shows one notice, and a closed one says so", () => {
  const confirm = orderFixture("confirm_order", 1);
  assert.equal(
    answerNotice(confirm, new ApiError(409, "order_superseded")),
    "Order changed",
  );
  assert.equal(
    answerNotice(confirm, new ApiError(409, "already_answered")),
    "Question closed",
  );
  assert.equal(
    answerNotice(confirm, new ApiError(400, "invalid_answer")),
    null,
  );
});

test("a superseded answer on a kind that stays open keeps its card and error alert", () => {
  const superseded = new ApiError(409, "order_superseded");
  const late = question(4, "order_late_list", { target: { type: "new" } });
  assert.equal(answerNotice(late, superseded), null);
  assert.equal(answerSuperseded(late, superseded), false);
  assert.equal(
    answerSuperseded(orderFixture("confirm_order", 1), superseded),
    true,
  );
});

test("dollars parse to cents from the text alone", () => {
  assert.deepEqual(
    ["12", "12.5", "12.50", " 0 ", "0.07", "10000", "10000.00", "19.99"].map(
      dollarsToCents,
    ),
    [1200, 1250, 1250, 0, 7, 1_000_000, 1_000_000, 1999],
  );
  for (const bad of ["", " ", "-1", "1.234", "10000.01", "1,000", ".5", "$5"])
    assert.equal(dollarsToCents(bad), null, bad);
});
