import { useRef, useState } from "react";
import type { Action } from "./grocery-batch.tsx";
import {
  type GroceryBatch,
  type GroceryLine,
  type GroceryRecovery,
  type GroceryRecoveryDecision,
  recoverGroceryLine,
} from "./grocery-batch-api.ts";
import { Field, text } from "./grocery-batch-draft.tsx";
import { clientId } from "./outbox-store.ts";
import { Button } from "./shared/ui/index.ts";

type RecoveryChoice =
  | { action: "candidates" | "retry_binding" }
  | { action: "abandon" | "redraft" }
  | ({ action: "adopt"; number: number } & (
      | { object_id: number }
      | { transaction_id: string }
    ));

export function RecoveryPanel({
  batch,
  line,
  disabled,
  change,
  onResult,
}: {
  batch: GroceryBatch;
  line: GroceryLine;
  disabled: boolean;
  change: Action;
  onResult?: (recovery: GroceryRecovery) => void;
}) {
  const [available, setAvailable] = useState<{
    batchRevision: GroceryBatch["revision"];
    lineRevision: GroceryLine["revision"];
    recovery: GroceryRecovery;
  }>();
  const mutationIds = useRef(new Map<string, string>());
  const current =
    available?.batchRevision === batch.revision &&
    available.lineRevision === line.revision
      ? available.recovery
      : undefined;
  const submit = (choice: RecoveryChoice) => {
    const key = JSON.stringify(choice);
    let decision: GroceryRecoveryDecision;
    if (
      choice.action !== "adopt" &&
      choice.action !== "abandon" &&
      choice.action !== "redraft"
    ) {
      decision = { action: choice.action };
    } else {
      const mutationId = mutationIds.current.get(key) ?? clientId(crypto);
      mutationIds.current.set(key, mutationId);
      decision = {
        ...choice,
        mutation_id: mutationId,
      };
    }
    change(async () => {
      const result = await recoverGroceryLine(batch, line, decision);
      mutationIds.current.delete(key);
      if (choice.action === "candidates") {
        setAvailable({
          batchRevision: batch.revision,
          lineRevision: line.revision,
          recovery: result.recovery,
        });
      } else {
        setAvailable(undefined);
      }
      onResult?.(result.recovery);
      return result.batch;
    }, choice.action !== "candidates");
  };
  return (
    <RecoveryControls recovery={current} disabled={disabled} submit={submit} />
  );
}

const recoveryButtons = [
  ["retry_binding", "Retry binding"],
  ["abandon", "Abandon"],
  ["redraft", "Redraft"],
] as const;

export function RecoveryControls({
  recovery,
  disabled,
  submit,
}: {
  recovery?: GroceryRecovery;
  disabled: boolean;
  submit: (choice: RecoveryChoice) => void;
}) {
  const { actions, candidates, step } = recovery ?? {};
  const transaction = step?.kind === "stock_add";
  const ids = transaction
    ? candidates?.transaction_ids
    : candidates?.object_ids;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        {(!actions?.length || actions.includes("candidates")) && (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => submit({ action: "candidates" })}
          >
            {actions?.length ? "Refresh candidates" : "Check recovery"}
          </Button>
        )}
        {recoveryButtons.map(
          ([action, label]) =>
            actions?.includes(action) && (
              <Button
                key={action}
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() => submit({ action })}
              >
                {label}
              </Button>
            ),
        )}
      </div>
      {candidates && (
        <p className="m-0 text-sm">
          {ids?.length ? (
            <>Candidates: {ids.join(", ")}</>
          ) : (
            "No candidates found"
          )}
          {!candidates.complete && " (partial results)"}
        </p>
      )}
      {actions?.includes("adopt") && step && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled) return;
            const value = text(
              new FormData(event.currentTarget),
              "recovery-id",
            );
            const objectId = Number(value);
            if (transaction && /^[A-Za-z0-9]{1,64}$/.test(value)) {
              submit({
                action: "adopt",
                number: step.number,
                transaction_id: value,
              });
            } else if (
              !transaction &&
              Number.isSafeInteger(objectId) &&
              objectId > 0
            ) {
              submit({
                action: "adopt",
                number: step.number,
                object_id: objectId,
              });
            }
          }}
        >
          <Field
            name="recovery-id"
            label={transaction ? "Transaction ID" : "Object ID"}
            disabled={disabled}
            type={transaction ? "text" : "number"}
            min={transaction ? undefined : 1}
            max={transaction ? undefined : Number.MAX_SAFE_INTEGER}
            step={transaction ? undefined : 1}
            maxLength={transaction ? 64 : undefined}
            pattern={transaction ? "[A-Za-z0-9]{1,64}" : undefined}
          />
          <Button disabled={disabled} variant="secondary">
            Adopt
          </Button>
        </form>
      )}
      {actions?.length === 0 && (
        <p className="m-0 text-sm">No recovery actions available</p>
      )}
    </div>
  );
}
