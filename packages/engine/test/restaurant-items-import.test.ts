import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const published = { kcal: 500, provenance: "published", source_note: "menu" };

function menu(items: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    source: "example-source",
    source_id: "diner",
    name: "Example Diner",
    distances: [],
    complete: true,
    items,
    ...overrides,
  };
}
function item(source_id: string, variants: unknown[] = [], name = source_id) {
  return { source_id, name, variants };
}

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  const send = async (
    batch: unknown,
    status = 200,
    person = setup.admin,
    at?: string,
  ) => {
    if (at) setup.setNow(at);
    const response = await person.request("/api/restaurant-items/import", {
      method: "POST",
      body: JSON.stringify(batch),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  };
  const rows = (sql: string, ...params: unknown[]) =>
    setup.database.prepare(sql).all(...params) as Record<string, unknown>[];
  const gone = (user_id = setup.admin.user.id) =>
    rows(
      "SELECT source_id, gone_at FROM restaurant_items WHERE user_id = ? ORDER BY source_id",
      user_id,
    );
  return { ...setup, send, rows, gone };
}

test("re-importing updates rows and keeps price and nutrition apart", async (context) => {
  const { send, rows } = await fixture(context);
  const first = await send(
    {
      restaurants: [
        menu(
          [
            {
              ...item("bowl", [
                { variant: "", price_cents: 900, nutrition: published },
                { variant: "large", nutrition: { ...published, kcal: 700 } },
              ]),
              description: "Rice",
              category: "Bowls",
            },
          ],
          {
            distances: [
              { place: "home", miles: 1.2 },
              { place: "office", miles: 3.4 },
            ],
          },
        ),
      ],
    },
    200,
    undefined,
    "2026-01-01T00:00:00.000Z",
  );
  assert.equal(first.nutrition_saved, 2);
  await send(
    {
      restaurants: [
        menu(
          [
            item(
              "bowl",
              [
                { variant: "", price_cents: 1000 },
                { variant: "large", price_cents: 1200 },
              ],
              "Example Bowl",
            ),
          ],
          {
            name: "Example Diner Two",
            distances: [{ place: "home", miles: 1.5 }],
          },
        ),
      ],
    },
    200,
    undefined,
    "2026-01-02T00:00:00.000Z",
  );
  assert.deepEqual(rows("SELECT name FROM restaurants"), [
    { name: "Example Diner Two" },
  ]);
  assert.deepEqual(
    rows(
      "SELECT name, description, category, first_seen, last_seen FROM restaurant_items",
    ),
    [
      {
        name: "Example Bowl",
        description: "Rice",
        category: "Bowls",
        first_seen: "2026-01-01T00:00:00.000Z",
        last_seen: "2026-01-02T00:00:00.000Z",
      },
    ],
  );
  assert.deepEqual(
    rows(
      "SELECT variant, price_cents, kcal FROM restaurant_item_variants ORDER BY variant",
    ),
    [
      { variant: "", price_cents: 1000, kcal: 500 },
      { variant: "large", price_cents: 1200, kcal: 700 },
    ],
  );
  assert.deepEqual(
    rows("SELECT place, miles FROM restaurant_distances ORDER BY place"),
    [
      { place: "home", miles: 1.5 },
      { place: "office", miles: 3.4 },
    ],
  );
});

test("a complete menu marks missing items gone and a partial menu marks none", async (context) => {
  const { send, rows, gone, setNow } = await fixture(context);
  const batch = (names: string[], complete = true) => ({
    restaurants: [
      menu(
        names.map((name) =>
          item(name, [{ variant: "", nutrition: published }]),
        ),
        { complete },
      ),
    ],
  });
  setNow("2026-01-01T00:00:00.000Z");
  await send(batch(["a", "b", "c"]));
  setNow("2026-01-02T00:00:00.000Z");
  const dropped = await send(batch(["a", "c"]));
  assert.equal(dropped.items_gone, 1);
  assert.deepEqual(gone(), [
    { source_id: "a", gone_at: null },
    { source_id: "b", gone_at: "2026-01-02T00:00:00.000Z" },
    { source_id: "c", gone_at: null },
  ]);
  assert.equal(rows("SELECT * FROM restaurant_item_variants").length, 3);
  setNow("2026-01-03T00:00:00.000Z");
  const repeat = await send(batch(["a", "c"]));
  assert.equal(repeat.items_gone, 0);
  assert.equal(gone()[1]?.gone_at, "2026-01-02T00:00:00.000Z");
  const partial = await send(batch(["a"], false));
  assert.equal(partial.items_gone, 0);
  assert.equal(gone()[2]?.gone_at, null);
  await send(batch(["a", "b", "c"]));
  assert.ok(gone().every((row) => row.gone_at === null));
  assert.equal(rows("SELECT * FROM restaurant_item_variants").length, 3);
  const sizes = (names: string[], complete: boolean) => ({
    restaurants: [
      menu(
        [
          item(
            "a",
            names.map((variant) => ({ variant, nutrition: published })),
          ),
        ],
        { complete },
      ),
    ],
  });
  const large = () =>
    rows(
      "SELECT gone_at, kcal FROM restaurant_item_variants WHERE variant = 'large'",
    );
  await send(sizes(["", "large"], false));
  setNow("2026-01-05T00:00:00.000Z");
  await send(sizes([""], true));
  assert.deepEqual(large(), [
    { gone_at: "2026-01-05T00:00:00.000Z", kcal: 500 },
  ]);
  assert.equal(
    rows("SELECT gone_at FROM restaurant_item_variants WHERE variant = ''")[0]
      ?.gone_at,
    null,
  );
  await send(sizes(["large"], false));
  assert.deepEqual(large(), [{ gone_at: null, kcal: 500 }]);
});

test("a malformed batch saves nothing and names the problem", async (context) => {
  const { send, rows } = await fixture(context);
  const blank = { ...published, source_note: " " };
  for (const [bad, path] of [
    [item("bad", [], "  "), "items\\.0\\.name"],
    [
      item("bad", [{ variant: "", nutrition: blank }]),
      "items\\.0\\.variants\\.0\\.nutrition\\.source_note",
    ],
  ] as const) {
    const body = await send(
      {
        restaurants: [
          menu([item("good")]),
          menu([bad], { source_id: "other" }),
        ],
      },
      400,
    );
    assert.equal(body.error.code, "invalid_batch");
    assert.match(
      body.error.issues[0],
      new RegExp(`^restaurants\\.1\\.${path}: `),
    );
  }
  for (const table of ["restaurants", "restaurant_items"])
    assert.deepEqual(rows(`SELECT * FROM ${table}`), []);
});

test("a lower provenance is skipped and counted, never replacing a higher one", async (context) => {
  const { send, rows } = await fixture(context);
  const write = (variants: unknown[]) =>
    send({ restaurants: [menu([item("bowl", variants)])] });
  const stored = () =>
    rows(
      "SELECT variant, kcal, provenance FROM restaurant_item_variants ORDER BY variant",
    );
  await write([{ variant: "", nutrition: published }]);
  const downgrade = await write([
    {
      variant: "",
      nutrition: { ...published, kcal: 300, provenance: "estimated" },
    },
    {
      variant: "small",
      nutrition: { ...published, kcal: 200, provenance: "estimated" },
    },
  ]);
  assert.equal(downgrade.nutrition_skipped, 1);
  assert.equal(downgrade.nutrition_saved, 1);
  assert.deepEqual(stored(), [
    { variant: "", kcal: 500, provenance: "published" },
    { variant: "small", kcal: 200, provenance: "estimated" },
  ]);
  await write([
    {
      variant: "",
      nutrition: { ...published, kcal: 450, provenance: "measured" },
    },
  ]);
  assert.deepEqual(stored()[0], {
    variant: "",
    kcal: 450,
    provenance: "measured",
  });
});

test("each user keeps a separate catalog under the same source keys", async (context) => {
  const { send, rows, gone, admin, member } = await fixture(context);
  const batch = (items: unknown[]) => ({ restaurants: [menu(items)] });
  await send(batch([item("bowl")]));
  await send(batch([item("bowl")]), 200, member);
  assert.equal(rows("SELECT * FROM restaurants").length, 2);
  await send(batch([]), 200, member);
  assert.equal(gone(admin.user.id)[0]?.gone_at, null);
  assert.notEqual(gone(member.user.id)[0]?.gone_at, null);
});

test("an unauthenticated import is rejected", async (context) => {
  const { app, rows } = await fixture(context);
  const response = await app.request("/api/restaurant-items/import", {
    method: "POST",
    headers: { "X-Requested-With": "XMLHttpRequest" },
    body: JSON.stringify({ restaurants: [menu([item("bowl")])] }),
  });
  assert.equal(response.status, 401);
  assert.deepEqual(rows("SELECT * FROM restaurants"), []);
});
