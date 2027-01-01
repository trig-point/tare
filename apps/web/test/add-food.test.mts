import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  Children,
  createElement,
  isValidElement,
  type ReactNode,
  useState,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { upsertSourceFood } from "../../../packages/engine/src/queries/upsert-source-food.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import {
  addFoodSearchQuery,
  enqueueFood,
  enqueueNumbers,
  type FoodChoice,
  lookupBarcode,
  matchingFoods,
  mergeChoices,
  savedUsualFoods,
  searchOnline,
  todayFoods,
  usualFoodsQuery,
} from "../src/food-api.ts";
import { OutboxReplay } from "../src/outbox-replay.ts";
import { openOutboxStore } from "../src/outbox-store.ts";
import { type Intake, todayKey, todayQuery } from "../src/today-api.ts";
import "fake-indexeddb/auto";
import { test } from "./support.mts";
import "./tsx.mts";

const { AddFood, QuickAdd, searchChoices } = await import(
  "../src/add-food.tsx"
);
const { ScanMiss } = await import("../src/scan-miss.tsx");
const onlineFood = {
  source_food_id: 7,
  source: "usda" as const,
  source_key: "100",
  name: "Example rolled oats",
  brand: "Example Mill",
  barcode: null,
  serving_size: 40,
  serving_unit: "g",
  kcal: 150,
  protein_g: 5,
  carbs_g: 27,
  fat_g: 3,
  fiber_g: 4,
  provenance: "label" as const,
  fetched_at: "2026-11-01T12:00:00.000Z",
};
function stubSearch(
  context: TestContext,
  result: "match" | "ambiguous" | "no_match",
) {
  const paths: string[] = [];
  context.mock.method(globalThis, "fetch", async (path: string) => {
    paths.push(path);
    return Response.json({
      result,
      foods: result === "no_match" ? [] : [onlineFood],
      sources: { usda: "ok", off: "not_called" },
    });
  });
  return paths;
}

test("typed Add food search requests saved matches and ranks them first", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const name = "Example Meadow Protein Shake";
  database
    .prepare(
      "INSERT INTO foods (user_id, name, kcal, protein_g, provenance) VALUES (?, ?, 210, 30, 'label')",
    )
    .run(admin.user.id, name);
  const fetcher = context.mock.method(globalThis, "fetch", admin.request);
  const client = new QueryClient();
  const online = {
    ...exampleChoice,
    reference: { kind: "source_food" as const, id: 1 },
  };
  for (const term of ["meadow", "protein shake", "Protein Shake meadow"]) {
    const saved = await client.fetchQuery(
      addFoodSearchQuery(admin.user.id, term, true),
    );
    const choices = searchChoices(saved, [], [online], term);
    assert.deepEqual(
      choices.map((food) => food.name),
      [name, online.name],
    );
    assert.deepEqual([choices[0]?.kcal, choices[0]?.protein_g], [210, 30]);
    assert.equal(
      searchChoices(
        saved,
        [{ ...exampleChoice, name, servings: 2 }],
        [online],
        term,
      )[0]?.servings,
      2,
    );
  }
  const cached = {
    ...online,
    source: "off" as const,
    kcal: 90,
    protein_g: 2,
    serving: "25 g",
  };
  const [refreshed] = searchChoices([cached], [], [online], online.name);
  assert.deepEqual(
    [refreshed?.kcal, refreshed?.protein_g, refreshed?.serving],
    [online.kcal, online.protein_g, online.serving],
  );
  assert.deepEqual(
    fetcher.mock.calls.map(({ arguments: [path] }) => path),
    Array(3).fill("/api/foods/search"),
  );
});

test("search online calls once and offers only exact matches", async (context) => {
  const paths = stubSearch(context, "match");
  const foods = await searchOnline(" Example rolled oats ");
  assert.deepEqual(paths, ["/api/lookup/search"]);
  assert.deepEqual(
    foods.map((food) => [food.reference, food.serving]),
    [[{ kind: "source_food", id: 7 }, "40 g"]],
  );
  for (const result of ["ambiguous", "no_match"] as const) {
    stubSearch(context, result);
    assert.deepEqual(await searchOnline("Example rolled oats"), []);
  }
  context.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(searchOnline("Example rolled oats"));
  const [online] = foods;
  assert.ok(online);
  const other = {
    ...online,
    reference: { kind: "source_food" as const, id: 8 },
  };
  assert.deepEqual(mergeChoices([online], [{ ...online }]), [online]);
  assert.deepEqual(mergeChoices([online], [other]), [online, other]);
});

