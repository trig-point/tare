import { useMutation } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { clientId } from "./outbox-store.ts";
import {
  type Decision,
  failureText,
  type Pantry,
  reconcile,
  type StockRequest,
  type StockRequests,
} from "./pantry-api.ts";
import { Button, cn } from "./shared/ui/index.ts";

export const time = (value: string) =>
  new Date(value).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });

export const press =
  "transition-transform duration-(--motion-press) ease-move active:scale-[0.97]";
export const hint = "text-sm text-ink-2";
export const row =
  "flex items-start justify-between gap-3 border-b border-border py-3 last:border-b-0";
export const notice = "m-0 rounded-(--radius) bg-bg-sunk px-3 py-2.5 text-sm";
export const quiet = cn(
  press,
  "text-destructive hover:bg-bg-sunk hover:text-destructive",
);

export type Product = Pantry["products"][number];
export const unitText = (amount: number, unit: Product["stock_unit"]) =>
  (amount > 0 && amount <= 1) || !unit.name_plural
    ? unit.name
    : unit.name_plural;
export const words = (value: string) => {
  const text = value.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export function Badge({
  tone = "plain",
  children,
}: {
  tone?: "plain" | "caution" | "ok";
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-(--radius) bg-bg-sunk px-1.5 py-0.5 text-xs font-medium",
        tone === "caution" && "text-caution",
        tone === "ok" && "text-ok",
        tone === "plain" && "text-ink-2",
      )}
    >
      {children}
    </span>
  );
}

// A frozen request keeps its own unit; the product's unit may have changed since.
function unitName(
  products: Map<number, Product>,
  frozen: StockRequest["frozen"],
) {
  const unit = products.get(frozen.product_id)?.stock_unit;
  return unit?.id === frozen.stock_unit_id
    ? unitText(frozen.quantity, unit)
    : `unit ${frozen.stock_unit_id}`;
}

const stateTone = (state: StockRequest["state"]) =>
  state === "delivered"
    ? "ok"
    : state === "cancelled" || state === "abandoned"
      ? "plain"
      : "caution";

export function Requests({
  requests,
  failed,
  online,
  products,
  reload,
}: {
  requests: StockRequests | undefined;
  failed: boolean;
  online: boolean;
  products: Map<number, Product>;
  reload: () => Promise<unknown>;
}) {
  if (failed)
    return (
      <p role="alert" className={cn(notice, "text-destructive")}>
        Couldn’t load stock requests
      </p>
    );
  if (!requests)
    return (
      <p className={cn(hint, "m-0")}>
        {online ? "Loading..." : "Unavailable offline"}
      </p>
    );
  if (requests.state === "disabled") return null;
  const name = (request: StockRequest) =>
    request.intake?.name ??
    (request.prep_batch &&
      `${request.prep_batch.recipe_name}: ${request.prep_batch.food_name}`) ??
    `Food ${request.reference.id}`;
  const amount = (request: StockRequest) =>
    `${request.frozen.quantity} ${unitName(products, request.frozen)}`;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <h2 className="m-0 text-(length:--step-2) font-semibold">
        Stock requests
      </h2>
      {requests.unresolved.length === 0 && (
        <p className={cn(hint, "m-0")}>No open requests</p>
      )}
      <ul aria-label="Open requests" className="m-0 grid list-none gap-3 p-0">
        {requests.unresolved.map((request) => (
          <li
            key={request.request_id}
            className="min-w-0 rounded-(--radius) border border-border bg-surface p-4"
          >
            <div className="flex items-start justify-between gap-3">
              <strong className="min-w-0 font-medium [overflow-wrap:anywhere]">
                {name(request)}
              </strong>
              <Badge tone={stateTone(request.state)}>
                {words(request.state)}
              </Badge>
            </div>
            <p className="numeric m-0 mt-2 [overflow-wrap:anywhere]">
              {amount(request)}
            </p>
            {request.edit_notice && (
              <p className={cn(hint, "m-0 mt-1")}>
                Edited to {request.edit_notice.servings} servings
              </p>
            )}
            <p className={cn(hint, "m-0 mt-1 text-xs")}>
              <time dateTime={request.created_at}>
                {time(request.created_at)}
              </time>
            </p>
            <Decisions request={request} online={online} reload={reload} />
          </li>
        ))}
      </ul>
      {requests.history.length > 0 && (
        <details className="group border-t border-border">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between text-sm font-medium [&::-webkit-details-marker]:hidden">
            Recent requests
            <ChevronDown
              aria-hidden
              className="size-4 text-ink-3 transition-transform duration-(--motion-tab) group-open:rotate-180"
            />
          </summary>
          <ul aria-label="Recent requests" className="m-0 list-none p-0">
            {requests.history.map((request) => (
              <li key={request.request_id} className={row}>
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <strong className="block font-medium">{name(request)}</strong>
                  <p className={cn(hint, "m-0 mt-1")}>
                    <span className="numeric">{amount(request)}</span> /{" "}
                    <span
                      className={cn(request.state === "delivered" && "text-ok")}
                    >
                      {words(request.state)}
                    </span>
                  </p>
                  {request.edit_notice && (
                    <p className={cn(hint, "m-0 mt-1")}>
                      Edited to {request.edit_notice.servings} servings
                    </p>
                  )}
                  <p className={cn(hint, "m-0 mt-1 text-xs")}>
                    {time(request.created_at)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function Decisions({
  request,
  online,
  reload,
}: {
  request: StockRequest;
  online: boolean;
  reload: () => Promise<unknown>;
}) {
  // One id per chosen decision, so resending after a lost response replays it.
  const [ids] = useState(() => new Map<string, string>());
  const decide = useMutation({
    mutationFn: (decision: Decision) => {
      const key = `${request.current_number}:${decision}`;
      const id = ids.get(key) ?? clientId(crypto);
      ids.set(key, id);
      return reconcile({
        request_id: request.request_id,
        attempt_number: request.current_number,
        mutation_id: id,
        decision,
      });
    },
    onSettled: reload,
  });
  const choices: [Decision, string][] =
    request.state === "pending"
      ? [["abandoned", "Abandon"]]
      : request.state === "uncertain" || request.state === "rejected"
        ? [
            ["delivered", "Delivered"],
            ...(request.retry.eligible
              ? [["not_delivered_retry", "Retry"] as [Decision, string]]
              : []),
            ["abandoned", "Abandon"],
          ]
        : [];
  return (
    <>
      {choices.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {choices.map(([decision, text]) => (
            <Button
              key={decision}
              type="button"
              variant={decision === "abandoned" ? "ghost" : "secondary"}
              className={decision === "abandoned" ? quiet : press}
              disabled={!online || decide.isPending}
              onClick={() => decide.mutate(decision)}
            >
              {text}
            </Button>
          ))}
        </div>
      )}
      {!request.retry.eligible && request.retry.not_before && (
        <p className={cn(hint, "m-0 mt-2")}>
          Retry after {time(request.retry.not_before)}
        </p>
      )}
      {decide.isError && (
        <p role="alert" className="m-0 mt-2 text-sm text-destructive">
          {failureText(decide.error)}
        </p>
      )}
    </>
  );
}
