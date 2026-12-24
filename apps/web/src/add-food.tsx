import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  type ReactNode,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiError, type Session } from "./api.ts";
import type { BarcodeScan } from "./barcode.ts";
import { BarcodeScanner } from "./barcode-scan.tsx";
import { EatingOutSwitch, useFoodChoiceTag } from "./eating-out.tsx";
import {
  attachFoodBarcode,
  enqueueFood,
  enqueueFoods,
  enqueueNumbers,
  type FoodChoice,
  type FoodMatch,
  foodMatchesQuery,
  lookupBarcode,
  matchingFoods,
  mergeChoices,
  savedUsualFoods,
  searchOnline,
  todayFoods,
  usualFoodsQuery,
} from "./food-api.ts";
import { FoodChatPanel } from "./food-chat.tsx";
import {
  foodChatFor,
  foodChatProbeQuery,
  savedFoodChatProbe,
} from "./food-chat-api.ts";
import {
  rememberFoodChoiceTags,
  useFoodChoiceTags,
} from "./food-choice-tags.ts";
import type { OutboxReplay } from "./outbox-replay.ts";
import { photoProbeQuery, savedPhotoProbe } from "./photo-api.ts";
import { PhotoMeal } from "./photo-meal.tsx";
import {
  Button,
  cn,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "./shared/ui/index.ts";
import {
  displayNumber,
  nutrients,
  refreshToday,
  todayQuery,
} from "./today-api.ts";

type Props = {
  person: Session["user"];
  replay: OutboxReplay;
  online: boolean;
};
type Nutrient = (typeof nutrients)[number];

const press =
  "transition-transform duration-(--motion-press) ease-move active:scale-[0.97]";
const panel =
  "pt-4 data-[state=active]:animate-[screen-enter_var(--motion-tab)_var(--motion-ease-enter)]";
const hint = "text-sm text-ink-2";

export function AddFood({ person, replay, online }: Props) {
  const [chat] = useState(() => foodChatFor(person.id));
  // An unconfirmed dish write is shown on return, whatever the connection.
  const [tab, setTab] = useState(() =>
    chat.state().dishWrite || (online && savedFoodChatProbe(person.id) === true)
      ? "chat"
      : "search",
  );
  /** The chat row the manual form was opened for. */
  const [manualRow, setManualRow] = useState<{ id: string; words: string }>();
  const card = useSyncExternalStore(chat.subscribe, chat.state, chat.state);
  // A row given a food, or gone, must not be logged again from the form.
  const rowSettled =
    manualRow !== undefined &&
    !card.rows.some((row) => row.id === manualRow.id && row.food === null);
  const [name, setName] = useState("");
  const [manual, setManual] = useState<string | null>(null);
  const [manualBarcode, setManualBarcode] = useState<string>();
  const [photoRequest, setPhotoRequest] = useState(0);
  const [logged, setLogged] = useState("");
  const term = name.trim();
  const client = useQueryClient();
  const today = useQuery({ ...todayQuery(person.id), enabled: online });
  const usual = useQuery({ ...usualFoodsQuery(person.id), enabled: online });
  const saved = useMemo(
    () => (online && !usual.isError ? null : savedUsualFoods(person.id)),
    [online, usual.isError, person.id],
  );
  const usualList = usual.data ?? saved;
  const savedSearch = useQuery(addFoodSearchQuery(person.id, term, online));
  const lookup = useMutation({
    mutationFn: async (name: string) => {
      const foods = await searchOnline(name);
      rememberFoodChoiceTags(client, person.id, foods);
      return foods;
    },
    retry: 0,
  });
  const barcode = useMutation({
    mutationFn: async (scan: BarcodeScan) => {
      const foods = await lookupBarcode(scan);
      rememberFoodChoiceTags(client, person.id, foods);
      return foods;
    },
    retry: 0,
  });
  const scan = barcode.variables;
  const probe = useQuery({ ...photoProbeQuery(person.id), enabled: online });
  const photo = (probe.data ?? savedPhotoProbe(person.id)) !== false;
  const chatProbe = useQuery({
    ...foodChatProbeQuery(person.id),
    enabled: online,
  });
  const chatting = (chatProbe.data ?? savedFoodChatProbe(person.id)) !== false;
  const shown =
    (!photo && tab === "photo") || (!chatting && tab === "chat")
      ? "search"
      : tab;
  const searched = lookup.variables === term ? lookup : undefined;
  const recent = todayFoods(today.data?.entries ?? []);
  const refreshTags = useFoodChoiceTags(person.id);
  const choices = searchChoices(
    savedSearch.data ?? [],
    usualList ?? [],
    searched?.data ?? [],
    term,
  );
  const savedSearchMissed =
    savedSearch.data?.length === 0 && choices.length === 0;
  const resetManual = () => {
    setManual(null);
    setManualBarcode(undefined);
    setManualRow(undefined);
  };
  const openManual = (initialName: string, barcode?: string) => {
    setManualRow(undefined);
    setManualBarcode(barcode);
    setManual(initialName);
  };
  const announceLogged = (message: string) => {
    resetManual();
    setLogged(message);
  };
  const onLogged = (food: string) => {
    announceLogged(`Logged ${food}`);
    setName("");
    lookup.reset();
    barcode.reset();
  };
  const rows = (foods: FoodChoice[], label: string) => (
    <FoodRows
      label={label}
      foods={foods.map(refreshTags)}
      person={person}
      replay={replay}
      onLogged={onLogged}
    />
  );
  return (
    <section aria-label="Add food" className="grid gap-4 pt-6 pb-6">
      <div className="page-head">
        <h1 className="text-(length:--step-3) font-semibold tracking-tight">
          Add food
        </h1>
      </div>
      <Tabs
        value={shown}
        onValueChange={(next) => {
          setTab(next);
          resetManual();
          setLogged("");
        }}
        className="gap-0"
      >
        <TabsList
          variant="line"
          className="w-full border-b border-border p-0 group-data-[orientation=horizontal]/tabs:h-auto"
        >
          {[
            ...(chatting ? ["Chat"] : []),
            "Search",
            "Scan",
            ...(photo ? ["Photo"] : []),
            "Quick add",
          ].map((title) => (
            <TabsTrigger
              key={title}
              value={title.toLowerCase().replace(" ", "-")}
              className="min-h-11 py-2.5 duration-(--motion-tab) group-data-[orientation=horizontal]/tabs:after:bottom-[-1px] after:duration-(--motion-tab)"
            >
              {title}
            </TabsTrigger>
          ))}
        </TabsList>
        {chatting && (
          <TabsContent
            value="chat"
            forceMount
            className={cn(panel, "data-[state=inactive]:hidden")}
          >
            <FoodChatPanel
              chat={chat}
              online={online}
              formOpen={manualRow !== undefined && !rowSettled}
              search={{
                query: (term) => addFoodSearchQuery(person.id, term, online),
                choices: (found, term) =>
                  searchChoices(found, usualList ?? [], [], term),
              }}
              log={(items) => enqueueFoods(replay, person, items)}
              logged={(names) =>
                announceLogged(
                  names.length === 1
                    ? `Logged ${names[0]}`
                    : `Logged ${names.length} foods`,
                )
              }
              mealLogged={(name) => {
                setLogged(`Logged ${name}`);
                void refreshToday(client, person.id);
              }}
              mealUnsure={() => void refreshToday(client, person.id)}
              enterManually={(row) => {
                // The words describe a portion, so they are not a food's name.
                openManual("");
                setManualRow(row);
              }}
            />
          </TabsContent>
        )}
        <TabsContent
          value="search"
          className={cn(panel, "gap-3 data-[state=active]:grid")}
        >
          <label htmlFor="food-search" className="text-sm font-medium">
            Saved food
          </label>
          <Input
            id="food-search"
            type="search"
            autoComplete="off"
            maxLength={200}
            placeholder="Search by name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setLogged("");
            }}
          />
          {term === "" ? (
            <UsualFoods
              state={
                online && usual.isError
                  ? "failed"
                  : usualList
                    ? "ready"
                    : !online
                      ? "offline"
                      : "loading"
              }
              foods={mergeChoices(usualList ?? [], recent)}
              rows={rows}
            />
          ) : (
            <>
              {!online && (
                <p className={hint}>Saved search unavailable offline</p>
              )}
              {savedSearch.isError && <p role="alert">Couldn’t search foods</p>}
              {savedSearch.isPending && online && <RowSkeleton />}
              {choices.length > 0 && rows(choices, "Matches")}
              {online && (
                <Button
                  type="button"
                  variant="ghost"
                  className={cn(
                    press,
                    "-mx-2 justify-self-start px-2 text-accent",
                  )}
                  disabled={
                    savedSearch.isLoading || (searched?.isPending ?? false)
                  }
                  onClick={() => lookup.mutate(term)}
                >
                  {searched?.isPending ? "Searching..." : "Search online"}
                </Button>
              )}
              {searched?.isError && <p role="alert">Couldn’t search online</p>}
              {searched?.data?.length === 0 && <OnlineMiss />}
              {(!online || savedSearch.isSuccess || savedSearch.isError) && (
                <Miss
                  text={savedSearchMissed && !searched ? "No match" : undefined}
                  enterManually={() => openManual(term)}
                />
              )}
            </>
          )}
        </TabsContent>
        <TabsContent
          value="scan"
          className={cn(panel, "gap-3 data-[state=active]:grid")}
        >
          <BarcodeScanner
            online={online}
            onEdit={(value) => {
              if (scan && value.trim() !== scan.value) {
                barcode.reset();
                resetManual();
              }
            }}
            onCode={(scan) => {
              resetManual();
              setLogged("");
              barcode.mutate(scan);
            }}
          />
          {barcode.isPending && <RowSkeleton />}
          {barcode.isError && (
            <>
              <p role="alert">Couldn’t look up barcode</p>
              <Miss text={undefined} enterManually={() => openManual("")} />
            </>
          )}
          {barcode.data?.length === 0 && scan && (
            <ScanMiss
              key={scan.value}
              scan={scan}
              person={person.id}
              online={online}
              photoAvailable={photo}
              onAttach={resetManual}
              attached={() => {
                resetManual();
                barcode.mutate(scan);
              }}
              takePhoto={() => {
                resetManual();
                setPhotoRequest((request) => request + 1);
                setTab("photo");
              }}
              createFood={() => openManual("", scan.value)}
            />
          )}
          {barcode.data &&
            barcode.data.length > 0 &&
            rows(barcode.data, "Barcode match")}
        </TabsContent>
        <TabsContent
          value="quick-add"
          forceMount
          className={cn(panel, "data-[state=inactive]:hidden")}
        >
          <QuickAdd
            person={person}
            replay={replay}
            done={() => announceLogged("Logged Quick add")}
          />
        </TabsContent>
        {photo && (
          <TabsContent
            value="photo"
            forceMount
            className={cn(panel, "data-[state=inactive]:hidden")}
          >
            <PhotoMeal
              key={photoRequest}
              person={person}
              online={online}
              active={shown === "photo"}
              startCamera={photoRequest > 0}
              onLogged={announceLogged}
              manualFallback={
                <Miss text={undefined} enterManually={() => openManual("")} />
              }
            />
          </TabsContent>
        )}
      </Tabs>
      {manual !== null && !rowSettled && (
        <NumbersForm
          key={manualRow?.id ?? manualBarcode ?? manual}
          barcode={manualBarcode}
          title="New food"
          initialName={manual}
          person={person}
          replay={replay}
          note={manualRow && `Logs one serving (${manualRow.words})`}
          close={manualRow && resetManual}
          done={(food) => {
            if (!manualRow) return onLogged(food);
            chat.queued(manualRow.id);
            announceLogged(`Logged ${food}`);
          }}
        />
      )}
      <output aria-live="polite" className={cn(hint, "min-h-5")}>
        {logged}
      </output>
      {!online && shown !== "photo" && shown !== "chat" && (
        <p className={hint}>Logs send when you reconnect.</p>
      )}
    </section>
  );
}