test("quick add stores an estimated entry", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const store = await openOutboxStore({ name: `food-${crypto.randomUUID()}` });
  const replay = new OutboxReplay({
    store,
    online: () => false,
    channel: null,
    events: null,
  });
  context.after(async () => {
    await replay.close();
    store.close();
  });
  const owner = setup.admin.user;
  await store.cacheSession(0, { user: owner, mode: "fallback" });
  for (const values of [
    { kcal: "", protein_g: "" },
    { kcal: "-1" },
    { kcal: " ", protein_g: "30" },
  ] as Record<string, string>[])
    await assert.rejects(
      enqueueNumbers(replay, owner, "Quick add", values, ["kcal"]),
    );
  await enqueueNumbers(
    replay,
    owner,
    "Quick add",
    { kcal: "320", protein_g: "" },
    ["kcal"],
  );
  const [entry] = await store.entries(owner.id);
  assert.ok(entry);
  const response = await setup.admin.request("/api/intake", {
    method: "POST",
    body: JSON.stringify(entry.body),
  });
  assert.equal(response.status, 201);
  const { entry: stored } = await response.json();
  assert.deepEqual(
    [stored.name, stored.kcal, stored.protein_g, stored.provenance],
    ["Quick add", 320, null, "estimated"],
  );
  const rowId = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt++)
    await enqueueNumbers(
      replay,
      owner,
      "Example food",
      { kcal: "100" },
      [],
      false,
      false,
      { serving_size: 1, serving_unit: "piece" },
      rowId,
    );
  const queued = await store.entries(owner.id);
  assert.equal(queued.length, 2);
  assert.equal(queued[1]?.client_id, rowId);
});

test("a matched food logs by reference with servings", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const { source_food_id: _id, ...row } = onlineFood;
  const seeded = upsertSourceFood(setup.database, row);
  assert.ok(seeded);
  const store = await openOutboxStore({ name: `food-${crypto.randomUUID()}` });
  const replay = new OutboxReplay({
    store,
    online: () => false,
    channel: null,
    events: null,
  });
  context.after(async () => {
    await replay.close();
    store.close();
  });
  const owner = setup.admin.user;
  await store.cacheSession(0, { user: owner, mode: "fallback" });
  const food: FoodChoice = {
    reference: { kind: "source_food", id: seeded.id },
    name: row.name,
    brand: row.brand,
    serving: "40 g",
    kcal: row.kcal,
    protein_g: row.protein_g,
  };
  for (const servings of ["", "0", "-1", "abc"])
    await assert.rejects(enqueueFood(replay, owner, food, servings));
  await enqueueFood(
    replay,
    owner,
    { ...food, eating_out_default: true, can_tag_eating_out: true },
    "0.5",
    false,
  );
  const [entry] = await store.entries(owner.id);
  assert.ok(entry);
  assert.equal(entry.body.eating_out, false);
  const response = await setup.admin.request("/api/intake", {
    method: "POST",
    body: JSON.stringify(entry.body),
  });
  assert.equal(response.status, 201);
  const { entry: stored } = await response.json();
  assert.deepEqual([stored.source_food_id, stored.servings], [seeded.id, 0.5]);
});

function entry(id: number, fields: Partial<Intake>): Intake {
  return {
    id,
    client_id: `entry-${id}`,
    name: `Example food ${id}`,
    food_id: null,
    source_food_id: null,
    servings: 1,
    eaten_at: `2026-11-01T0${id}:00:00.000Z`,
    provenance: "label",
    source: null,
    eating_out: false,
    kcal_low: null,
    kcal_high: null,
    kcal: 200,
    protein_g: 10,
    carbs_g: null,
    fat_g: null,
    fiber_g: null,
    ...fields,
  };
}

test("today's foods list each food once, newest first, per serving", () => {
  const foods = todayFoods([
    entry(1, { food_id: 5, servings: 1 }),
    entry(2, { name: "Quick add", servings: null }),
    entry(3, { source_food_id: 9, servings: 2, kcal: 300, protein_g: null }),
    entry(4, { food_id: 5, name: "Example oats", servings: 0.5, kcal: 90 }),
    // A linked one-off entry is newest but never stands in for the food.
    entry(5, { food_id: 5, name: "Edited one-off", servings: null }),
  ]);
  assert.deepEqual(
    foods.map((food) => [food.reference, food.name, food.kcal, food.protein_g]),
    [
      [{ kind: "food", id: 5 }, "Example oats", 180, 20],
      [{ kind: "source_food", id: 9 }, "Example food 3", 150, null],
    ],
  );
  assert.deepEqual(todayFoods([]), []);
});

