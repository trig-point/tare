import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { ApiError } from "./api.ts";
import { BarcodeScanner } from "./barcode-scan.tsx";
import { mutationMessage } from "./grocery-batch.tsx";
import { clientId } from "./outbox-store.ts";
import {
  abandonReservedGrocery,
  adoptReservedGrocery,
  confirmGroceryOrder,
  type GroceryOrderKey,
  type GroceryOrderLine,
  type GroceryOrderPlan,
  type GroceryOrderPreview,
  type GrocerySelection,
  ignoreGroceryOrderLine,
  type PantryProducts,
  pantryKey,
  previewGroceryOrder,
  productsKey,
  readGroceryOrder,
  readGroceryOrders,
  readReservedGrocery,
  readReservedOrder,
  reconcileGroceryOrderLine,
  scanGroceryOrderLine,
} from "./pantry-api.ts";
import { Button } from "./shared/ui/index.ts";

type Products = PantryProducts["products"];

const issuerName = { instacart: "Instacart", doordash: "DoorDash" };
const orderId = (order: GroceryOrderKey) =>
  `${order.issuer}:${order.source_order_id}`;

export function GroceryOrders({
  person,
  online,
  products,
}: {
  person: number;
  online: boolean;
  products: Products;
}) {
  const [selected, setSelected] = useState("");
  const id = useId();
  const orders = useQuery({
    queryKey: ["grocery_orders", person],
    queryFn: ({ signal }) => readGroceryOrders(signal),
    enabled: online,
    retry: false,
  });
  if (!online) return <p>Unavailable offline</p>;
  if (orders.isError)
    return <Button onClick={() => void orders.refetch()}>Retry orders</Button>;
  if (!orders.data) return <output>Loading orders…</output>;
  const order =
    orders.data.find((entry) => orderId(entry) === selected) ?? orders.data[0];
  if (!order) return <p>No recorded orders</p>;
  return (
    <div className="grid gap-4 pt-4">
      <div className="grid gap-1">
        <label htmlFor={id}>Delivered order</label>
        <select
          id={id}
          value={orderId(order)}
          onChange={(event) => setSelected(event.target.value)}
          className="rounded-(--radius) border border-border bg-bg p-2"
        >
          {orders.data.map((entry) => (
            <option key={orderId(entry)} value={orderId(entry)}>
              {issuerName[entry.issuer]} ·{" "}
              {(entry.delivered_at ?? entry.placed_at)?.slice(0, 10) ??
                "Date unknown"}{" "}
              · {entry.source_order_id}
            </option>
          ))}
        </select>
      </div>
      <OrderReview
        key={orderId(order)}
        person={person}
        order={{ issuer: order.issuer, source_order_id: order.source_order_id }}
        products={products}
      />
    </div>
  );
}

const staleCodes = new Set([
  "grocery_snapshot_stale",
  "grocery_order_changed",
  "grocery_connection_changed",
]);
const stale = (error: unknown) =>
  error instanceof ApiError && !!error.code && staleCodes.has(error.code);
const retryStale = (failures: number, error: unknown) =>
  failures === 0 && stale(error);

const recoveryPollMs = 5_000;
const pollRecovery = (line: GroceryOrderLine) =>
  line.state === "frozen" ||
  line.state === "needs_attention" ||
  line.state === "binding_pending";

export function recoveryMessage(error: unknown) {
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "Update timed out";
  const message = mutationMessage(error);
  return message === "Couldn’t update grocery batch" ||
    message === "Batch changed"
    ? "Couldn’t recover stock"
    : message;
}