export function ScanMiss({
  scan,
  person,
  online,
  photoAvailable,
  onAttach,
  attached,
  takePhoto,
  createFood,
}: {
  scan: BarcodeScan;
  person: number;
  online: boolean;
  photoAvailable: boolean;
  onAttach: () => void;
  attached: () => void;
  takePhoto: () => void;
  createFood: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [term, setTerm] = useState("");
  const matches = useQuery(
    addFoodSearchQuery(person, term.trim(), online && picking),
  );
  const foods =
    matches.data?.filter((food) => food.reference.kind === "food") ?? [];
  const attach = useMutation({
    mutationFn: (foodId: number) => attachFoodBarcode(foodId, scan.value),
    onSuccess: attached,
    retry: 0,
  });
  return (
    <div className="grid gap-2">
      <p className={hint}>No exact match</p>
      <p className={hint}>Barcode {scan.value}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          disabled={!online || attach.isPending}
          aria-expanded={picking}
          onClick={() => setPicking(!picking)}
        >
          Pick saved food
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!online || !photoAvailable || attach.isPending}
          onClick={takePhoto}
        >
          Take label photo
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={attach.isPending}
          onClick={createFood}
        >
          Create new food
        </Button>
      </div>
      {picking && (
        <div className="grid gap-2">
          <Input
            type="search"
            aria-label="Search saved foods"
            placeholder="Search by name"
            maxLength={200}
            value={term}
            disabled={attach.isPending}
            onChange={(event) => {
              setTerm(event.target.value);
              attach.reset();
            }}
          />
          {matches.isError && <p role="alert">Couldn’t search foods</p>}
          {term.trim() && matches.isFetching && <RowSkeleton />}
          {matches.isSuccess && foods.length === 0 && (
            <p className={hint}>No saved foods found</p>
          )}
          {foods.map((food) => (
            <Button
              key={food.reference.id}
              type="button"
              variant="secondary"
              disabled={!online || attach.isPending}
              onClick={() => {
                onAttach();
                attach.mutate(food.reference.id);
              }}
            >
              Attach to {food.name}
            </Button>
          ))}
          {attach.isError && (
            <p role="alert">
              {attach.error instanceof ApiError &&
              attach.error.code === "barcode_already_attached"
                ? "Barcode belongs to another food"
                : "Couldn’t attach barcode"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function UsualFoods({
  state,
  foods,
  rows,
}: {
  state: "loading" | "failed" | "offline" | "ready";
  foods: FoodChoice[];
  rows: (foods: FoodChoice[], label: string) => ReactNode;
}) {
  return (
    <div className="grid gap-1 pt-2">
      <h2 className="m-0 text-(length:--step-1) font-semibold">Usual foods</h2>
      {state === "failed" && <p role="alert">Couldn’t load usual foods</p>}
      {foods.length > 0 ? (
        rows(foods, "Usual foods")
      ) : state === "loading" ? (
        <RowSkeleton />
      ) : state === "offline" ? (
        <p className={hint}>Unavailable offline</p>
      ) : (
        state === "ready" && (
          <p className={hint}>Foods you log often show here</p>
        )
      )}
    </div>
  );
}

function RowSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="h-[116px] motion-safe:animate-pulse rounded-(--radius) bg-bg-sunk"
    />
  );
}

function FoodRows({
  label,
  foods,
  ...row
}: {
  label: string;
  foods: FoodChoice[];
  person: Session["user"];
  replay: OutboxReplay;
  onLogged: (name: string) => void;
}) {
  return (
    <ul aria-label={label} className="m-0 grid list-none p-0">
      {foods.map((food) => (
        <FoodRow
          key={`${food.reference.kind}-${food.reference.id}-${food.servings ?? 1}`}
          food={food}
          {...row}
        />
      ))}
    </ul>
  );
}

function FoodRow({
  food,
  person,
  replay,
  onLogged,
}: {
  food: FoodChoice;
  person: Session["user"];
  replay: OutboxReplay;
  onLogged: (name: string) => void;
}) {
  const usualServings = String(food.servings ?? 1);
  const [servings, setServings] = useState(usualServings);
  const tag = useFoodChoiceTag(food);
  const log = useMutation({
    networkMode: "always",
    mutationFn: () => enqueueFood(replay, person, food, servings, tag.override),
    onSuccess: () => {
      setServings(usualServings);
      tag.setSelected(undefined);
      onLogged(food.name);
    },
  });
  const id = `servings-${food.reference.kind}-${food.reference.id}`;
  const details = [
    food.brand,
    food.serving,
    food.kcal === null ? (
      "Unknown kcal"
    ) : (
      <span
        key="kcal"
        className="numeric"
      >{`${displayNumber(food.kcal)} kcal`}</span>
    ),
    food.protein_g === null ? (
      "Unknown protein"
    ) : (
      <Fragment key="protein">
        <span className="numeric">{`${displayNumber(food.protein_g)} g`}</span>{" "}
        protein
      </Fragment>
    ),
  ].filter((part) => part !== null);
  return (
    <li className="grid gap-2 border-b border-border py-3 last:border-b-0">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <strong className="block font-medium">{food.name}</strong>
        <p className={cn(hint, "m-0 mt-1")}>
          {details.map((part, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: parts are fixed in order
            <Fragment key={index}>
              {index > 0 && " / "}
              {part}
            </Fragment>
          ))}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={id} className={hint}>
          Servings
        </label>
        <Input
          id={id}
          type="number"
          min="0.01"
          step="any"
          inputMode="decimal"
          required
          className="numeric w-20 text-center"
          value={servings}
          onChange={(event) => setServings(event.target.value)}
        />
        <Button
          type="button"
          variant="secondary"
          aria-label={`Log ${food.name}`}
          className={cn(press, "ml-auto min-w-20")}
          disabled={log.isPending}
          onClick={() => log.mutate()}
        >
          Log
        </Button>
      </div>
      <EatingOutSwitch
        checked={tag.checked}
        eligible={food.can_tag_eating_out === true}
        disabled={log.isPending}
        onChange={tag.setSelected}
      />
      {log.isError && <p role="alert">Couldn’t log food</p>}
    </li>
  );
}

export function addFoodSearchQuery(
  person: number,
  term: string,
  online: boolean,
) {
  return { ...foodMatchesQuery(person, term), enabled: online && term !== "" };
}

export function searchChoices(
  saved: FoodMatch[],
  usual: FoodChoice[],
  online: FoodChoice[],
  term: string,
) {
  const savedChoices = saved.map((food) => {
    const sameReference = (candidate: FoodChoice) =>
      candidate.reference.kind === food.reference.kind &&
      candidate.reference.id === food.reference.id;
    const usualChoice = usual.find(sameReference);
    const onlineChoice = online.find(sameReference);
    return {
      ...usualChoice,
      ...food,
      ...onlineChoice,
      serving:
        onlineChoice?.serving ?? food.serving ?? usualChoice?.serving ?? null,
      kcal: onlineChoice?.kcal ?? food.kcal ?? usualChoice?.kcal ?? null,
      protein_g:
        onlineChoice?.protein_g ??
        food.protein_g ??
        usualChoice?.protein_g ??
        null,
    };
  });
  return mergeChoices(savedChoices, matchingFoods(usual, term), online);
}

export function OnlineMiss({ enterManually }: { enterManually?: () => void }) {
  return <Miss text="No exact match" enterManually={enterManually} />;
}

function Miss({
  text,
  enterManually,
}: {
  text: string | undefined;
  enterManually?: () => void;
}) {
  return (
    <p className={cn(hint, "m-0 flex items-center gap-2")}>
      {text}{" "}
      {enterManually && (
        <Button
          type="button"
          variant="link"
          className={cn(press, "px-1")}
          onClick={enterManually}
        >
          Enter manually
        </Button>
      )}
    </p>
  );
}

const fieldNames: Record<Nutrient, [string, string]> = {
  kcal: ["Calories", "kcal"],
  protein_g: ["Protein", "g"],
  carbs_g: ["Carbs", "g"],
  fat_g: ["Fat", "g"],
  fiber_g: ["Fiber", "g"],
};

export function QuickAdd(props: {
  person: Session["user"];
  replay: OutboxReplay;
  done: () => void;
}) {
  return <NumbersForm title="Quick add" required={["kcal"]} {...props} />;
}

function NumbersForm({
  title,
  initialName,
  barcode,
  note,
  close,
  required = [],
  person,
  replay,
  done,
}: {
  title: string;
  initialName?: string;
  barcode?: string | undefined;
  note?: string | undefined;
  close?: (() => void) | undefined;
  required?: Nutrient[];
  person: Session["user"];
  replay: OutboxReplay;
  done: (saved: string) => void;
}) {
  const empty = () => Object.fromEntries(nutrients.map((key) => [key, ""]));
  const [name, setName] = useState(initialName ?? "");
  const [servingAmount, setServingAmount] = useState("1");
  const [servingUnit, setServingUnit] = useState("");
  const [values, setValues] = useState<Record<string, string>>(empty);
  const [eatingOut, setEatingOut] = useState(false);
  const [postedMenu, setPostedMenu] = useState(false);
  const hasKcal = Boolean(values.kcal?.trim()) && Number(values.kcal) >= 0;
  const newFood = initialName !== undefined;
  const save = useMutation({
    networkMode: "always",
    mutationFn: () =>
      enqueueNumbers(
        replay,
        person,
        newFood ? name : title,
        values,
        required,
        eatingOut,
        hasKcal && postedMenu,
        newFood
          ? {
              serving_size: Number(servingAmount),
              serving_unit: servingUnit.trim(),
              ...(barcode === undefined ? {} : { barcode }),
            }
          : undefined,
      ),
    onSuccess: () => {
      setValues(empty());
      setEatingOut(false);
      setPostedMenu(false);
      done(newFood ? name.trim() : title);
    },
  });
  const prefix = title.toLowerCase().replace(" ", "-");
  return (
    <form
      aria-label={title}
      className="block max-w-none rounded-(--radius) border border-border bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <fieldset
        disabled={save.isPending}
        className="m-0 grid gap-3 border-0 p-0"
      >
        {newFood && (
          <>
            <legend className="mb-3 p-0 text-(length:--step-2) font-semibold">
              {title}
            </legend>
            {barcode && <p className={hint}>Barcode {barcode}</p>}
            {note && <p className={hint}>{note}</p>}
            <label
              htmlFor={`${prefix}-name`}
              className="grid gap-1.5 text-sm font-medium"
            >
              Name
              <Input
                id={`${prefix}-name`}
                required
                maxLength={200}
                placeholder="Brand and name, e.g. Example Oat Milk"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label
                htmlFor={`${prefix}-amount`}
                className="grid gap-1.5 text-sm font-medium"
              >
                Serving amount
                <Input
                  id={`${prefix}-amount`}
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min="0"
                  required
                  value={servingAmount}
                  onChange={(event) => setServingAmount(event.target.value)}
                />
              </label>
              <label
                htmlFor={`${prefix}-unit`}
                className="grid gap-1.5 text-sm font-medium"
              >
                Serving unit
                <Input
                  id={`${prefix}-unit`}
                  required
                  maxLength={200}
                  placeholder="e.g. bottle"
                  value={servingUnit}
                  onChange={(event) => setServingUnit(event.target.value)}
                />
              </label>
            </div>
          </>
        )}
        {!newFood && (
          <>
            <EatingOutSwitch
              checked={eatingOut}
              eligible
              onChange={setEatingOut}
            />
            <label
              className={cn(
                "flex items-center gap-2 text-sm",
                !hasKcal && "invisible",
              )}
            >
              <input
                type="checkbox"
                data-slot="checkbox"
                className="size-4 shrink-0 accent-accent"
                checked={hasKcal && postedMenu}
                onChange={(event) => setPostedMenu(event.target.checked)}
              />
              Posted menu kcal
            </label>
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          {nutrients.map((key) => {
            const [label, unit] = fieldNames[key];
            const needed = required.includes(key);
            return (
              <label
                key={key}
                htmlFor={`${prefix}-${key}`}
                className={cn(
                  "grid gap-1.5 text-sm font-medium",
                  key === "kcal" && "col-span-2",
                )}
              >
                <span>
                  {label}{" "}
                  <em className="text-xs font-normal not-italic text-ink-2">
                    ({unit}, {needed ? "required" : "optional"})
                  </em>
                </span>
                <Input
                  id={`${prefix}-${key}`}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  required={needed}
                  className="numeric"
                  value={values[key]}
                  onChange={(event) => {
                    const value = event.target.value;
                    setValues({ ...values, [key]: value });
                    if (key === "kcal" && value === "") setPostedMenu(false);
                  }}
                />
              </label>
            );
          })}
        </div>
        <Button type="submit" size="lg" className={cn(press, "mt-2 w-full")}>
          {newFood ? "Save and log" : "Log food"}
        </Button>
        {close && (
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
        )}
      </fieldset>
      {save.isError && (
        <p role="alert">
          {newFood ? "Couldn’t save and log food" : "Couldn’t log food"}
        </p>
      )}
    </form>
  );
}