test("usual foods load, stay on the device and rank first while typing", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    admin.request(path, init),
  );
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
  });
  context.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  assert.equal(savedUsualFoods(admin.user.id), null);
  assert.deepEqual(
    await new QueryClient().fetchQuery(usualFoodsQuery(admin.user.id)),
    [],
  );
  assert.deepEqual(savedUsualFoods(admin.user.id), []);
  const usual = [
    { ...exampleChoice, name: "Example rye toast", servings: 2 },
    { ...exampleChoice, reference: { kind: "food" as const, id: 2 } },
  ];
  stored.set(`tare:usual-foods:${admin.user.id}`, JSON.stringify(usual));
  assert.deepEqual(savedUsualFoods(admin.user.id), usual);
  stored.set(`tare:usual-foods:${admin.user.id}`, "{");
  assert.equal(savedUsualFoods(admin.user.id), null);
  const catalog = {
    ...exampleChoice,
    reference: { kind: "source_food" as const, id: 3 },
  };
  assert.deepEqual(
    mergeChoices(matchingFoods(usual, " RYE "), [catalog]).map(
      (food) => food.name,
    ),
    ["Example rye toast", catalog.name],
  );
  assert.deepEqual(matchingFoods(usual, " "), []);
});

const exampleChoice: FoodChoice = {
  reference: { kind: "food", id: 1 },
  name: "Example oats",
  brand: null,
  serving: "40 g",
  kcal: 150,
  protein_g: 5,
};

async function renderAddFood(
  person: { id: number; username: string },
  client: QueryClient,
) {
  const routeTree = createRootRoute({
    component: () =>
      createElement(AddFood, {
        person,
        replay: {} as OutboxReplay,
        online: true,
      }),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RouterProvider, { router }),
    ),
  );
}

test("add food opens on Search with usual foods before typing", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, init: RequestInit) => {
      if (path === "/api/foods/usual")
        return Response.json({
          foods: [
            {
              ...exampleChoice,
              reference: { kind: "food", id: 5 },
              serving: null,
              usual_servings: 1.5,
              eating_out_default: true,
              can_tag_eating_out: true,
            },
          ],
        });
      const response = await admin.request(path, init);
      assert.equal(response.status, 200);
      return Response.json({
        ...(await response.json()),
        entries: [
          entry(1, {
            food_id: 5,
            name: "Example oats",
            food_choice: {
              eating_out_default: false,
              can_tag_eating_out: false,
            },
          }),
          entry(2, { food_id: 6, kcal: null }),
        ].map((food) => ({ ...food, eating_out: 0 })),
      });
    },
  );
  const client = new QueryClient();
  await client.fetchQuery(usualFoodsQuery(admin.user.id));
  await client.fetchQuery(todayQuery(admin.user.id));
  const html = await renderAddFood(admin.user, client);
  const oatsRow = html
    .split("</li>")
    .find((row) => row.includes('id="servings-food-5"'));
  assert.match(oatsRow ?? "", /<button[^>]*aria-checked="false" disabled=""/);
  const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(
    (match) => match[1],
  );
  assert.deepEqual(tabs, ["Search", "Scan", "Photo", "Quick add"]);
  assert.match(html, />Open chat<\/button>/);
  assert.match(html, /id="servings-food-5"[^>]*value="1.5"/);
  assert.equal(html.match(/id="servings-food-5"/g)?.length, 1);
  assert.match(html, /aria-label="Log Example oats"/);
  assert.match(html, /Unknown kcal/);
  assert.match(
    html,
    /data-state="inactive"[^>]*data-\[state=inactive\]:hidden[^>]*><form aria-label="Quick add"/,
  );
  const failed = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  });
  failed
    .getQueryCache()
    .build(failed, { queryKey: usualFoodsQuery(admin.user.id).queryKey })
    .setState({ status: "error", error: new Error("Unavailable") });
  failed.setQueryData(
    todayKey(admin.user.id),
    client.getQueryData(todayKey(admin.user.id)),
  );
  const failedHtml = await renderAddFood(admin.user, failed);
  assert.match(failedHtml, /role="alert">Couldn’t load usual foods/);
  assert.match(failedHtml, /id="servings-food-6"/);
  for (const [usual, shown] of [
    [[exampleChoice], /id="servings-food-1"[^>]*value="1"/],
    [[], /Foods you log often show here/],
  ] as const) {
    const morning = new QueryClient();
    morning.setQueryData(usualFoodsQuery(admin.user.id).queryKey, usual);
    assert.match(await renderAddFood(admin.user, morning), shown);
  }
});

