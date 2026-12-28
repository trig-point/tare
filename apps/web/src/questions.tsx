import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type AnyRouter,
  Link,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { ChevronRight, XIcon } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError } from "./api.ts";
import { dayName } from "./goals-api.ts";
import { Skeleton } from "./profile.tsx";
import {
  advisory,
  answerNotice,
  answerQuestion,
  answerSuperseded,
  approveAnswer,
  blankLabel,
  dollarsText,
  dollarsToCents,
  forgetApproval,
  type LabelValues,
  labelAnswer,
  lateTargetIsNew,
  lunchHint,
  orderChoices,
  orderView,
  type Question,
  questionDetails,
  questionsKey,
  readQuestions,
  refreshAnswered,
  weekRange,
  windowHint,
} from "./questions-api.ts";
import { RecipeMethod } from "./recipe-method.tsx";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Input,
} from "./shared/ui/index.ts";
import { itemName } from "./slots.tsx";
import {
  type OpenWeekView,
  openWeeksQuery,
  recipeMethodSchema,
  weekViewQuery,
} from "./week-api.ts";
import "./questions.css";

const search = z.object({
  question: z.number().int().optional().catch(undefined),
});

/** The requested question when it is still open, otherwise the first one. */
export function openingQuestion(
  questions: { id: number }[],
  requested: number | undefined,
) {
  return (
    questions.find(({ id }) => id === requested)?.id ?? questions[0]?.id ?? 0
  );
}

/** Names the question in the current /questions entry, so Back reopens it and not the first. */
export function keepForBack(router: AnyRouter, question: number) {
  const { href } = router.buildLocation({
    to: "/questions",
    search: { question },
  });
  router.history.replace(href);
  // Unflushed, browser history folds this into the link's push.
  router.history.flush();
}

