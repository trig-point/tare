import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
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
}: {
  person: number;
  online: boolean;
  view: OpenWeekView;
  entry: OpenWeekView["week"]["days"][number];
  payers: Payer[];
}) {
  const client = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [chosen, setChosen] = useState("");
  const change = useMutation({
    mutationFn: (input: Parameters<typeof moveDay>[2]) =>
      moveDay(client, person, input),
  });
  const move = dayMove(view, entry, payers);
  return (
    <>
      {change.data && <MoveSummary result={change.data} />}
      {change.isError && (
        <p role="alert" className="m-0 mt-2 text-caution">
          {moveFailureText(change.error)}
        </p>
      )}
      {move && (
        <Button
          variant="outline"
          className="mt-3"
          disabled={!online || change.isPending}
          onClick={() => {
            change.reset();
            setChosen("");
            setAsking(true);
          }}
        >
          {label[move.delivery]}
        </Button>
      )}
      <Dialog open={asking && move !== null} onOpenChange={setAsking}>
        {move && (
          <DialogContent showCloseButton={false} aria-describedby={undefined}>
            <DialogTitle>{`${label[move.delivery]}, ${dayName(entry.day)}`}</DialogTitle>
            <MovePlan move={move} chosen={chosen} onChoose={setChosen} />
            <DialogFooter>
              <Button variant="outline" onClick={() => setAsking(false)}>
                Cancel
              </Button>
              <Button
                disabled={!online || (move.choices.length > 0 && !chosen)}
                onClick={() => {
                  setAsking(false);
                  change.mutate({
                    day: entry.day,
                    revision: view.week.revision,
                    delivery: move.delivery,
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

export function MoveSummary({ result }: { result: MoveResult }) {
  const placed = result.stayed.filter(({ state }) => state === "placed");
  const list = (orders: { purpose: string; payer: string }[]) =>
    orders
      .map(({ purpose, payer }) => `${purposeText[purpose]} (${payer})`)
      .join(", ");
  return (
    <output className="mt-3 block [overflow-wrap:anywhere]">
      {result.moved.length > 0 && (
        <p className="m-0">Moved: {list(result.moved)}</p>
      )}
      {placed.length > 0 && (
        <p className="m-0">Already placed: {list(placed)}</p>
      )}
      {result.nothing_ordered && <p className="m-0">Only the plan changed</p>}
      {result.nothing_ordered && result.lunch_payer && (
        <p className="m-0">Lunch is now paid by {result.lunch_payer}</p>
      )}
    </output>
  );
}
