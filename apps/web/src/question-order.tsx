import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ComponentType, useState } from "react";
import { dayName } from "./goals-api.ts";
import type { Answer } from "./questions.tsx";
import {
  dollarsText,
  dollarsToCents,
  orderChoices,
  orderView,
  type Question,
} from "./questions-api.ts";
import { Button, Input } from "./shared/ui/index.ts";
import { openWeeksQuery, weekViewQuery } from "./week-api.ts";

/** The order's payer and a link to its day; the question itself names neither. */
function OrderDay({
  person,
  keepForBack,
  intentId,
  online,
}: {
  person: number;
  keepForBack: () => void;
  intentId: number;
  online: boolean;
}) {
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
          onClick={keepForBack}
          className="inline-flex min-h-11 items-center text-accent underline underline-offset-2"
        >
          {`See ${dayName(intent.day)}`}
        </Link>
      </>
    );
  }
  return null;
}

export function OrderForm({
  person,
  question,
  online,
  answer,
  disabled,
  keepForBack,
  Choices,
}: {
  person: number;
  online: boolean;
  question: Question;
  answer: Answer;
  disabled: boolean;
  keepForBack: () => void;
  Choices: ComponentType<{
    choices: [string, unknown | (() => unknown)][];
    answer: Answer;
    disabled: boolean;
  }>;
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
            keepForBack={keepForBack}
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
