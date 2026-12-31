import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  agentSettingsPath,
  agentSettingsView,
} from "../../../packages/engine/src/agent/settings-contract.ts";
import { addFoodSearchQuery, NumbersForm, searchChoices } from "./add-food.tsx";
import { turnEntry } from "./agent-chat-api.ts";
import { api, type Session } from "./api.ts";
import { cardPendingRows } from "./card-confirm.ts";
import { usualFoodsQuery } from "./food-api.ts";
import { FoodChatView } from "./food-chat.tsx";
import { type CardRow, cardRow, rowServings } from "./food-chat-api.ts";
import {
  type CardDish,
  fixedKcal,
  ownRange,
  sentDish,
  shownRange,
  wholeRange,
} from "./food-chat-dish.ts";
import { GroceryBatchSection } from "./grocery-batch.tsx";
import { groceryBatchKey } from "./grocery-batch-api.ts";
import { RejectedEntries } from "./outbox-editor.tsx";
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
  StoredChatClient,
} from "./stored-chat-api.ts";
import { todayQuery } from "./today-api.ts";

type Props = {
  person: Session["user"];
  online: boolean;
  replay: OutboxReplay;
  records: QueueEntry[];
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

export function StoredChat({ person, online, replay, records }: Props) {
  const queryClient = useQueryClient();
  const [client] = useState(() => new StoredChatClient(person.id));
  const key = ["stored-chat", person.id] as const;
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState<Dirty>();
  const [manual, setManual] = useState<CardRow>();
  const [manualLogged, setManualLogged] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const finished = useRef<number | null>(null);
  const chat = useQuery({
    queryKey: key,
    initialData: () => client.cached(),
    enabled: online,
    queryFn: async () => {
      let snapshot = await client.read();
      if (
        client.hasPending() &&
        (!snapshot.turn || snapshot.turn.state === "finished")
      ) {
        try {
          await client.retry(snapshot.chat_id);
        } catch (error) {
          if (!(error instanceof ChatMessageRefused)) throw error;
          setDraft(error.text);
          setNotice("Message not sent");
        }
        snapshot = await client.read();
      }
      return snapshot;
    },
    refetchInterval: (query) =>
      (query.state.data?.turn?.state !== "finished" &&
        query.state.data?.turn !== null) ||
      client.hasPending()
        ? 3000
        : false,
    retry: false,
  });
  const settings = useQuery({
    queryKey: ["agent_settings", person.id],
    queryFn: async ({ signal }) =>
      agentSettingsView.parse(await api(agentSettingsPath, { signal })),
    enabled: online,
    retry: false,
  });
  const pantry = useQuery({
    queryKey: pantryKey(person.id),
    queryFn: ({ signal }) => readPantry(signal),
    enabled: online,
    retry: false,
  });
  const catalog = useQuery({
    queryKey: productsKey(person.id),
    queryFn: ({ signal }) => readProducts(signal),
    enabled:
      online && pantry.data !== undefined && pantry.data.state !== "disabled",
    retry: false,
  });
  const today = useQuery({ ...todayQuery(person.id), enabled: online });
  const usual = useQuery({ ...usualFoodsQuery(person.id), enabled: online });
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === "visible")
        void queryClient.invalidateQueries({
          queryKey: ["stored-chat", person.id],
        });
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [queryClient, person.id]);
  const snapshot = chat.data;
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
        setDraft(error.text);
        setNotice("Message not sent");
      } else setNotice("Couldn’t update chat");
      void refresh();
    },
  });
  if (!snapshot)
    return (
      <section className="pt-6">
        <h1>Chat</h1>
        {!online ? (
          <p>Chat unavailable offline</p>
        ) : chat.isError ? (
          <p>Couldn’t load chat</p>
        ) : null}
      </section>
    );
  const card = snapshot.card;
  const pending = cardPendingRows(records, person.id, snapshot.chat_id);
  const refused = records.filter(
    (entry) =>
      entry.kind === "card_confirm" &&
      entry.state === "rejected" &&
      entry.body.chat_id === snapshot.chat_id,
  );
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
    confirming:
      mutate.isPending || !!card?.read_only || (online && chat.isFetching),
  };
  const blocked = !!dirty || !!manual || !!card?.read_only;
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
    if (!(await replay.flushCardConfirm(person.id, snapshot.chat_id)))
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
  const confirm = (chosen: CardRow[]) => {
    if (!card || chosen.length === 0) return;
    const eatenAt = new Date().toISOString();
    mutate.mutate(async () => {
      const next = await saveDirty();
      if (!next.card) throw new Error("Food card missing");
      const chosenIds = new Set(chosen.map((row) => row.id));
      const savedRows = next.card.rows
        .filter((row) => chosenIds.has(row.id) && !row.logged)
        .map((row) => cardRow(row, row.id));
      if (!savedRows.length) throw new Error("Food rows missing");
      await replay.enqueueCardConfirm(
        {
          chat_id: next.chat_id,
          card_revision: next.card_revision,
          day: next.card.local_day,
          dish_key: next.card.dish_key,
          eaten_at: eatenAt,
          rows: savedRows.map((row) => ({
            id: row.id,
            name: row.dish?.dish || row.food?.name || row.words,
            kcal: rowCalories(row),
            dish: !!row.dish,
          })),
        },
        person,
      );
      setConfirmed((current) => [
        ...current,
        ...savedRows.map((row) => row.id),
      ]);
      setNotice("");
      if (online) void refresh();
    });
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
        const ranged = patch.low !== undefined || patch.high !== undefined;
        return {
          ...row,
          dish: {
            ...row.dish,
            ...(ranged && !ownRange(row.dish) ? wholeRange(row.dish) : {}),
            ...patch,
            typed: row.dish.typed || ranged,
            ...(ranged && { guess: false }),
          },
        };
      });
  };
  const unavailable =
    settings.data?.key_status === "reenter"
      ? "Enter the key again"
      : settings.data?.source === "none"
        ? "Set the address, model and key"
        : null;
  return (
    <section className="grid gap-4 pt-6 pb-6" aria-label="Chat">
      <h1>Chat</h1>
      {unavailable && (
        <p>
          {unavailable} in <Link to="/settings">Settings</Link>
        </p>
      )}
      {chat.isError && !(chat.error instanceof ChatMessageRefused) && (
        <p role="alert">Couldn’t refresh chat</p>
      )}
      {notice && <p role="alert">{notice}</p>}
      {refused.length > 0 && (
        <RejectedEntries entries={refused} replay={replay} units="metric" />
      )}
      {card?.read_only && <p>Food card expired</p>}
      <FoodChatView
        state={state}
        loggedRows={logged}
        online={online}
        sendDisabled={!!unavailable}
        formOpen={blocked}
        allowDirtyConfirm={!!dirty && online && !manual && !card?.read_only}
        search={{
          query: (term) => addFoodSearchQuery(person.id, term, online),
          choices: (found, term) =>
            searchChoices(found, usual.data ?? [], [], term),
        }}
        setDraft={setDraft}
        send={(text) =>
          mutate.mutate(async () => {
            await flush();
            await client.send(snapshot.chat_id, text, () => setDraft(""));
            await refresh();
          })
        }
        edit={(id, patch) => changeRow(id, (row) => ({ ...row, ...patch }))}
        editDish={editDish}
        pick={(id, food) =>
          changeRow(id, (row) => ({
            ...row,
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
        confirm={() => confirm(rows.filter((row) => !row.onHand))}
        logMeal={(id) => confirm(rows.filter((row) => row.id === id))}
        enterManually={setManual}
      />
      {dirty && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={!online || mutate.isPending}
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
        <NumbersForm
          key={manual.id}
          title="New food"
          initialName=""
          entryKey={manual.id}
          person={person}
          replay={replay}
          close={() => setManual(undefined)}
          done={() => {
            setManualLogged((current) => [...current, manual.id]);
            setManual(undefined);
          }}
        />
      )}
      {active && snapshot.turn && (
        <Button
          type="button"
          disabled={!online || mutate.isPending}
          onClick={() =>
            mutate.mutate(async () => {
              if (snapshot.turn)
                await client.stop(snapshot.chat_id, snapshot.turn.id);
              await refresh();
            })
          }
        >
          Stop
        </Button>
      )}
      {pantry.data && pantry.data.state !== "disabled" && (
        <GroceryBatchSection
          person={person.id}
          online={online}
          generation={
            pantry.data.state === "reset_required"
              ? null
              : pantry.data.generation
          }
          products={
            catalog.data?.state === "ready" &&
            catalog.data.generation === pantry.data.generation
              ? catalog.data.products
              : []
          }
        />
      )}
      {pantry.data?.state === "disabled" && (
        <section>
          <h2>Grocery batch</h2>
          <p>Pantry not set up</p>
        </section>
      )}
    </section>
  );
}
