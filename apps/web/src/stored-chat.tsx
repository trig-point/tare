import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  agentSettingsPath,
  agentSettingsView,
} from "../../../packages/engine/src/agent/settings-contract.ts";
import { NumbersForm, searchChoices } from "./add-food.tsx";
import { turnEntry } from "./agent-chat-api.ts";
import { ApiError, api, type Session } from "./api.ts";
import { cardPendingRows } from "./card-confirm.ts";
import { addFoodSearchQuery, usualFoodsQuery } from "./food-api.ts";
import { ChatComposer, FoodChatView } from "./food-chat.tsx";
import {
  type CardRow,
  canConfirm,
  cardRow,
  rowServings,
} from "./food-chat-api.ts";
import {
  type CardDish,
  editCardDish,
  fixedKcal,
  sentDish,
  shownRange,
} from "./food-chat-dish.ts";
import { GroceryBatchSection } from "./grocery-batch.tsx";
import { groceryBatchKey } from "./grocery-batch-api.ts";
import type { OutboxReplay } from "./outbox-replay.ts";
import type { QueueEntry } from "./outbox-store.ts";
import {
  pantryKey,
  productsKey,
  readPantry,
  readProducts,
} from "./pantry-api.ts";
import { Button } from "./shared/ui/index.ts";
import {
  ChatMessageRefused,
  type ChatSnapshot,
  chatPollMs,
  StoredChatClient,
} from "./stored-chat-api.ts";
import { todayQuery } from "./today-api.ts";

type Props = {
  person: Session["user"];
  online: boolean;
  replay: OutboxReplay;
  records: QueueEntry[];
  open?: boolean;
  close?: () => void;
};
type Dirty = {
  chat: number;
  revision: number;
  rows: Record<string, CardRow>;
  removed: string[];
};

function rowCalories(row: CardRow) {
  if (!row.dish) {
    const servings = rowServings(row);
    return row.food?.kcal != null && servings !== null
      ? row.food.kcal * servings
      : null;
  }
  const dish = row.dish;
  const ate = Number(dish.ate);
  const of = Number(dish.of);
  if (!dish.ate || !dish.of || !ate || !of) return null;
  const fixed = fixedKcal(dish);
  if (fixed !== null) return (fixed * ate) / of;
  if (dish.read?.published) return null;
  const range = shownRange(dish);
  if (!range.low || !range.high) return null;
  return (((Number(range.low) + Number(range.high)) / 2) * ate) / of;
}

type Confirmation = {
  snapshot: ChatSnapshot;
  rowIds: string[];
  eatenAt: string;
  kind: "food" | "meal";
};

export function confirmationOptions(
  replay: OutboxReplay,
  person: Session["user"],
) {
  return {
    networkMode: "always" as const,
    mutationFn: async ({ snapshot, rowIds, eatenAt, kind }: Confirmation) => {
      if (!snapshot.card) throw new Error("Food card missing");
      const chosen = new Set(rowIds);
      const rows = snapshot.card.rows
        .filter(
          (row) =>
            chosen.has(row.id) &&
            !row.logged &&
            (kind === "meal" || !row.on_hand),
        )
        .map((row) => cardRow(row, row.id));
      if (!rows.length) throw new Error("Food rows missing");
      await replay.enqueueCardConfirm(
        {
          chat_id: snapshot.chat_id,
          card_revision: snapshot.card_revision,
          day: snapshot.card.local_day,
          dish_key: snapshot.card.dish_key,
          eaten_at: eatenAt,
          rows: rows.map((row) => ({
            id: row.id,
            name: row.dish?.dish || row.food?.name || row.words,
            kcal: rowCalories(row),
            dish: !!row.dish,
          })),
        },
        person,
      );
      return rows.map((row) => row.id);
    },
  };
}

