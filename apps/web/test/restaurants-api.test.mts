import assert from "node:assert/strict";
import {
  facts,
  importer,
  item,
  menu,
  option,
} from "../../../packages/engine/test/support/menu.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { readRestaurantCatalog } from "../src/restaurants-api.ts";
import { test } from "./support.mts";

test("the catalog module parses the real operation's response", async (context) => {
  const setup = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", setup.admin.request);
  const guess = facts(500, 30, {
    provenance: "estimated",
    kcal_low: 420,
    kcal_high: 560,
  });
  await importer(setup)([
    menu([item("Wrap", [option("", 900, guess)])], "Example Grill", {
      home: 1.5,
    }),
  ]);
  const catalog = await readRestaurantCatalog(new AbortController().signal);
  assert.deepEqual(
    catalog.rows.map((found) => [found.item, found.kcal_high, found.label]),
    [["Wrap", 560, "Estimate, worth testing"]],
  );
});
