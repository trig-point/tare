import assert from "node:assert/strict";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { readRestaurantCatalog } from "../src/restaurants-api.ts";
import { test } from "./support.mts";

test("the catalog module parses the real operation's response", async (context) => {
  const setup = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", setup.admin.request);
  const nutrition = {
    kcal: 500,
    kcal_low: 420,
    kcal_high: 560,
    protein_g: 30,
    provenance: "estimated",
    source_note: "guess",
  };
  const imported = await setup.admin.request("/api/restaurant-items/import", {
    method: "POST",
    body: JSON.stringify({
      restaurants: [
        {
          source: "example-source",
          source_id: "grill",
          name: "Example Grill",
          distances: [{ place: "home", miles: 1.5 }],
          complete: true,
          items: [
            {
              source_id: "wrap",
              name: "Wrap",
              variants: [{ variant: "", price_cents: 900, nutrition }],
            },
          ],
        },
      ],
    }),
  });
  assert.equal(imported.status, 200);
  const catalog = await readRestaurantCatalog(new AbortController().signal);
  assert.deepEqual(
    catalog.rows.map((found) => [found.item, found.kcal_high, found.label]),
    [["Wrap", 560, "Estimate, worth testing"]],
  );
  assert.deepEqual(
    catalog.distances.map(({ place, miles }) => [place, miles]),
    [["home", 1.5]],
  );
});