export async function saveAndConfirm(
  save: () => Promise<ChatSnapshot>,
  enqueue: (input: Confirmation) => Promise<unknown>,
  input: Omit<Confirmation, "snapshot">,
) {
  const snapshot = await save();
  const selected = (snapshot.card?.rows ?? []).filter(
    (row) => input.rowIds.includes(row.id) && !row.logged,
  );
  const meals =
    input.kind === "food" ? selected.filter((row) => row.on_hand) : [];
  const rows = selected
    .filter((row) => !meals.includes(row))
    .map((row) => cardRow(row, row.id));
  if (
    rows.some((row) => row.dish) &&
    !canConfirm({
      entries: [],
      draft: "",
      rows,
      turn: false,
      confirming: false,
    })
  )
    return { notice: "Complete the food card" };
  if (rows.length)
    await enqueue({ ...input, snapshot, rowIds: rows.map((row) => row.id) });
  return {
    notice: meals.length
      ? `Log ${meals.map((row) => row.food?.name ?? row.words).join(", ")} with its own button`
      : "",
  };
}

export const manualFormKey = (row: CardRow) => row.id;
export const restoreMessage = (refused: string, current: string) =>
  current ? `${refused}\n${current}` : refused;

export async function sendStoredMessage(
  client: StoredChatClient,
  replay: OutboxReplay,
  person: number,
  snapshot: ChatSnapshot,
  text: string,
  stored: () => void,
  update: (next: ChatSnapshot) => void,
) {
  if (
    !(await replay.flushCardConfirm(
      person,
      snapshot.chat_id,
      (snapshot.card?.rows ?? []).map((row) => row.id),
    ))
  )
    throw new Error("Pending confirmation");
  return client.send(snapshot.chat_id, text, stored, update);
}

