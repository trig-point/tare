import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { ApiError } from "./api.ts";
import {
  type Clock,
  type DayMove,
  dayMove,
  type MoveResult,
  moveDay,
  moveFailureText,
  type Payer,
} from "./day-delivery-api.ts";
import { dayName } from "./goals-api.ts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "./shared/ui/index.ts";
import type { OpenWeekView } from "./week-api.ts";

const label = { home: "I’m home", work: "I’m at the office" };
const purposeText: Record<string, string> = {
  lunch: "Lunch",
  groceries: "Groceries",
};

export function DayDelivery({
  person,
  online,
  view,
  entry,
  payers,
  account,
}: {
  person: number;
  online: boolean;
  view: OpenWeekView;
  entry: OpenWeekView["week"]["days"][number];
  payers: Payer[] | undefined;
  account: Omit<Clock, "now"> | undefined;
}) {
  const client = useQueryClient();
  // Frozen at opening, so a reread cannot change what Confirm sends.
  const [asked, setAsked] = useState<{
    move: DayMove;
    revision: number;
  } | null>(null);
  const [chosen, setChosen] = useState("");
  const change = useMutation({
    mutationFn: (input: Parameters<typeof moveDay>[2]) =>
      moveDay(client, person, input),
  });
  const move =
    payers && account
      ? dayMove(view, entry, payers, { ...account, now: new Date() })
      : null;
  const shown = asked?.move ?? move;
  return (
    <>
      <MoveSummary result={change.data} />
      {change.isError && (
        <p role="alert" className="m-0 mt-2 text-caution">
          {change.error instanceof ApiError &&
          change.error.code === "ask_agent_to_add_payer" ? (
            <Link to="/settings" className="underline">
              {moveFailureText(change.error)}
            </Link>
          ) : (
            moveFailureText(change.error)
          )}
        </p>
      )}
      {shown && (
        <Dialog
          open={asked !== null}
          onOpenChange={(open) => {
            if (!open) return setAsked(null);
            change.reset();
            setChosen("");
            setAsked({ move: shown, revision: view.week.revision });
          }}
        >
          <DialogTrigger asChild>
            {/* Not `disabled`: focus returns here while the change is still sending. */}
            <Button
              variant="outline"
              className="mt-3 aria-disabled:opacity-50"
              aria-label={`${label[shown.delivery]}, ${dayName(entry.day)}`}
              aria-disabled={!online || change.isPending}
              onClick={(event) => {
                if (!online || change.isPending) event.preventDefault();
              }}
            >
              {label[shown.delivery]}
            </Button>
          </DialogTrigger>
          {asked && (
            <DialogContent showCloseButton={false} aria-describedby={undefined}>
              <DialogTitle>{`${label[asked.move.delivery]}, ${dayName(entry.day)}`}</DialogTitle>
              <MovePlan
                move={asked.move}
                chosen={chosen}
                onChoose={setChosen}
              />
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsked(null)}>
                  Cancel
                </Button>
                <Button
                  disabled={
                    !online || (asked.move.choices.length > 0 && !chosen)
                  }
                  onClick={() => {
                    setAsked(null);
                    change.mutate({
                      day: entry.day,
                      revision: asked.revision,
                      delivery: asked.move.delivery,
                      ...(chosen ? { payer: chosen } : {}),
                    });
                  }}
                >
                  Confirm
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Dialog>
      )}
    </>
  );
}

/** What the confirm step shows: each order, its new payer and the choice between fitting ones. */
export function MovePlan({
  move,
  chosen,
  onChoose,
}: {
  move: DayMove;
  chosen: string;
  onChoose: (name: string) => void;
}) {
  return (
    <>
      <ul className="m-0 list-none p-0 [overflow-wrap:anywhere]">
        {move.orders.map((order, position) => {
          const payer =
            order.fitting.length > 1
              ? chosen || "pick a payer"
              : (order.fitting[0] ?? "no payer fits");
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: two orders can read the same
            <li key={position}>
              {`${purposeText[order.purpose]}${order.ordered ? " order" : ", not ordered yet"}, ${order.window.start} to ${order.window.end}: ${payer}`}
            </li>
          );
        })}
      </ul>
      {move.choices.length > 0 && (
        <label className="flex items-center justify-between gap-3">
          Payer
          <select
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
            value={chosen}
            onChange={(event) => onChoose(event.target.value)}
          >
            <option value="">Pick one</option>
            {move.choices.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}

export function MoveSummary({ result }: { result: MoveResult | undefined }) {
  const placed = result?.stayed.filter(({ state }) => state === "placed") ?? [];
  const list = (orders: { purpose: string; payer: string }[]) =>
    orders
      .map(({ purpose, payer }) => `${purposeText[purpose]} (${payer})`)
      .join(", ");
  // Stays mounted while empty, so a screen reader announces what fills it.
  return (
    <output className={result && "mt-3 block [overflow-wrap:anywhere]"}>
      {result && (
        <>
          {result.moved.length > 0 && (
            <p className="m-0">Moved: {list(result.moved)}</p>
          )}
          {placed.length > 0 && (
            <p className="m-0">Already placed: {list(placed)}</p>
          )}
          {result.nothing_ordered && (
            <p className="m-0">Only the plan changed</p>
          )}
          {result.lunch_payer &&
            !result.moved.some(({ purpose }) => purpose === "lunch") && (
              <p className="m-0">
                Lunch, not ordered yet: {result.lunch_payer}
              </p>
            )}
        </>
      )}
    </output>
  );
}