test("quick add requires calories only", () => {
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(QuickAdd, {
        person: { id: 1, username: "example" },
        replay: {} as OutboxReplay,
        done: () => {},
      }),
    ),
  );
  const requiredFields = [
    ...html.matchAll(/<input[^>]*id="quick-add-(\w+)"[^>]*>/g),
  ]
    .filter((match) => / required=""/.test(match[0]))
    .map((match) => match[1]);
  assert.deepEqual(requiredFields, ["kcal"]);
  assert.match(html, /Fiber.*\(g, optional\)/);
});

test("add food looks up the value from a formatted scan", async (context) => {
  stubSearch(context, "match");
  const fetcher = context.mock.method(globalThis, "fetch", globalThis.fetch);
  await lookupBarcode({ value: "2001234567893", format: "ean_13" });
  const [path, options] = fetcher.mock.calls[0]?.arguments ?? [];
  assert.equal(path, "/api/lookup/barcode");
  assert.deepEqual(JSON.parse(String(options?.body)), {
    barcode: "2001234567893",
  });
});

test("new food queues offline and replays as a searchable serving", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const store = await openOutboxStore({
    name: `new-food-${crypto.randomUUID()}`,
  });
  let online = false;
  const replay = new OutboxReplay({
    store,
    online: () => online,
    channel: null,
    events: null,
  });
  context.after(async () => {
    await replay.close();
    store.close();
  });
  await store.cacheSession(0, { user: admin.user, mode: "fallback" });
  const name = "Example Oat Milk";
  await enqueueNumbers(
    replay,
    admin.user,
    name,
    { protein_g: "4" },
    [],
    false,
    false,
    {
      serving_size: 30,
      serving_unit: "g",
    },
  );
  await replay.wake();
  assert.equal((await store.entries(admin.user.id)).length, 1);
  online = true;
  await replay.wake();
  assert.deepEqual(await store.entries(admin.user.id), []);

  const matches = await new QueryClient().fetchQuery(
    addFoodSearchQuery(admin.user.id, "oat", true),
  );
  assert.deepEqual(
    matches.map((food) => [food.name, food.serving, food.kcal, food.protein_g]),
    [[name, "30 g", null, 4]],
  );
  assert.deepEqual(
    database
      .prepare("SELECT provenance, source FROM foods WHERE id = ?")
      .get(matches[0]?.reference.id),
    { provenance: "label", source: "Package label" },
  );
  const logs = database
    .prepare<[number], { food_id: number | null; servings: number | null }>(
      "SELECT food_id, servings FROM intake_entries WHERE user_id = ?",
    )
    .all(admin.user.id);
  assert.deepEqual(
    logs.map(({ food_id, servings }) => [food_id, servings]),
    [[matches[0]?.reference.id, 1]],
  );
});

test("a scan miss offers a saved food, label photo and new food", () => {
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(ScanMiss, {
        scan: { value: "2001234567893", format: "ean_13" },
        person: 1,
        online: true,
        photoAvailable: true,
        onAttach: () => {},
        attached: () => {},
        takePhoto: () => {},
        createFood: () => {},
      }),
    ),
  );
  assert.match(html, /No exact match/);
  for (const action of [
    "Pick saved food",
    "Take label photo",
    "Create new food",
  ])
    assert.match(html, new RegExp(`<button[^>]*>${action}</button>`));
});

test("barcode lookup makes a saved match loggable by its food id", async (context) => {
  context.mock.method(globalThis, "fetch", async () =>
    Response.json({
      result: "match",
      foods: [
        {
          food_id: 12,
          name: "Example drink",
          brand: null,
          serving_size: 1,
          serving_unit: "bottle",
          kcal: 120,
          protein_g: null,
        },
        onlineFood,
      ],
    }),
  );
  const choices = await lookupBarcode({
    value: "2001234567893",
    format: "ean_13",
  });
  assert.deepEqual(
    choices.map((food) => food.reference),
    [
      { kind: "food", id: 12 },
      { kind: "source_food", id: 7 },
    ],
  );
});