export function StoredChat({
  person,
  online,
  replay,
  records,
  open = true,
  close = () => {},
}: Props) {
  const queryClient = useQueryClient();
  const [client] = useState(() => new StoredChatClient(person.id));
  const key = ["stored-chat", person.id] as const;
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState<Dirty>();
  const [manual, setManual] = useState<CardRow>();
  const [manualLogged, setManualLogged] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [restored, setRestored] = useState<string>();
  const [attachTarget, setAttachTarget] = useState<HTMLDivElement | null>(null);
  const [noticeTarget, setNoticeTarget] = useState<HTMLDivElement | null>(null);
  const resetGroceryError = useRef<() => void>(null);
  const [showGroceries, setShowGroceries] = useState(false);
  const groceries = useRef<HTMLDivElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const finished = useRef<number | null>(null);
  const chat = useQuery({
    queryKey: key,
    initialData: () => client.cached(),
    enabled: (query) =>
      online &&
      (open ||
        client.hasPending() ||
        (!!query.state.data?.turn &&
          query.state.data.turn.state !== "finished")),
    refetchOnWindowFocus: open,
    refetchOnReconnect: open,
    queryFn: async ({ signal }) => {
      const result = await client.readAndRetry(
        (current) =>
          replay.flushCardConfirm(
            person.id,
            current.chat_id,
            (current.card?.rows ?? []).map((row) => row.id),
          ),
        signal,
        (next) => queryClient.setQueryData(key, next),
      );
      return result.snapshot;
    },
    refetchInterval: (query) =>
      (query.state.data?.turn?.state !== "finished" &&
        query.state.data?.turn !== null) ||
      client.hasPending()
        ? chatPollMs
        : false,
    retry: false,
  });
  const settings = useQuery({
    queryKey: ["agent_settings", person.id],
    queryFn: async ({ signal }) =>
      agentSettingsView.parse(await api(agentSettingsPath, { signal })),
    enabled: online && open,
    retry: false,
  });
  const pantry = useQuery({
    queryKey: pantryKey(person.id),
    queryFn: ({ signal }) => readPantry(signal),
    enabled: online && open,
    retry: false,
  });
  const catalog = useQuery({
    queryKey: productsKey(person.id),
    queryFn: ({ signal }) => readProducts(signal),
    enabled:
      online &&
      open &&
      pantry.data !== undefined &&
      pantry.data.state !== "disabled",
    retry: false,
  });
  const today = useQuery({ ...todayQuery(person.id), enabled: online && open });
  const usual = useQuery({
    ...usualFoodsQuery(person.id),
    enabled: online && open,
  });
  useEffect(() => {
    const visible = () => {
      if (open && document.visibilityState === "visible")
        void queryClient.invalidateQueries({
          queryKey: ["stored-chat", person.id],
        });
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [queryClient, person.id, open]);
  const snapshot = chat.data;
  const hasSnapshot = !!snapshot;
  useEffect(() => {
    if (!open || !hasSnapshot || !conversation.current) return;
    const follow = () => {
      if (nearEnd.current && conversation.current)
        conversation.current.scrollTop = conversation.current.scrollHeight;
    };
    const observer = new MutationObserver(follow);
    const resize = new ResizeObserver(follow);
    resize.observe(conversation.current);
    observer.observe(conversation.current, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      resize.disconnect();
    };
  }, [open, hasSnapshot]);
  useEffect(() => {
    if (open && conversation.current) {
      conversation.current.scrollTop = conversation.current.scrollHeight;
      nearEnd.current = true;
    }
  }, [open]);
  useEffect(() => {
    if (snapshot && open && nearEnd.current && conversation.current)
      conversation.current.scrollTop = conversation.current.scrollHeight;
  }, [snapshot, open]);
  useEffect(() => {
    const refusal = client.refusals()[0];
    if (refusal && !restored) {
      setDraft((current) => restoreMessage(refusal.text, current));
      setNotice("Message not sent");
      setRestored(refusal.key);
    }
  });
  useEffect(() => {
    if (restored) {
      client.acknowledgeRefusal(restored);
      setRestored(undefined);
    }
  }, [client, restored]);
  useEffect(() => {
    setConfirmed((current) => {
      const next = current.filter(
        (id) =>
          !records.some(
            (entry) =>
              entry.kind === "card_confirm" &&
              Array.isArray(entry.body.row_ids) &&
              entry.body.row_ids.includes(id),
          ) && snapshot?.card?.rows.some((row) => row.id === id && !row.logged),
      );
      return next.length === current.length ? current : next;
    });
    setManualLogged((current) => {
      const next = current.filter(
        (id) =>
          !records.some((entry) => entry.client_id === id) &&
          !today.data?.entries.some((entry) => entry.client_id === id),
      );
      return next.length === current.length ? current : next;
    });
  }, [records, snapshot, today.data]);
  useEffect(() => {
    const turn = snapshot?.turn;
    if (turn?.state === "finished" && finished.current !== turn.id) {
      finished.current = turn.id;
      void queryClient.invalidateQueries({
        queryKey: groceryBatchKey(person.id),
      });
    }
  }, [snapshot?.turn, queryClient, person.id]);
  const previousPending = useRef(
    new Set(
      records
        .filter(
          (entry) => entry.kind === "card_confirm" && entry.state === "pending",
        )
        .map((entry) => entry.client_id),
    ),
  );
  useEffect(() => {
    const pending = new Set(
      records
        .filter(
          (entry) => entry.kind === "card_confirm" && entry.state === "pending",
        )
        .map((entry) => entry.client_id),
    );
    if ([...previousPending.current].some((id) => !pending.has(id)))
      void queryClient.invalidateQueries({
        queryKey: ["stored-chat", person.id],
      });
    previousPending.current = pending;
  }, [records, queryClient, person.id]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const update = (next: ChatSnapshot) => queryClient.setQueryData(key, next);
  const mutate = useMutation({
    mutationFn: async (work: () => Promise<void>) => work(),
    onError: (error) => {
      if (error instanceof ChatMessageRefused) {
        setNotice("Message not sent");
      } else if (
        error instanceof ApiError &&
        (error.code === "card_changed" || error.code === "card_expired")
      ) {
        void client
          .read()
          .then((next) => {
            update(next);
            const open = new Set(
              (next.card?.rows ?? [])
                .filter((row) => !row.logged)
                .map((row) => row.id),
            );
            setDirty(
              (current) =>
                current && {
                  ...current,
                  chat: next.chat_id,
                  revision: next.card_revision,
                  rows: Object.fromEntries(
                    Object.entries(current.rows).filter(([id]) => open.has(id)),
                  ),
                  removed: current.removed.filter((id) => open.has(id)),
                },
            );
          })
          .catch(() => {});
        setNotice("Card changed. Check it");
      } else setNotice("Couldn’t update chat");
      void refresh();
    },
  });
  const queue = useMutation({
    ...confirmationOptions(replay, person),
    onSuccess: (ids) => {
      setConfirmed((current) => [...current, ...ids]);
      setNotice("");
      if (online) void refresh();
    },
    onError: () => setNotice("Couldn’t queue confirmation"),
  });
  if (!snapshot)
    return (
      <section className="p-4">
        {!online ? (
          <p>Chat unavailable offline</p>
        ) : chat.isError ? (
          <p>Couldn’t load chat</p>
        ) : null}
      </section>
    );
  const card = snapshot.card;
  const pantryError =
    pantry.isError &&
    pantry.data?.state !== "disabled" &&
    !(pantry.error instanceof ApiError && pantry.error.status === 403);
  const rejectedCard = records.some(
    (entry) =>
      entry.person_id === person.id &&
      entry.kind === "card_confirm" &&
      entry.state === "rejected" &&
      entry.body.chat_id === snapshot.chat_id &&
      Array.isArray(entry.body.row_ids) &&
      card?.rows.some((row) =>
        (entry.body.row_ids as unknown[]).includes(row.id),
      ),
  );
  const pending = cardPendingRows(records, person.id, snapshot.chat_id);
  for (const id of confirmed) {
    const rejected = records.some(
      (entry) =>
        entry.kind === "card_confirm" &&
        entry.state === "rejected" &&
        Array.isArray(entry.body.row_ids) &&
        entry.body.row_ids.includes(id),
    );
    if (!rejected) pending.add(id);
  }
  const manualIds = new Set([
    ...records
      .filter((entry) => entry.kind === "intake" && entry.state === "pending")
      .map((entry) => entry.client_id),
    ...(today.data?.entries ?? []).map((entry) => entry.client_id),
    ...manualLogged.filter(
      (id) =>
        !records.some(
          (entry) => entry.client_id === id && entry.state === "rejected",
        ),
    ),
  ]);
  const converted = (card?.rows ?? []).map((row) => ({
    ...cardRow(row, row.id),
    eatingOut: row.eating_out,
  }));
  const logged = converted.filter(
    (row, index) =>
      card?.rows[index]?.logged || pending.has(row.id) || manualIds.has(row.id),
  );
  const rows = converted
    .filter((row) => !logged.some((saved) => saved.id === row.id))
    .filter((row) => !dirty?.removed.includes(row.id))
    .map((row) =>
      dirty?.chat === snapshot.chat_id ? (dirty.rows[row.id] ?? row) : row,
    );
  const active =
    snapshot.turn?.state === "running" || snapshot.turn?.state === "settling";
  const messages = snapshot.messages.map((message) => ({
    id: message.id,
    role: message.role === "divider" ? ("note" as const) : message.role,
    text: message.content,
  }));
  for (const [index, message] of client.pending().entries()) {
    if (
      message.chat_id === snapshot.chat_id &&
      !(
        snapshot.messages.at(-1)?.role === "user" &&
        snapshot.messages.at(-1)?.content === message.text
      )
    )
      messages.push({ id: -1000000 - index, role: "user", text: message.text });
  }
  if (
    snapshot.turn?.state === "finished" &&
    snapshot.turn.result.status !== "ok"
  ) {
    messages.push({
      ...turnEntry(snapshot.turn.result),
      id: -snapshot.turn.id,
    });
  }
  const state = {
    entries: messages,
    draft,
    rows,
    turn: active || client.hasPending(),
    confirming: mutate.isPending || queue.isPending,
  };
  const blocked = (!!dirty && !card?.read_only) || !!manual;
  const changeRow = (id: string, change: (row: CardRow) => CardRow) => {
    const row = rows.find((item) => item.id === id);
    if (!row) return;
    setDirty((current) => ({
      chat: snapshot.chat_id,
      revision: current?.revision ?? snapshot.card_revision,
      rows: { ...current?.rows, [id]: change(current?.rows[id] ?? row) },
      removed: current?.removed ?? [],
    }));
  };
  const flush = async () => {
    if (
      !(await replay.flushCardConfirm(
        person.id,
        snapshot.chat_id,
        (card?.rows ?? []).map((row) => row.id),
      ))
    )
      throw new Error("Pending confirmation");
  };
  const edit = async (
    rows: object[],
    remove_row_ids: string[] = [],
    revision = snapshot.card_revision,
  ) => {
    await flush();
    const next = await client.edit({
      chat_id: snapshot.chat_id,
      card_revision: revision,
      rows,
      remove_row_ids,
    });
    update(next);
    return next;
  };
  const saveDirty = async () => {
    if (!dirty) return snapshot;
    const next = await edit(
      Object.values(dirty.rows).map((row) => ({
        id: row.id,
        words: row.words,
        reference: row.reference,
        servings: rowServings(row),
        ...(row.dish && { dish: sentDish(row.dish) }),
        eating_out: row.eatingOut ?? null,
      })),
      dirty.removed,
      dirty.revision,
    );
    setDirty(undefined);
    setNotice("");
    return next;
  };
  const save = () =>
    mutate.mutate(async () => {
      await saveDirty();
    });
  const confirm = (chosen: CardRow[], kind: "food" | "meal") => {
    if (!card || chosen.length === 0) return;
    const eatenAt = new Date().toISOString();
    const rowIds = chosen.map((row) => row.id);
    if (dirty)
      mutate.mutate(async () => {
        const result = await saveAndConfirm(
          saveDirty,
          (input) => queue.mutateAsync(input),
          { rowIds, eatenAt, kind },
        );
        if (result.notice) setNotice(result.notice);
      });
    else queue.mutate({ snapshot, rowIds, eatenAt, kind });
  };
  const editDish = (
    id: string,
    patch: Partial<
      Pick<CardDish, "place" | "dish" | "low" | "high" | "ate" | "of">
    >,
  ) => {
    const targets =
      patch.place === undefined
        ? rows.filter((row) => row.id === id)
        : rows.filter((row) => row.dish);
    for (const target of targets)
      changeRow(target.id, (row) => {
        if (!row.dish) return row;
        return {
          ...row,
          dish: editCardDish(row.dish, patch),
        };
      });
  };
  const unavailable =
    settings.data?.key_status === "reenter" ||
    settings.data?.access_status === "reenter"
      ? "Enter the key again"
      : settings.data?.driver === "harborwall" &&
          !settings.data.harborwall_available
        ? "Not available yet"
        : settings.data?.key_status === "missing"
          ? "Enter a key"
          : settings.data?.source === "none"
            ? "Set the address, model and key"
            : null;
  const sendText = (text: string) => {
    resetGroceryError.current?.();
    mutate.mutate(async () => {
      await sendStoredMessage(
        client,
        replay,
        person.id,
        snapshot,
        text,
        () => setDraft((current) => (current === text ? "" : current)),
        (next) => {
          void queryClient.cancelQueries({ queryKey: key });
          update(next);
        },
      );
      setNotice("");
      await refresh();
    });
  };
  const stop = () =>
    mutate.mutate(async () => {
      if (snapshot.turn) await client.stop(snapshot.chat_id, snapshot.turn.id);
      setNotice("");
      await refresh();
    });
  return (
    <section className="chat-body" aria-label="Chat conversation">
      <div
        ref={conversation}
        className="chat-scroll"
        onScroll={(event) => {
          const element = event.currentTarget;
          nearEnd.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            80;
        }}
      >
        <FoodChatView
          onQuestions={close}
          thinking={active}
          waiting={client.hasPending()}
          state={state}
          loggedRows={logged}
          online={online}
          sendDisabled={!!unavailable}
          formOpen={blocked}
          cardReadOnly={!!card?.read_only}
          allowDirtyConfirm={!!dirty && online && !manual && !card?.read_only}
          search={{
            query: (term) => addFoodSearchQuery(person.id, term, online),
            choices: (found, term) =>
              searchChoices(found, usual.data ?? [], [], term),
          }}
          setDraft={setDraft}
          send={sendText}
          edit={(id, patch) => changeRow(id, (row) => ({ ...row, ...patch }))}
          editDish={editDish}
          pick={(id, food) =>
            changeRow(id, (row) => ({
              ...row,
              eatingOut: undefined,
              reference: food.reference,
              food: {
                name: food.name,
                brand: food.brand,
                serving: food.serving,
                kcal: food.kcal,
                eating_out_default: food.eating_out_default ?? false,
                can_tag_eating_out: food.can_tag_eating_out ?? false,
              },
            }))
          }
          remove={(id) =>
            setDirty((current) => ({
              chat: snapshot.chat_id,
              revision: current?.revision ?? snapshot.card_revision,
              rows: Object.fromEntries(
                Object.entries(current?.rows ?? {}).filter(
                  ([rowId]) => rowId !== id,
                ),
              ),
              removed: [...(current?.removed ?? []), id],
            }))
          }
          confirm={() =>
            confirm(
              rows.filter((row) => !row.onHand),
              "food",
            )
          }
          logMeal={(id) =>
            confirm(
              rows.filter((row) => row.id === id),
              "meal",
            )
          }
          enterManually={setManual}
        />
        {dirty && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={!online || mutate.isPending || !!card?.read_only}
              onClick={save}
            >
              Save changes
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={mutate.isPending}
              onClick={() => setDirty(undefined)}
            >
              Discard changes
            </Button>
          </div>
        )}
        {manual && (
          <>
            <p>Logs one serving ({manual.words})</p>
            <NumbersForm
              key={manualFormKey(manual)}
              title="New food"
              initialName=""
              entryKey={manualFormKey(manual)}
              person={person}
              replay={replay}
              close={() => setManual(undefined)}
              done={() => {
                setManualLogged((current) => [...current, manual.id]);
                setManual(undefined);
                setNotice("");
              }}
            />
          </>
        )}
        <div ref={groceries}>
          <GroceryBatchSection
            person={person.id}
            online={
              online &&
              open &&
              !!pantry.data &&
              pantry.data.state !== "disabled"
            }
            available={!!pantry.data && pantry.data.state !== "disabled"}
            showEmpty={showGroceries}
            showEmptyBatch={() => {
              setShowGroceries(true);
              requestAnimationFrame(() =>
                groceries.current?.scrollIntoView({ block: "nearest" }),
              );
            }}
            attachTarget={attachTarget}
            noticeTarget={noticeTarget}
            resetErrorRef={resetGroceryError}
            suppressReadError={pantryError}
            generation={
              !pantry.data ||
              pantry.data.state === "disabled" ||
              pantry.data.state === "reset_required"
                ? null
                : pantry.data.generation
            }
            products={
              catalog.data?.state === "ready" &&
              catalog.data.generation === pantry.data?.generation
                ? catalog.data.products
                : []
            }
          />
          {showGroceries && pantry.data?.state === "disabled" && (
            <section>
              <h2>Grocery batch</h2>
              <p>Pantry not set up</p>
            </section>
          )}
          {showGroceries && !pantry.data && !pantry.isError && (
            <section>
              <h2>Grocery batch</h2>
              <p>
                {!online ? "Unavailable offline" : "Loading grocery batch…"}
              </p>
            </section>
          )}
        </div>
      </div>
      <div className="chat-notices">
        <div ref={setNoticeTarget} />
        {pantryError && <p role="alert">Couldn’t load pantry</p>}
        {rejectedCard && (
          <p role="alert">Not logged. Close the chat to see why.</p>
        )}
        {unavailable && (
          <p>
            {unavailable} in{" "}
            <Link to="/settings" onClick={close}>
              Settings
            </Link>
          </p>
        )}
        {chat.isError && !(chat.error instanceof ChatMessageRefused) && (
          <p role="alert">Couldn’t refresh chat</p>
        )}
        {notice && <p role="alert">{notice}</p>}
        {card?.read_only && <p>Food card expired</p>}
        {!online && <p>Offline</p>}
      </div>
      <ChatComposer
        open={open}
        draft={draft}
        setDraft={setDraft}
        send={sendText}
        busy={
          !online || !!unavailable || state.turn || state.confirming || blocked
        }
        turn={active}
        stop={stop}
        stopDisabled={!online || mutate.isPending}
        attach={setAttachTarget}
      />
    </section>
  );
}
