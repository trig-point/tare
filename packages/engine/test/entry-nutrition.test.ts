import assert from "node:assert/strict";
import { rejection } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
const askPath = "/api/questions/entry-nutrition";
const answerPath = "/api/questions/answer";
const label = {
  kcal: 200,
  protein_g: 12,
  carbs_g: 20,
  fat_g: 5,
  source: "Label",
};

test("entry questions refuse foreign and complete entries and fill missing kcal", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  const logged = await admin.request(
    "/api/intake",
    post({
      client_id: "example",
      name: "Example stew",
      protein_g: 9,
      kcal_low: 80,
      kcal_high: 100,
    }),
  );
  assert.equal(logged.status, 201);
  const { entry } = await logged.json();
  const request = post({ entry_id: entry.id });
  await rejection(await member.request(askPath, request), 404, "not_found");
  const question = await admin.request(askPath, request);
  assert.equal(question.status, 201);
  const { id } = await question.json();
  const answer = await admin.request(answerPath, post({ id, answer: label }));
  assert.equal(answer.status, 200);
  await rejection(
    await admin.request(askPath, request),
    409,
    "nutrition_complete",
  );
  const read = await admin.request(`/api/intake/${entry.id}`, {
    method: "PATCH",
    body: JSON.stringify({ portion_note: "Example serving" }),
  });
  assert.equal(read.status, 200);
  assert.partialDeepStrictEqual((await read.json()).entry, {
    kcal: 200,
    protein_g: 9,
    carbs_g: 20,
    fat_g: 5,
    kcal_low: null,
    kcal_high: null,
  });
});

for (const [scenario, originalKcal, changedKcal] of [
  ["whole-meal kcal cleared", 100, null],
  ["portion gains kcal", null, 100],
  ["entry replaced", 100, undefined],
  ["entry completed", 100, 100],
] as const) {
  test(`answer after ${scenario}`, async (context) => {
    const { admin } = await twoUsers(context, "fallback");
    const log = async (client_id: string) =>
      (
        await (
          await admin.request(
            "/api/intake",
            post({
              client_id,
              name: "Example stew",
              kcal: originalKcal,
              protein_g: 6,
            }),
          )
        ).json()
      ).entry.id;
    const entryId = await log("original");
    const ask = () => admin.request(askPath, post({ entry_id: entryId }));
    const { id } = await (await ask()).json();
    const entryPath = `/api/intake/${entryId}`;
    const patch = (body: object) =>
      admin.request(entryPath, { ...post(body), method: "PATCH" });
    if (changedKcal === undefined) {
      assert.equal(
        (await admin.request(entryPath, { method: "DELETE" })).status,
        200,
      );
      assert.equal(await log("replacement"), entryId);
    } else {
      const changes =
        scenario === "entry completed" ? { carbs_g: 7, fat_g: 3 } : {};
      assert.equal(
        (await patch({ kcal: changedKcal, ...changes })).status,
        200,
      );
    }
    const answer = await admin.request(answerPath, post({ id, answer: label }));
    if (scenario === "entry completed") {
      assert.equal(answer.status, 200);
      const { entry } = await (await patch({ portion_note: "Serving" })).json();
      assert.partialDeepStrictEqual(entry, {
        kcal: 100,
        protein_g: 6,
        carbs_g: 7,
        fat_g: 3,
        provenance: "estimated",
      });
    } else {
      await rejection(answer, 409, "order_superseded");
      const reopened = await ask();
      assert.equal(reopened.status, 201);
      assert.notEqual((await reopened.json()).id, id);
      await rejection(
        await admin.request(answerPath, post({ id, answer: label })),
        409,
        "already_answered",
      );
    }
  });
}
