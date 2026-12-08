import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import {
  addEntry,
  type ChatEntry,
  type ChatLine,
  type ChatState,
  continueText,
  photoFailure,
  sendAgentTurn,
  showBatch,
  turnEntry,
} from "./agent-chat-api.ts";
import {
  type GroceryBatch,
  groceryBatchKey,
  photoGroceryBatch,
  readGroceryBatch,
} from "./grocery-batch-api.ts";
import { photoToSend } from "./photo-api.ts";
import { Button, Textarea } from "./shared/ui/index.ts";

type PhotoKind = "receipt" | "label";

/** The transcript lives in this component's state only, so a reload clears it and nothing else. */
export function AgentChat({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const client = useQueryClient();
  const queryKey = groceryBatchKey(person);
  const batchQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => readGroceryBatch(signal),
    enabled: online,
    retry: false,
  });
  const batch = batchQuery.data ?? null;
  const [stored, setStored] = useState<ChatState>({
    batchId: batch?.id ?? null,
    entries: [],
    line: "",
    draft: "",
  });
  const chat = showBatch(stored, batch?.id ?? null);
  if (chat !== stored) setStored(chat);
  const { entries, line, draft } = chat;
  const lastId = useRef(0);
  const numbered = (entry: ChatEntry): ChatLine => ({
    ...entry,
    id: ++lastId.current,
  });
  const setLine = (next: string) =>
    setStored((current) => ({ ...current, line: next }));
  const setDraft = (next: string) =>
    setStored((current) => ({ ...current, draft: next }));
  const add = (batchId: number | null, entry: ChatEntry) =>
    setStored((current) => addEntry(current, batchId, numbered(entry)));
  const refresh = () => client.invalidateQueries({ queryKey });

  const turn = useMutation({
    mutationFn: ({
      history,
    }: {
      history: ChatLine[];
      batchId: number | null;
    }) => sendAgentTurn(batch, history),
    retry: false,
    onSuccess: (result, { batchId }) => add(batchId, turnEntry(result)),
    onError: (_error, { batchId }) =>
      add(batchId, { role: "note", text: "Agent failed. Try again" }),
    onSettled: refresh,
  });
  const photo = useMutation({
    mutationFn: async ({
      kind,
      file,
    }: {
      kind: PhotoKind;
      file: File;
      batchId: number | null;
    }) => {
      const target = batch?.lines.find(({ number }) => number === +line);
      const image = await photoToSend(file);
      return {
        kind,
        target,
        before: batch?.lines.length ?? 0,
        next: await photoGroceryBatch(kind, batch, target ?? null, image),
      };
    },
    retry: false,
    onSuccess: ({ kind, target, before, next }, { batchId }) => {
      client.setQueryData(queryKey, next);
      add(batchId, {
        role: "note",
        text:
          kind === "label"
            ? `Label saved on line ${target?.number}`
            : `Receipt added ${(next?.lines.length ?? 0) - before} lines`,
      });
    },
    onError: (error, { batchId }) =>
      add(batchId, { role: "note", text: photoFailure(error) }),
    onSettled: refresh,
  });

  const send = (text: string) => {
    const history = [...entries, numbered({ role: "user", text })];
    setStored((current) => ({ ...current, entries: history }));
    turn.mutate({ history, batchId: batch?.id ?? null });
  };
  return (
    <AgentChatView
      entries={entries}
      batch={batch}
      line={line}
      setLine={setLine}
      draft={draft}
      setDraft={setDraft}
      busy={
        !online ||
        batchQuery.data === undefined ||
        turn.isPending ||
        photo.isPending
      }
      send={send}
      attach={(kind, file) =>
        photo.mutate({ kind, file, batchId: batch?.id ?? null })
      }
    />
  );
}

export function AgentChatView({
  entries,
  batch,
  line,
  setLine,
  draft,
  setDraft,
  busy,
  send,
  attach,
}: {
  entries: readonly ChatLine[];
  batch: GroceryBatch | null;
  line: string;
  setLine: (line: string) => void;
  draft: string;
  setDraft: (draft: string) => void;
  busy: boolean;
  send: (text: string) => void;
  attach: (kind: PhotoKind, file: File) => void;
}) {
  const lineId = useId();
  const canContinue = entries.at(-1)?.limit === true;
  const lines = (batch?.withheld ? [] : (batch?.lines ?? [])).filter(
    ({ state }) => state === "draft",
  );
  const picked = lines.some(({ number }) => String(number) === line);
  const fileButton = (kind: PhotoKind, label: string, disabled: boolean) => (
    <label className="inline-flex h-9 cursor-pointer items-center rounded-md border border-border bg-surface px-3 text-sm font-medium pointer-coarse:min-h-[44px] has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50 has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50">
      {label}
      <input
        type="file"
        accept="image/*"
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) attach(kind, file);
        }}
      />
    </label>
  );
  return (
    <section
      aria-label="Grocery agent"
      className="grid gap-3 rounded-(--radius) border border-border p-4"
    >
      <h2 className="m-0 text-(length:--step-2) font-semibold">Agent</h2>
      <ul aria-label="Chat" className="m-0 grid list-none gap-2 p-0 text-sm">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className={
              entry.role === "user"
                ? "justify-self-end rounded-(--radius) bg-bg-sunk px-3 py-2"
                : entry.role === "note"
                  ? "text-ink-2"
                  : "px-1"
            }
          >
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {entry.text}
            </span>
          </li>
        ))}
      </ul>
      {canContinue && <ContinueButton busy={busy} send={send} />}
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const text = draft.trim();
          if (!text || busy) return;
          setDraft("");
          send(text);
        }}
      >
        <Textarea
          aria-label="Message"
          value={draft}
          maxLength={4000}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={busy || !draft.trim()}>
            Send
          </Button>
          {fileButton("receipt", "Receipt photo", busy)}
          {fileButton("label", "Label photo", busy || !picked)}
          <label htmlFor={lineId} className="text-sm">
            Line
          </label>
          <select
            id={lineId}
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
            value={line}
            onChange={(event) => setLine(event.target.value)}
          >
            <option value="">Pick</option>
            {lines.map(({ number }) => (
              <option key={number} value={number}>
                {number}
              </option>
            ))}
          </select>
        </div>
      </form>
    </section>
  );
}

export function ContinueButton({
  busy,
  send,
}: {
  busy: boolean;
  send: (text: string) => void;
}) {
  return (
    <div>
      <Button type="button" disabled={busy} onClick={() => send(continueText)}>
        Continue
      </Button>
    </div>
  );
}
