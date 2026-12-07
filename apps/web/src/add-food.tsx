import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { api, type Session } from "./api.ts";
import type { BarcodeScan } from "./barcode.ts";
import { BarcodeScanner } from "./barcode-scan.tsx";
import { EatingOutSwitch, useFoodChoiceTag } from "./eating-out.tsx";
import {
  enqueueFood,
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
import { displayNumber, nutrients, todayQuery } from "./today-api.ts";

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
  const [tab, setTab] = useState("search");
  const [name, setName] = useState("");
  const [manual, setManual] = useState<string | null>(null);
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
  const probe = useQuery({ ...photoProbeQuery(person.id), enabled: online });
  const photo = (probe.data ?? savedPhotoProbe(person.id)) !== false;
  const shown = !photo && tab === "photo" ? "search" : tab;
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
  const onLogged = (food: string) => {
    setLogged(`Logged ${food}`);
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
          setManual(null);
          setLogged("");
        }}
        className="gap-0"
      >
        <TabsList
          variant="line"
          className="w-full border-b border-border p-0 group-data-[orientation=horizontal]/tabs:h-auto"
        >
          {["Search", "Scan", ...(photo ? ["Photo"] : []), "Quick add"].map(
            (title) => (
              <TabsTrigger
                key={title}
                value={title.toLowerCase().replace(" ", "-")}
                className="min-h-11 py-2.5 duration-(--motion-tab) group-data-[orientation=horizontal]/tabs:after:bottom-[-1px] after:duration-(--motion-tab)"
              >
                {title}
              </TabsTrigger>
            ),
          )}
        </TabsList>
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
              {choices.length === 0 &&
                (!online || savedSearch.isSuccess || savedSearch.isError) &&
                !searched?.isPending && (
                  <Miss
                    text={
                      savedSearchMissed && !searched ? "No match" : undefined
                    }
                    enterManually={() => setManual(term)}
                  />
                )}
            </>
          )}
        </TabsContent>
        <TabsContent
          value="scan"
          className={cn(panel, "gap-3 data-[state=active]:grid")}
        >
          <BarcodeScanner online={online} onCode={barcode.mutate} />
          {barcode.isPending && <RowSkeleton />}
          {barcode.isError && (
            <>
              <p role="alert">Couldn’t look up barcode</p>
              <Miss text={undefined} enterManually={() => setManual("")} />
            </>
          )}
          {barcode.data?.length === 0 && (
            <OnlineMiss enterManually={() => setManual("")} />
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
            done={() => setLogged("Logged Quick add")}
          />
        </TabsContent>
        {photo && (
          <TabsContent
            value="photo"
            forceMount
            className={cn(panel, "data-[state=inactive]:hidden")}
          >
            <PhotoMeal
              person={person}
              online={online}
              active={shown === "photo"}
              onLogged={setLogged}
              manualFallback={
                <Miss text={undefined} enterManually={() => setManual("")} />
              }
            />
          </TabsContent>
        )}
      </Tabs>
      {manual !== null && (
        <NumbersForm
          key={manual}
          title="New food"
          initialName={manual}
          online={online}
          required={["kcal"]}
          person={person}
          replay={replay}
          done={(saved) => {
            setManual(null);
            void client.invalidateQueries({
              queryKey: ["search_foods", person.id],
            });
            onLogged(saved);
          }}
        />
      )}
      <output aria-live="polite" className={cn(hint, "min-h-5")}>
        {logged}
      </output>
      {!online && shown !== "photo" && (
        <p className={hint}>Logs send when you reconnect.</p>
      )}
    </section>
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

const createdFood = z.object({
  food: z.object({ id: z.number().int().positive(), name: z.string() }),
});

type NewFood = Partial<Record<Nutrient, number>> & {
  name: string;
  serving_unit: string;
};

export async function saveNewFood(
  replay: OutboxReplay,
  person: Session["user"],
  draft: NewFood,
  mutationId: string,
) {
  const { food } = createdFood.parse(
    await api("/api/foods", {
      method: "POST",
      body: JSON.stringify({
        ...draft,
        serving_size: 1,
        provenance: "estimated",
        mutation_id: mutationId,
      }),
    }),
  );
  await replay.enqueue("intake", { food_id: food.id, servings: 1 }, person);
  return food.name;
}

function NumbersForm({
  title,
  initialName,
  online = true,
  required = [],
  person,
  replay,
  done,
}: {
  title: string;
  initialName?: string;
  online?: boolean;
  required?: Nutrient[];
  person: Session["user"];
  replay: OutboxReplay;
  done: (saved: string) => void;
}) {
  const empty = () => Object.fromEntries(nutrients.map((key) => [key, ""]));
  const [name, setName] = useState(initialName ?? "");
  const [serving, setServing] = useState("");
  const attempt = useRef<{ body: string; id: string }>(null);
  const [values, setValues] = useState<Record<string, string>>(empty);
  const [eatingOut, setEatingOut] = useState(false);
  const [postedMenu, setPostedMenu] = useState(false);
  const hasKcal = Boolean(values.kcal?.trim()) && Number(values.kcal) >= 0;
  const newFood = initialName !== undefined;
  const save = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!newFood) {
        await enqueueNumbers(
          replay,
          person,
          title,
          values,
          required,
          eatingOut,
          hasKcal && postedMenu,
        );
        return title;
      }
      if (!online || !name.trim() || !serving.trim() || !hasKcal)
        throw new Error("Invalid food");
      const amounts = Object.fromEntries(
        nutrients
          .filter((key) => values[key]?.trim())
          .map((key) => [key, Number(values[key])]),
      );
      if (
        Object.values(amounts).some(
          (value) => !Number.isFinite(value) || value < 0,
        )
      )
        throw new Error("Invalid nutrition");
      const draft = {
        name: name.trim(),
        serving_unit: serving.trim(),
        ...amounts,
      };
      const body = JSON.stringify(draft);
      if (attempt.current?.body !== body)
        attempt.current = { body, id: crypto.randomUUID() };
      return saveNewFood(replay, person, draft, attempt.current.id);
    },
    onSuccess: (saved) => {
      setValues(empty());
      setEatingOut(false);
      setPostedMenu(false);
      done(saved.trim());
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
            <label
              htmlFor={`${prefix}-name`}
              className="grid gap-1.5 text-sm font-medium"
            >
              Name
              <Input
                id={`${prefix}-name`}
                required
                placeholder="Brand and name, e.g. Example Oat Milk"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label
              htmlFor={`${prefix}-serving`}
              className="grid gap-1.5 text-sm font-medium"
            >
              Serving description
              <Input
                id={`${prefix}-serving`}
                required
                placeholder="e.g. slice (40 g)"
                value={serving}
                onChange={(event) => setServing(event.target.value)}
              />
            </label>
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
        <Button
          type="submit"
          size="lg"
          className={cn(press, "mt-2 w-full")}
          disabled={newFood && !online}
        >
          {newFood ? "Save and log" : "Log food"}
        </Button>
      </fieldset>
      {newFood && !online && <p className={hint}>Needs a connection</p>}
      {save.isError && (
        <p role="alert">
          {newFood ? "Couldn’t save and log food" : "Couldn’t log food"}
        </p>
      )}
    </form>
  );
}