function OrderReview({
  person,
  order,
  products,
}: {
  person: number;
  order: GroceryOrderKey;
  products: Products;
}) {
  const [excluded, setExcluded] = useState<string[]>([]);
  const [previewVersion, setPreviewVersion] = useState(0);
  const [scan, setScan] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const reviewId = useId();
  const client = useQueryClient();
  const previousPreview = useRef<Promise<unknown>>(Promise.resolve());
  const details = useQuery({
    queryKey: ["grocery_order", person, order],
    queryFn: ({ signal }) => readGroceryOrder(order, signal),
    retry: retryStale,
    refetchInterval: (query) =>
      query.state.data?.lines.some(pollRecovery) ? recoveryPollMs : false,
  });
  const recoveryInterval = details.data?.lines.some(pollRecovery)
    ? recoveryPollMs
    : false;
  const reservedKey = ["grocery_order_reserved", person, order];
  const reserved = useQuery({
    queryKey: [
      ...reservedKey,
      details.data?.lines.map((line) => [
        line.source_line_id,
        line.state,
        line.revision,
      ]),
    ],
    queryFn: ({ signal }) => readReservedOrder(order, signal),
    enabled: !!details.data?.lines.some(recoveryLine),
    placeholderData: (previous, previousQuery) =>
      previousQuery &&
      hashKey(previousQuery.queryKey.slice(0, reservedKey.length)) ===
        hashKey(reservedKey)
        ? previous
        : undefined,
    refetchInterval: recoveryInterval,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async ({
      run,
      confirm,
      recovery,
    }: {
      run: () => Promise<unknown>;
      confirm?: boolean;
      recovery?: boolean;
    }) => {
      setMessage(null);
      try {
        await run();
        if (confirm) setMessage("Order confirmed");
      } catch (error) {
        if (recovery) {
          setMessage(
            error instanceof ApiError && error.code === "grocery_order_changed"
              ? "Order changed"
              : recoveryMessage(error),
          );
        } else if (stale(error)) setMessage("Preview changed");
        else if (
          error instanceof ApiError &&
          error.code === "grocery_freeze_disabled"
        )
          setMessage("Linked confirm is unavailable");
        else
          setMessage(
            confirm ? "Confirm response unavailable" : "Couldn’t update line",
          );
      } finally {
        setScan(null);
        if (recovery) {
          void details.refetch();
          void client.invalidateQueries({ queryKey: reservedKey });
        } else {
          await details.refetch();
          await client.invalidateQueries({ queryKey: reservedKey });
        }
        setPreviewVersion((version) => version + 1);
      }
    },
    onSettled: (_data, _error, { confirm, recovery }) => {
      if (confirm || recovery) {
        void client.invalidateQueries({ queryKey: pantryKey(person) });
        void client.invalidateQueries({ queryKey: productsKey(person) });
      }
    },
    retry: false,
  });
  const lines = details.data?.lines ?? [];
  const recovering = recoveryPlans(lines, reserved.data);
  const selected = lines.filter(
    (line) => selectable(line) && !excluded.includes(line.source_line_id),
  );
  const selection: GrocerySelection = {
    ...order,
    expected_revision: details.data?.revision ?? 0,
    line_ids: selected.map((line) => line.source_line_id),
  };
  const preview = useQuery({
    queryKey: [
      "grocery_order_preview",
      person,
      reviewId,
      previewVersion,
      selection,
      selected.map((line) => line.revision),
    ],
    queryFn: ({ signal }) => {
      const request = previousPreview.current.then(() => {
        signal.throwIfAborted();
        return previewGroceryOrder(selection, signal);
      });
      previousPreview.current = request.catch(() => undefined);
      return request;
    },
    enabled:
      !!details.data &&
      !details.isFetching &&
      !details.isError &&
      !change.isPending &&
      selected.length > 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  if (!details.data)
    return details.isError ? (
      <Button onClick={() => void details.refetch()}>Retry order</Button>
    ) : (
      <output>Loading order…</output>
    );
  const shown =
    !preview.isFetching && !preview.isError ? preview.data : undefined;
  const approval = renderedApproval(selection, shown);
  const refreshPreview = async () => {
    await details.refetch();
    setPreviewVersion((version) => version + 1);
  };
  return (
    <div className="grid gap-3">
      {!lines.length && <p>No order lines</p>}
      <ul className="m-0 grid list-none gap-2 p-0">
        {lines.map((line) => {
          const lineId = line.source_line_id;
          const target = {
            ...order,
            expected_revision: selection.expected_revision,
            source_line_id: lineId,
          };
          const waiting = shown?.waiting.find(
            (entry) => entry.source_line_id === lineId,
          );
          return (
            <li
              key={lineId}
              className="grid gap-2 rounded-(--radius) border border-border p-3"
            >
              <div className="flex items-start gap-2">
                {selectable(line) && (
                  <input
                    type="checkbox"
                    aria-label={`Include ${line.name}`}
                    checked={!excluded.includes(lineId)}
                    disabled={change.isPending}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setExcluded((current) =>
                        checked
                          ? current.filter((entry) => entry !== lineId)
                          : [...current, lineId],
                      );
                      setPreviewVersion((version) => version + 1);
                      setMessage(null);
                    }}
                  />
                )}
                <span className="font-medium">{line.name}</span>
                <span className="ml-auto">{orderLineLabel(line)}</span>
              </div>
              {line.state === "open" && (
                <p>
                  {reasonText(waiting?.reason ?? line.reason) ??
                    matches[line.match]}
                </p>
              )}
              {line.summary && (
                <Plan summary={line.summary} products={products} />
              )}
              {line.state === "open" && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={change.isPending || details.isFetching}
                    onClick={() =>
                      change.mutate({
                        run: () => ignoreGroceryOrderLine(target),
                      })
                    }
                  >
                    Ignore
                  </Button>
                  {line.pending && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-expanded={scan === lineId}
                      disabled={change.isPending || details.isFetching}
                      onClick={() => setScan(scan === lineId ? null : lineId)}
                    >
                      Scan barcode
                    </Button>
                  )}
                </div>
              )}
              {!!line.reconcile?.length && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>Check Grocy before deciding</span>
                  {line.reconcile.map((decision) => (
                    <Button
                      key={decision}
                      variant="outline"
                      size="sm"
                      disabled={change.isPending || details.isPending}
                      onClick={() =>
                        change.mutate({
                          recovery: true,
                          run: () =>
                            reconcileGroceryOrderLine({
                              ...target,
                              expected_line_revision: line.revision,
                              decision,
                            }),
                        })
                      }
                    >
                      {reconcileLabel[decision]}
                    </Button>
                  ))}
                </div>
              )}
              {line.pending && line.state === "open" && scan === lineId && (
                <BarcodeScanner
                  online={!change.isPending && !details.isFetching}
                  onCode={(code) =>
                    change.mutate({
                      run: () => scanGroceryOrderLine(target, code),
                    })
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
      {reserved.isError && (
        <Button onClick={() => void reserved.refetch()}>Retry recovery</Button>
      )}
      {recovering.map(({ plan, names }) => (
        <ReservedRecovery
          key={plan.runner_id}
          runner={plan.runner_id}
          queryKey={reservedKey}
          names={names}
          refetchInterval={recoveryInterval}
          disabled={change.isPending || details.isPending || reserved.isPending}
          run={(run) => change.mutate({ run, recovery: true })}
        />
      ))}
      {!!shown?.plans.length && (
        <section aria-label="Confirmation preview" className="grid gap-2">
          <h3 className="font-medium">Confirmation preview</h3>
          {shown.plans.map((plan) => (
            <div key={JSON.stringify(plan.line_ids)}>
              <p>
                {plan.line_ids
                  .map(
                    (id) =>
                      lines.find((line) => line.source_line_id === id)?.name,
                  )
                  .join(", ")}
              </p>
              <Plan summary={plan.summary} products={products} />
            </div>
          ))}
        </section>
      )}
      {preview.isFetching && <output>Updating preview…</output>}
      {preview.isError && (
        <div>
          <output>
            {stale(preview.error) ? "Preview changed" : "Couldn’t load preview"}
          </output>
          <Button onClick={() => void refreshPreview()}>Refresh preview</Button>
        </div>
      )}
      {message && <output>{message}</output>}
      <Button
        className="justify-self-start"
        disabled={!approval || details.isFetching || change.isPending}
        onClick={() => {
          if (approval)
            change.mutate({
              run: () => confirmGroceryOrder(selection, approval),
              confirm: true,
            });
        }}
      >
        Confirm
      </Button>
    </div>
  );
}

function selectable(line: GroceryOrderLine) {
  return line.state === "open" && line.summary !== undefined;
}

export function renderedApproval(
  selection: GrocerySelection,
  preview?: GroceryOrderPreview,
) {
  if (
    preview?.revision !== selection.expected_revision ||
    preview.snapshot_id === null ||
    preview.snapshot_hash === null
  )
    return null;
  return {
    snapshot_id: preview.snapshot_id,
    snapshot_hash: preview.snapshot_hash,
  };
}

const states = {
  held: "Held",
  ignored: "Ignored",
  frozen: "Queued",
  binding_pending: "Stocked",
  needs_attention: "Needs attention",
  stocked: "Stocked",
};
export function orderLineLabel(line: GroceryOrderLine) {
  if (line.state !== "open") return states[line.state];
  if (line.reason === "stale" || line.reason === "setup_stale") return "Stale";
  if (line.match === "ignored") return "Ignored";
  if (line.match === "held") return "Held";
  if (line.summary) return "Ready";
  return "Pending";
}

const matches = {
  mapped: "Matched",
  unmapped: "No match",
  held: "Held",
  ignored: "Ignored",
  staged: "Setup staged",
  attached: "Setup attached",
};
const reasons: Record<string, string> = {
  stale: "Match changed",
  setup_needed: "Setup needed",
  setup_stale: "Setup changed",
  no_purchase_date: "Purchase date missing",
  no_delivery: "Not delivered",
  amount_not_exact: "Stock amount couldn’t be calculated",
  grocy_unavailable: "Grocy unavailable",
  keys_disagree: "Product matches disagree",
  ignored_and_mapped: "Conflicting product matches",
  product_missing: "Product missing",
  sibling_create_name: "Another line creates the same item",
  second_plan_for_food: "Another plan uses this food",
  sibling_overlap: "Conflicts with another line",
};
const reasonText = (reason: string | null) =>
  reason === null
    ? null
    : Object.hasOwn(reasons, reason)
      ? reasons[reason]
      : "Review needed";

function Plan({
  summary,
  products,
}: {
  summary: GroceryOrderPlan;
  products: Products;
}) {
  const product = summary.product;
  const unit = summary.unit;
  const location = summary.location;
  const productName =
    "name" in product
      ? product.name
      : (products.find((entry) => entry.product_id === product.id)?.name ??
        `Product #${product.id}`);
  const stockUnit =
    "name" in unit
      ? unit.name
      : (products.find((entry) => entry.stock_unit.id === unit.id)?.stock_unit
          .name ?? `unit #${unit.id}`);
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 text-sm">
      <dt>Product</dt>
      <dd>{productName}</dd>
      <dt>Stock</dt>
      <dd>
        {summary.amount} {stockUnit}
      </dd>
      <dt>Location</dt>
      <dd>{"name" in location ? location.name : `Location #${location.id}`}</dd>
      <dt>Purchased</dt>
      <dd>{summary.purchased_date}</dd>
      <dt>Best before</dt>
      <dd>
        {summary.best_before_date === "never"
          ? "Never"
          : summary.best_before_date}
      </dd>
    </dl>
  );
}

const reconcileLabel = {
  reopen: "Reopen",
  mark_stocked: "Mark stocked",
  ignore: "Ignore",
};
const recoveryLine = (line: GroceryOrderLine) =>
  line.state === "needs_attention" ||
  line.state === "binding_pending" ||
  line.state === "held" ||
  line.state === "frozen";

function recoveryPlans(
  lines: GroceryOrderLine[],
  reserved?: Awaited<ReturnType<typeof readReservedOrder>>,
) {
  const pending = new Map(
    lines.filter(recoveryLine).map((line) => [line.source_line_id, line]),
  );
  return (reserved?.freezes ?? []).flatMap((freeze) =>
    freeze.plans.flatMap((plan) => {
      const affected = plan.line_ids.flatMap((id) => {
        const line = pending.get(id);
        pending.delete(id);
        return line ? [line] : [];
      });
      if (!affected.length || !plan.request) return [];
      return [
        {
          plan,
          names: affected.map((line) => line.name).join(", "),
        },
      ];
    }),
  );
}

function ReservedRecovery({
  runner,
  queryKey,
  names,
  refetchInterval,
  disabled,
  run,
}: {
  runner: string;
  queryKey: unknown[];
  names: string;
  refetchInterval: number | false;
  disabled: boolean;
  run: (action: () => Promise<unknown>) => void;
}) {
  const [proof, setProof] = useState("");
  const mutationIds = useRef(new Map<string, string>());
  const status = useQuery({
    queryKey: [...queryKey, runner],
    queryFn: ({ signal }) => readReservedGrocery(runner, signal),
    refetchInterval,
    retry: false,
  });
  if (status.isError)
    return (
      <Button onClick={() => void status.refetch()}>
        Retry recovery for {names}
      </Button>
    );
  const recovery = status.data?.recovery;
  const adopt = recovery?.adopt;
  const abandon = recovery?.abandon;
  const purchases = recovery?.purchases ?? [];
  const incomplete = status.data?.request?.candidates?.complete === false;
  if (!adopt && !abandon && !purchases.length && !incomplete) return null;
  const stock = adopt?.kind === "stock_add";
  const value = adopt?.transaction_id ?? proof.trim();
  const valid = stock
    ? /^[A-Za-z0-9]{1,64}$/.test(value)
    : /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) > 0;
  const busy = disabled || status.isPending;
  const decision = (key: string) => {
    const mutation_id = mutationIds.current.get(key) ?? clientId(crypto);
    mutationIds.current.set(key, mutation_id);
    return { mutation_id, request_mutation_id: runner };
  };
  return (
    <section className="grid gap-2 rounded-(--radius) border border-border p-3">
      <h3 className="font-medium">Recovery for {names}</h3>
      {!!purchases.length && (
        <>
          <p>Grocy purchase history (for reference)</p>
          <ul className="m-0 grid gap-1 pl-5">
            {purchases.map((purchase) => (
              <li key={purchase.id}>
                {purchase.purchased_date ?? "Date unknown"} · Product #
                {purchase.product_id} · {purchase.amount} ·{" "}
                {purchase.transaction_id}
              </li>
            ))}
          </ul>
        </>
      )}
      {incomplete && <p>Purchase history may be incomplete</p>}
      {adopt && status.data && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !valid || !status.data) return;
            const restore_nonce = status.data.restore_nonce;
            run(() =>
              adoptReservedGrocery({
                ...decision(
                  JSON.stringify([restore_nonce, adopt.number, value]),
                ),
                number: adopt.number,
                restore_nonce,
                ...(stock
                  ? { transaction_id: value }
                  : { object_id: Number(value) }),
              }),
            );
          }}
        >
          <label className="grid gap-1">
            {stock ? "Grocy transaction ID" : "Grocy object ID"}
            <input
              className="rounded-(--radius) border border-border bg-bg p-2"
              value={adopt.transaction_id ?? proof}
              readOnly={adopt.transaction_id !== null}
              onChange={(event) => setProof(event.target.value)}
              maxLength={64}
              disabled={busy}
            />
          </label>
          <Button type="submit" size="sm" disabled={busy || !valid}>
            Adopt
          </Button>
        </form>
      )}
      {abandon && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              run(() => abandonReservedGrocery(decision("abandon")))
            }
          >
            Abandon
          </Button>
          <span>Stock stays in Grocy</span>
        </div>
      )}
    </section>
  );
}