async function scanFlow(context: TestContext) {
  const addFoodUrl = new URL(
    "../src/add-food.tsx#scan-flow.tsx",
    import.meta.url,
  );
  const queryUrl = import.meta.resolve("@tanstack/react-query");
  const stubKey = "tareScanFlowMutation";
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const hooks = registerHooks({
    resolve(specifier, resolution, next) {
      if (
        resolution.parentURL === addFoodUrl.href &&
        specifier === "@tanstack/react-query"
      ) {
        const source = `export { useQuery, useQueryClient } from "${queryUrl}";
          export function useMutation() { return globalThis.${stubKey}(); }`;
        return {
          url: `data:text/javascript,${encodeURIComponent(source)}`,
          shortCircuit: true,
        };
      }
      return next(specifier, resolution);
    },
  });
  context.after(() => {
    hooks.deregister();
    delete globals[stubKey];
  });
  const { AddFood: ScanFlow } = await import(addFoodUrl.href);

  type FlowProps = {
    children?: ReactNode;
    manualFallback?: ReactNode;
    enterManually?: () => void;
    createFood?: () => void;
    takePhoto?: () => void;
    barcode?: string;
    onChange?: (event: { target: { value: string } }) => void;
  };
  function find(tree: ReactNode, name: string): FlowProps | undefined {
    if (!isValidElement<FlowProps>(tree)) return undefined;
    if (typeof tree.type === "function" && tree.type.name === name)
      return tree.props;
    return Children.toArray(tree.props.children)
      .map((child) => find(child, name))
      .find(Boolean);
  }

  function renderFlow(value: string) {
    const [previous, setPrevious] = useState(value);
    let mutation = 0;
    globals[stubKey] = () =>
      ++mutation === 2 && previous !== ""
        ? {
            variables: { value: previous, format: "ean_13" },
            data: [],
            reset: () => setPrevious(""),
          }
        : {};
    return ScanFlow({
      person: { id: 1, username: "example" },
      replay: {} as OutboxReplay,
      online: true,
    });
  }
  return { renderFlow, find };
}

test("opening manual entry from a label photo clears the prior scan barcode", async (context) => {
  const value = "2001234567893";
  const { renderFlow, find } = await scanFlow(context);
  let stage = 0;
  function Driver() {
    const tree = renderFlow(value);
    switch (stage++) {
      case 0:
        find(tree, "ScanMiss")?.createFood?.();
        break;
      case 1:
        assert.equal(find(tree, "NumbersForm")?.barcode, value);
        find(tree, "ScanMiss")?.takePhoto?.();
        break;
      case 2:
        find(
          find(tree, "PhotoMeal")?.manualFallback,
          "Miss",
        )?.enterManually?.();
        break;
      case 3:
        assert.ok(
          find(tree, "NumbersForm"),
          "photo fallback opens the new-food form",
        );
        assert.equal(find(tree, "NumbersForm")?.barcode, undefined);
        break;
    }
    return null;
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Driver),
    ),
  );
  assert.equal(stage, 4);
});

test("scan miss actions identify the exact barcode they use", () => {
  const value = "2001234567893";
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(ScanMiss, {
        scan: { value, format: "ean_13" },
        person: 1,
        online: true,
        photoAvailable: true,
        onAttach: () => {},
        attached: () => {},
        takePhoto: () => {},
        createFood: () => {},
      }),
    ),
  );
  assert.match(html, /Barcode 2001234567893/);
});

test("editing the scanner field hides the previous miss actions and closes the scanned food form", async (context) => {
  const { renderFlow, find } = await scanFlow(context);
  const { BarcodeScanner, ScannerPanel } = await import(
    "../src/barcode-scan.tsx"
  );
  let stage = 0;
  function Driver() {
    const tree = renderFlow("2001234567893");
    const scanner = find(tree, "BarcodeScanner");
    assert.ok(scanner);
    const panel = BarcodeScanner(
      scanner as Parameters<typeof BarcodeScanner>[0],
    );
    const field = find(ScannerPanel(panel.props), "Input");
    assert.ok(field?.onChange);
    if (stage++ === 0) {
      assert.ok(
        find(tree, "ScanMiss"),
        "the submitted barcode has miss actions",
      );
      find(tree, "ScanMiss")?.createFood?.();
    } else if (stage === 2) {
      assert.equal(find(tree, "NumbersForm")?.barcode, "2001234567893");
      field.onChange({ target: { value: "0299123456782" } });
    } else {
      assert.equal(
        find(tree, "ScanMiss"),
        undefined,
        "the edited barcode has no miss actions",
      );
      assert.equal(
        find(tree, "NumbersForm"),
        undefined,
        "the old barcode form closes",
      );
    }
    return null;
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Driver),
    ),
  );
  assert.equal(stage, 3);
});
