import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { photoProbeQuery, savedPhotoProbe } from "./photo-api.ts";
import {
  editScan,
  futureDay,
  readMessage,
  readScanReport,
  type ScanDraft,
  saveMessage,
  saveScan,
  scanBody,
  scanFields,
} from "./scan-report-api.ts";
import { Button, cn } from "./shared/ui/index.ts";
import { refreshToday } from "./today-api.ts";

const note = "m-0 text-sm text-ink-2";

// The month by name, so a swapped day and month is easy to spot.
const namedDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  });

export function ScanReport({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const client = useQueryClient();
  // The photo probe answers for the same vision model.
  const probe = useQuery({ ...photoProbeQuery(person), enabled: online });
  const [draft, setDraft] = useState<ScanDraft | null>(null);
  const read = useMutation({
    mutationFn: readScanReport,
    onSuccess: setDraft,
  });
  const save = useMutation({
    mutationFn: saveScan,
    onSuccess: async () => {
      setDraft(null);
      await refreshToday(client, person);
    },
  });
  if ((probe.data ?? savedPhotoProbe(person)) !== true) return null;
  return (
    <div className="grid gap-3">
      <label className="grid gap-1.5">
        Add scan report
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp,application/pdf"
          className="m-0 min-h-11"
          disabled={!online || read.isPending || save.isPending}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            save.reset();
            read.mutate(file);
          }}
        />
      </label>
      {read.isPending && <output className={note}>Reading...</output>}
      {read.isError && <p role="alert">{readMessage(read.error)}</p>}
      {save.isSuccess && <output className="text-sm text-ok">Saved</output>}
      {draft && (
        <ScanForm
          draft={draft}
          busy={!online || read.isPending || save.isPending}
          error={save.isError ? saveMessage(save.error) : null}
          onChange={(next) => {
            save.reset();
            setDraft(next);
          }}
          onSave={save.mutate}
          onCancel={() => {
            save.reset();
            setDraft(null);
          }}
        />
      )}
    </div>
  );
}

export function ScanForm({
  draft,
  busy,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  draft: ScanDraft;
  busy: boolean;
  error: string | null;
  onChange: (draft: ScanDraft) => void;
  onSave: (body: NonNullable<ReturnType<typeof scanBody>>) => void;
  onCancel: () => void;
}) {
  const body = scanBody(draft);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (body && !busy) onSave(body);
  }
  return (
    <form
      aria-label="Scan report"
      onSubmit={submit}
      className="grid max-w-none gap-3"
    >
      {scanFields.map(([key, label]) => {
        const id = `scan-${key}`;
        const hint = draft.refused.includes(key)
          ? "Couldn’t use the report’s value"
          : draft.missing.includes(key)
            ? "Not on the report"
            : null;
        const shared = {
          id,
          className: "m-0 min-h-11",
          value: draft.values[key],
          disabled: busy,
          "aria-describedby": hint ? `${id}-hint` : undefined,
          onChange: (event: { target: { value: string } }) =>
            onChange(editScan(draft, key, event.target.value)),
        };
        return (
          <div key={key} className="grid gap-1">
            <label htmlFor={id}>{label}</label>
            {key === "method" ? (
              <select {...shared}>
                <option value="">Choose</option>
                <option value="dexa">DEXA</option>
              </select>
            ) : (
              <input
                {...shared}
                type={key === "day" ? "date" : "number"}
                step={key === "day" ? undefined : "any"}
              />
            )}
            {key === "day" && draft.values.day && (
              <p className={note}>{namedDay(draft.values.day)}</p>
            )}
            {key === "day" && futureDay(draft.values.day) && (
              <p role="alert" className="m-0 text-sm">
                Check the scan date
              </p>
            )}
            {hint && (
              <p id={`${id}-hint`} className={note}>
                {hint}
              </p>
            )}
          </div>
        );
      })}
      <div className="flex min-h-11 flex-wrap items-center gap-3">
        <Button
          type="submit"
          className={cn("min-h-11 px-5")}
          disabled={busy || !body}
        >
          Save
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </Button>
        {error && (
          <p role="alert" className="m-0 text-sm">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}