export function Questions({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const { question } = search.parse(
    useRouterState({ select: (state) => state.location.search }),
  );
  const questions = useQuery({
    queryKey: questionsKey(person),
    queryFn: ({ signal }) => readQuestions(signal),
    enabled: online,
  });
  return (
    <QuestionList
      requested={question}
      refreshing={questions.isFetching}
      person={person}
      questions={questions.data}
      failed={questions.isError}
      online={online}
    />
  );
}

const kindLabels: Record<string, string> = {
  meal_nutrition: "Meal label",
  entry_nutrition: "Entry label",
  sign_off_day: "Day sign-off",
  held_order_email: "Order email",
  order_late_list: "Late order",
  order_delivery_date: "Delivery date",
  order_review: "Order review",
  order_manual_entry: "Order entry",
  scale_implausible: "Scale reading",
  scale_unmapped: "Scale user",
  recipe_draft: "Recipe draft",
  approve_week: "Week plan",
  recipe_joined: "New recipe",
  order_lunch_today: "Lunch order",
  freeze_container: "Freeze",
  confirm_order: "Confirm order",
  order_over_limit: "Over limit",
  order_uncertain: "Order check",
  payer_card_missing: "Card",
};
const kindLabel = (question: Question) =>
  kindLabels[question.kind] ?? "Question";

export function QuestionList({
  person,
  questions,
  failed,
  online,
  requested,
  refreshing = false,
}: {
  person: number;
  questions: Question[] | undefined;
  failed: boolean;
  online: boolean;
  requested?: number;
  refreshing?: boolean;
}) {
  // The deck stays mounted while closed so the sheet keeps its content as it slides out.
  const [sheet, setSheet] = useState({ open: false, start: 0, round: 0 });
  // Kept here because a closed question leaves the deck before its notice can show.
  const [notice, setNotice] = useState<string | null>(null);
  const autoOpened = useRef(false);
  const openSheet = (start: number) => {
    // A person's own tap wins over the automatic open still waiting on a refetch.
    autoOpened.current = true;
    setNotice(null);
    setSheet((current) => ({ open: true, start, round: current.round + 1 }));
  };
  const closeSheet = () => setSheet((current) => ({ ...current, open: false }));
  const first = questions?.[0];
  useEffect(() => {
    // A cached list can predate the requested question, so wait for the refetch.
    const pending =
      refreshing &&
      requested !== undefined &&
      !questions?.some(({ id }) => id === requested);
    if (first && questions && !autoOpened.current && !pending) {
      autoOpened.current = true;
      setNotice(null);
      setSheet((current) => ({
        open: true,
        start: openingQuestion(questions, requested),
        round: current.round + 1,
      }));
    }
  }, [first, questions, requested, refreshing]);
  const count = questions?.length ?? 0;
  return (
    <section aria-label="Questions" className="questions-page">
      <div className="questions-head">
        <h1>Questions</h1>
        <p hidden={!questions && failed}>
          {questions
            ? count > 0
              ? `${count} waiting`
              : "No open questions"
            : online
              ? "Loading..."
              : "Unavailable offline"}
        </p>
      </div>
      {failed && <p role="alert">Couldn’t load questions</p>}
      {notice && !sheet.open && <Notice text={notice} />}
      {questions && questions.length > 0 && (
        <>
          <Button
            className="questions-open w-full active:scale-[0.98]"
            size="lg"
            onClick={() => openSheet(questions[0]?.id ?? 0)}
          >
            Answer questions
          </Button>
          <ul className="questions-waiting" data-slot="list">
            {questions.map((question) => (
              <li key={question.id}>
                <button
                  type="button"
                  data-slot="row"
                  onClick={() => openSheet(question.id)}
                >
                  <span className="questions-kind">{kindLabel(question)}</span>
                  <span className="questions-prompt">{question.prompt}</span>
                  <ChevronRight aria-hidden="true" size={18} />
                </button>
              </li>
            ))}
          </ul>
          <p className="questions-note">Skipped questions stay here.</p>
        </>
      )}
      <Dialog
        open={sheet.open && questions !== undefined}
        onOpenChange={(open) => {
          if (!open) closeSheet();
        }}
      >
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          // Focusing the first field would raise the phone keyboard over the question.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          className="question-sheet top-auto bottom-0 left-1/2 w-full max-w-[40rem] translate-y-0 -translate-x-1/2 gap-0 rounded-b-none rounded-t-xl border-x-0 border-b-0 bg-card p-0 sm:max-w-[40rem] sm:border-x"
        >
          <div className="question-sheet-head">
            <DialogTitle>Questions</DialogTitle>
            <DialogClose asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close"
                className="quiet-button"
              >
                <XIcon />
              </Button>
            </DialogClose>
          </div>
          {sheet.round > 0 && questions && (
            <QuestionDeck
              key={sheet.round}
              person={person}
              questions={questions}
              online={online}
              start={sheet.start}
              notice={notice}
              onNotice={setNotice}
              onClose={closeSheet}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The index of the first question at or after the cursor that is still open, or the order's length when none is. */
export function deckPosition(
  order: number[],
  open: ReadonlySet<number>,
  cursor: number,
) {
  for (let index = cursor; index < order.length; index++) {
    const id = order[index];
    if (id !== undefined && open.has(id)) return index;
  }
  return order.length;
}

/** The round so far plus any newly open questions; answered ones stay so positions never shift. */
export function extendRound(round: number[], open: number[]) {
  const arrived = open.filter((id) => !round.includes(id));
  return arrived.length > 0 ? [...round, ...arrived] : round;
}

/** Open question ids starting at the chosen one, so earlier ones come last instead of counting as skipped. */
export function startRound(open: number[], start: number) {
  const index = Math.max(0, open.indexOf(start));
  return [...open.slice(index), ...open.slice(0, index)];
}

/** Shown inside the sheet while it is open, since the page behind it is hidden from view and screen readers. */
function Notice({ text }: { text: string }) {
  return (
    <p className="questions-note" aria-live="polite">
      {text}
    </p>
  );
}

export function QuestionDeck({
  person,
  questions,
  online,
  start,
  notice,
  onNotice,
  onClose,
}: {
  person: number;
  questions: Question[];
  online: boolean;
  start: number;
  notice?: string | null;
  onNotice?: (notice: string | null) => void;
  onClose: () => void;
}) {
  const ids = questions.map(({ id }) => id);
  const [round, setRound] = useState(() => startRound(ids, start));
  const [cursor, setCursor] = useState(0);
  // A save that finishes after Review skipped belongs to the earlier pass and must not move this one.
  const pass = useRef(0);
  const order = extendRound(round, ids);
  if (order !== round) setRound(order);
  const position = deckPosition(order, new Set(ids), cursor);
  const question = questions.find(({ id }) => id === order[position]);
  const next = () => setCursor(position + 1);
  const answeredIn = (answeredPass: number, answeredAt: number) => () => {
    if (pass.current === answeredPass)
      setCursor((value) => Math.max(value, answeredAt + 1));
  };

  if (!question) {
    const left = questions.length;
    return (
      <div className="question-done">
        {notice && <Notice text={notice} />}
        <p>{left > 0 ? `${left} skipped` : "All caught up"}</p>
        <div className="question-done-actions">
          {left > 0 && (
            <Button
              variant="outline"
              className="active:scale-[0.98]"
              onClick={() => {
                pass.current += 1;
                setRound(ids);
                setCursor(0);
              }}
            >
              Review skipped
            </Button>
          )}
          <Button className="active:scale-[0.98]" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="question-deck">
      {notice && <Notice text={notice} />}
      <div className="question-progress">
        <span className="numeric" aria-live="polite">
          {position + 1} of {order.length}
        </span>
        <span className="question-progress-track" aria-hidden="true">
          <span
            style={{ width: `${((position + 1) / order.length) * 100}%` }}
          />
        </span>
      </div>
      <article className="question-card" key={question.id}>
        <p className="question-kind">{kindLabel(question)}</p>
        <h2>{question.prompt}</h2>
        <QuestionForm
          person={person}
          question={question}
          online={online}
          onAnswered={answeredIn(pass.current, position)}
          onNotice={onNotice}
        />
      </article>
      <div className="question-footer">
        <Button
          variant="ghost"
          className="quiet-button active:scale-[0.98]"
          onClick={next}
        >
          Skip for now
        </Button>
      </div>
    </div>
  );
}

function useAnswer(
  person: number,
  question: Question,
  onAnswered: () => void,
  onNotice?: (notice: string | null) => void,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (answer: unknown) => answerQuestion(question.id, answer),
    onMutate: () => onNotice?.(null),
    onSuccess: async ({ weight_logged }) => {
      // Drop it now so a failed refetch cannot leave it waiting.
      client.setQueryData<Question[]>(questionsKey(person), (list) =>
        list?.filter(({ id }) => id !== question.id),
      );
      forgetApproval(question.id);
      onAnswered();
      await refreshAnswered(
        client,
        person,
        weight_logged || question.kind === "entry_nutrition",
        question.kind === "sign_off_day",
      );
    },
    // Someone else may have answered, or the save landed and its reply was lost.
    onError: (error) => {
      const notice = answerNotice(question, error);
      if (notice) onNotice?.(notice);
      // The answer closed this question, so its buttons must not stay live while the refetch runs.
      if (answerSuperseded(question, error))
        client.setQueryData<Question[]>(questionsKey(person), (list) =>
          list?.filter(({ id }) => id !== question.id),
        );
      if (!(error instanceof ApiError && error.status === 400))
        void refreshAnswered(
          client,
          person,
          question.kind === "scale_implausible" ||
            question.kind === "entry_nutrition",
          question.kind === "sign_off_day",
        );
    },
  });
}
type Answer = ReturnType<typeof useAnswer>;

function QuestionForm({
  person,
  question,
  online,
  onAnswered,
  onNotice,
}: {
  person: number;
  question: Question;
  online: boolean;
  onAnswered: () => void;
  onNotice?: (notice: string | null) => void;
}) {
  const answer = useAnswer(person, question, onAnswered, onNotice);
  const router = useRouter();
  const disabled = !online || answer.isPending;
  return (
    <>
      {question.kind === "meal_nutrition" ||
      question.kind === "entry_nutrition" ? (
        <LabelForm question={question} answer={answer} disabled={disabled} />
      ) : question.kind === "held_order_email" ? (
        <Choices
          disabled={disabled}
          choices={[
            ["Process email", { release: true }],
            ["Discard", { release: false }],
          ]}
          answer={answer}
        />
      ) : question.kind === "order_late_list" ? (
        <Choices
          disabled={disabled}
          choices={[
            ...(lateTargetIsNew(question)
              ? [["Accept", { action: "accept" }] as [string, unknown]]
              : []),
            ["Ignore", { action: "ignore" }],
          ]}
          answer={answer}
        />
      ) : question.kind === "order_delivery_date" ? (
        <DateForm question={question} answer={answer} disabled={disabled} />
      ) : question.kind === "scale_implausible" ? (
        <Choices
          disabled={disabled}
          choices={[
            ["Keep", { keep: true }],
            ["Discard", { keep: false }],
          ]}
          answer={answer}
        />
      ) : question.kind === "scale_unmapped" ? (
        <Choices
          disabled={disabled}
          choices={[["Got it", { acknowledged: true }]]}
          answer={answer}
        />
      ) : question.kind === "recipe_draft" ||
        question.kind === "approve_week" ? (
        <ApprovalForm
          person={person}
          question={question}
          online={online}
          answer={answer}
          disabled={disabled}
        />
      ) : question.kind === "recipe_joined" ? (
        <>
          <RecipeDetails question={question} />
          <Choices
            disabled={disabled}
            choices={[
              ["Keep", { action: "keep" }],
              ["Drop", { action: "drop" }],
            ]}
            answer={answer}
          />
        </>
      ) : question.kind === "sign_off_day" ? (
        <>
          <RecipeDetails question={question} />
          <Choices
            disabled={disabled}
            choices={[
              ["Sign off", { action: "sign_off" }],
              ["Not yet", { action: "not_yet" }],
            ]}
            answer={answer}
          />
        </>
      ) : question.kind === "order_lunch_today" ? (
        <>
          {lunchHint(question) && (
            <p className="question-hint">{lunchHint(question)}</p>
          )}
          <Choices
            disabled={disabled}
            choices={[
              ["Yes", { action: "yes" }],
              ["No", { action: "no" }],
            ]}
            answer={answer}
          />
        </>
      ) : question.kind === "payer_card_missing" ? (
        // Dismissing leaves the orders stopped, so the way to Settings leads.
        <div className="question-choices">
          <Button asChild size="lg" className="w-full active:scale-[0.98]">
            <Link
              to="/settings"
              onClick={() => keepForBack(router, question.id)}
            >
              Open Settings
            </Link>
          </Button>
          <Button
            size="lg"
            variant="outline"
            className="w-full active:scale-[0.98]"
            disabled={disabled}
            onClick={() => answer.mutate({ action: "dismiss" })}
          >
            Dismiss
          </Button>
        </div>
      ) : question.kind === "freeze_container" ? (
        <Choices
          disabled={disabled}
          choices={[["Frozen", { action: "frozen" }]]}
          answer={answer}
        />
      ) : question.kind === "confirm_order" ||
        question.kind === "order_over_limit" ||
        question.kind === "order_uncertain" ? (
        <OrderForm
          person={person}
          question={question}
          online={online}
          answer={answer}
          disabled={disabled}
        />
      ) : advisory(question) ? (
        <Choices
          disabled={disabled}
          choices={[["Looks right", { confirm: true }]]}
          answer={answer}
        />
      ) : (
        <p className="question-hint">Answer this one with your agent.</p>
      )}
      {!online && <p className="question-hint">Answers need a connection.</p>}
      {answer.isError && !answerNotice(question, answer.error) && (
        <p role="alert">
          {answer.error instanceof ApiError &&
          answer.error.code === "scale_day_unknown"
            ? "Log this weight manually."
            : answer.error instanceof ApiError && answer.error.status === 400
              ? "Check the answer"
              : "Couldn’t save answer"}
        </p>
      )}
    </>
  );
}

/** The order's payer and a link to its day; the question itself names neither. */
function OrderDay({
  person,
  questionId,
  intentId,
  online,
}: {
  person: number;
  questionId: number;
  intentId: number;
  online: boolean;
}) {
  const router = useRouter();
  const weeks = useQuery({ ...openWeeksQuery(person), enabled: online });
  const views = useQueries({
    queries: (weeks.data ?? []).map(({ start_day }) => ({
      ...weekViewQuery(person, start_day),
      enabled: online,
    })),
  });
  for (const { data } of views) {
    if (data?.status !== "open_week") continue;
    const intent = data.order_intents.find(({ id }) => id === intentId);
    if (!intent) continue;
    return (
      <>
        <p className="question-hint">Paid by {intent.payer}</p>
        <Link
          to="/week"
          search={{ start: data.week.start_day }}
          hash={intent.day}
          onClick={() => keepForBack(router, questionId)}
          className="inline-flex min-h-11 items-center text-accent underline underline-offset-2"
        >
          {`See ${dayName(intent.day)}`}
        </Link>
      </>
    );
  }
  return null;
}

function OrderForm({
  person,
  question,
  online,
  answer,
  disabled,
}: {
  person: number;
  online: boolean;
  question: Question;
  answer: Answer;
  disabled: boolean;
}) {
  const view = orderView(question);
  // Only a total the driver reported is prefilled; the cart total shows as the placeholder estimate.
  const [total, setTotal] = useState(
    view?.placedCents == null ? "" : dollarsText(view.placedCents),
  );
  const id = `question-${question.id}-total`;
  const placed = dollarsToCents(total);
  return (
    <>
      {view ? (
        <>
          {view.restaurant !== null && (
            <p className="question-details">{view.restaurant}</p>
          )}
          <ul className="question-details">
            {view.lines.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are plain text and can repeat
              <li key={index}>{line}</li>
            ))}
          </ul>
          {view.unmatched.length > 0 && (
            <>
              <p className="question-hint">Not in the cart</p>
              <ul className="question-details">
                {view.unmatched.map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: lines are plain text and can repeat
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </>
          )}
          {view.nutrition !== null && (
            <p className="question-details">{view.nutrition}</p>
          )}
          {view.facts.map((fact) => (
            <p key={fact} className="question-hint">
              {fact}
            </p>
          ))}
          <OrderDay
            person={person}
            questionId={question.id}
            intentId={view.intentId}
            online={online}
          />
        </>
      ) : (
        <p className="question-hint">Reload to see the cart.</p>
      )}
      {question.kind === "order_uncertain" && (
        <form
          className="question-form"
          data-slot="form"
          onSubmit={(event) => {
            event.preventDefault();
            if (placed !== null)
              answer.mutate({ action: "placed", total_cents: placed });
          }}
        >
          <fieldset disabled={disabled} className="question-fields">
            <div className="span">
              <label htmlFor={id}>
                Placed total <span>($)</span>
              </label>
              <Input
                id={id}
                inputMode="decimal"
                className="numeric"
                value={total}
                placeholder={view ? dollarsText(view.totalCents) : ""}
                onChange={(event) => setTotal(event.target.value)}
              />
            </div>
            <Button
              type="submit"
              size="lg"
              className="span w-full active:scale-[0.98]"
              disabled={placed === null}
            >
              Placed
            </Button>
          </fieldset>
        </form>
      )}
      <Choices
        disabled={disabled}
        choices={orderChoices(question)}
        answer={answer}
      />
    </>
  );
}

function RecipeDetails({ question }: { question: Question }) {
  const method = recipeMethodSchema.safeParse(question.answer_schema.method);
  return (
    <>
      <ul className="question-details">
        {questionDetails(question).map((line, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines are plain text and can repeat
          <li key={index}>{line}</li>
        ))}
      </ul>
      {method.success && <RecipeMethod {...method.data} />}
    </>
  );
}

const weekExtras = z.object({
  week_start: z.iso.date(),
  revision: z.number(),
});

function WeekContents({
  person,
  question,
  online,
}: {
  person: number;
  question: Question;
  online: boolean;
}) {
  const extras = weekExtras.safeParse(question.answer_schema).data;
  const router = useRouter();
  const view = useQuery({
    ...weekViewQuery(person, extras?.week_start),
    enabled: online && extras !== undefined,
    refetchOnMount: "always",
  });
  if (!extras) return null;
  // A cached read of another revision would show a plan this approval does not cover.
  const open =
    view.data?.status === "open_week" &&
    view.data.week.revision === extras.revision
      ? view.data
      : undefined;
  return (
    <div className="mb-4">
      {open ? (
        <PlannedWeek view={open} />
      ) : view.isFetching || (online && !view.data && !view.isError) ? (
        <Skeleton label="Loading the week" className="h-24" />
      ) : (
        online && <p className="question-hint">Couldn’t load the week</p>
      )}
      <Link
        to="/week"
        search={{ start: extras.week_start }}
        onClick={() => keepForBack(router, question.id)}
        className="inline-flex min-h-11 items-center text-accent underline underline-offset-2"
      >
        See the week
      </Link>
    </div>
  );
}

function PlannedWeek({ view }: { view: OpenWeekView }) {
  const orders = view.order_intents.filter(
    ({ state }) => state !== "cancelled" && state !== "failed",
  );
  // Past days come without a plan, so they are neither listed nor counted as empty.
  const days = view.day_plans.flatMap(({ day, plan }) =>
    plan
      ? [
          {
            day,
            names: plan.planned_items
              .filter(({ state }) => state !== "skipped")
              .sort((first, second) => first.position - second.position)
              .map(itemName),
          },
        ]
      : [],
  );
  const empty = days.filter(({ names }) => names.length === 0).length;
  return (
    <>
      {orders.length === 0 ? (
        <p className="question-hint">No orders</p>
      ) : (
        <ul className="question-details">
          {orders.map((order) => (
            <li key={order.id}>
              {`${dayName(order.day)}: ${order.purpose}, ${windowHint(order.window.start, order.window.end, order.estimate_cents, order.payer)}`}
            </li>
          ))}
        </ul>
      )}
      <ul className="question-details">
        {days
          .filter(({ names }) => names.length > 0)
          .map(({ day, names }) => (
            <li key={day}>{`${dayName(day)}: ${names.join(", ")}`}</li>
          ))}
        {empty > 0 && (
          <li>{`${empty} ${empty === 1 ? "day" : "days"} with no meals planned`}</li>
        )}
      </ul>
    </>
  );
}

function ApprovalForm({
  person,
  question,
  online,
  answer,
  disabled,
}: {
  person: number;
  online: boolean;
  question: Question;
  answer: Answer;
  disabled: boolean;
}) {
  const [note, setNote] = useState("");
  const id = `question-${question.id}-note`;
  const range = weekRange(question);
  return (
    <>
      {question.kind === "approve_week" ? (
        <>
          {range && <p className="question-hint">{range}</p>}
          <WeekContents person={person} question={question} online={online} />
        </>
      ) : (
        <RecipeDetails question={question} />
      )}
      <Choices
        disabled={disabled}
        choices={[["Approve", () => approveAnswer(question)]]}
        answer={answer}
      />
      <form
        className="question-form"
        data-slot="form"
        onSubmit={(event) => {
          event.preventDefault();
          answer.mutate({ action: "change", note: note.trim() });
        }}
      >
        <fieldset disabled={disabled} className="question-fields">
          <div className="span">
            <label htmlFor={id}>Change note</label>
            <Input
              id={id}
              required
              maxLength={500}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="lg"
            variant="outline"
            className="span w-full active:scale-[0.98]"
            disabled={note.trim() === ""}
          >
            Change
          </Button>
        </fieldset>
      </form>
    </>
  );
}

function Choices({
  choices,
  answer,
  disabled,
}: {
  choices: [string, unknown | (() => unknown)][];
  answer: Answer;
  disabled: boolean;
}) {
  return (
    <div className="question-choices">
      {choices.map(([label, value], index) => (
        <Button
          key={label}
          size="lg"
          variant={index === 0 ? "default" : "outline"}
          className="w-full active:scale-[0.98]"
          disabled={disabled}
          onClick={() =>
            answer.mutate(typeof value === "function" ? value() : value)
          }
        >
          {label}
        </Button>
      ))}
    </div>
  );
}

const labelFields: [keyof LabelValues, string, string][] = [
  ["kcal", "Calories", "kcal"],
  ["protein_g", "Protein", "g"],
  ["carbs_g", "Carbs", "g"],
  ["fat_g", "Fat", "g"],
  ["fiber_g", "Fiber", "g, optional"],
];

function LabelForm({
  question,
  answer,
  disabled,
}: {
  question: Question;
  answer: Answer;
  disabled: boolean;
}) {
  const [values, setValues] = useState(blankLabel);
  const id = (name: string) => `question-${question.id}-${name}`;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    answer.mutate(labelAnswer(values));
  }
  return (
    <form onSubmit={submit} className="question-form" data-slot="form">
      <fieldset disabled={disabled} className="question-fields">
        {labelFields.map(([name, label, unit]) => (
          <div key={name} className={name === "kcal" ? "span" : undefined}>
            <label htmlFor={id(name)}>
              {label} <span>({unit})</span>
            </label>
            <Input
              id={id(name)}
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              className="numeric"
              required={name !== "fiber_g"}
              value={values[name]}
              onChange={(event) =>
                setValues({ ...values, [name]: event.target.value })
              }
            />
          </div>
        ))}
        <div className="span">
          <label htmlFor={id("source")}>Source</label>
          <Input
            id={id("source")}
            required
            maxLength={200}
            placeholder="Package label"
            value={values.source}
            onChange={(event) =>
              setValues({ ...values, source: event.target.value })
            }
          />
        </div>
        <Button
          type="submit"
          size="lg"
          className="span w-full active:scale-[0.98]"
        >
          Save and next
        </Button>
      </fieldset>
    </form>
  );
}

function DateForm({
  question,
  answer,
  disabled,
}: {
  question: Question;
  answer: Answer;
  disabled: boolean;
}) {
  const [date, setDate] = useState("");
  const id = `question-${question.id}-date`;
  return (
    <form
      className="question-form"
      data-slot="form"
      onSubmit={(event) => {
        event.preventDefault();
        answer.mutate({ delivery_date: date });
      }}
    >
      <fieldset disabled={disabled} className="question-fields">
        <div className="span">
          <label htmlFor={id}>Delivery date</label>
          <Input
            id={id}
            type="date"
            required
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </div>
        <Button
          type="submit"
          size="lg"
          className="span w-full active:scale-[0.98]"
        >
          Save and next
        </Button>
      </fieldset>
    </form>
  );
}
