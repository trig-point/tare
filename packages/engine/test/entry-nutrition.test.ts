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
  const { id, entryId, answer } = await entryQuestion(admin, "example", null, {
    kcal_low: 80,
    kcal_high: 100,
  });
  const request = post({ entry_id: entryId });
  await rejection(await member.request(askPath, request), 404, "not_found");
  assert.equal((await answer(id)).status, 200);
  await rejection(
    await admin.request(askPath, request),
    409,
    "nutrition_complete",
  );
  const read = await admin.request("/api/days/2026-01-01");
  assert.partialDeepStrictEqual((await read.json()).entries[0], {
    kcal: 200,
    protein_g: 6,
    kcal_low: null,
    kcal_high: null,
    // The entry links its saved food and still takes the one-off label path.
    provenance: "label",
    food_id: 1,
  });
});

test("entry questions track all calorie state transitions", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const states = { missing: null, zero: 0, positive: 100 };
  for (const [from, initial] of Object.entries(states)) {
    for (const [to, kcal] of Object.entries(states)) {
      const scenario = `${from} to ${to}`;
      const { ask, patch, answer, id } = await entryQuestion(
        admin,
        scenario,
        initial,
      );
      assert.equal((await patch({ kcal })).status, 200, scenario);
      const result = await answer(id);
      if (from === to) {
        assert.equal(result.status, 200, scenario);
        const { entry } = await (
          await patch({ portion_note: "Serving" })
        ).json();
        assert.equal(entry.carbs_g, to === "positive" ? 10 : 20, scenario);
      } else {
        await rejection(result, 409, "order_superseded");
        const fresh = await ask();
        assert.ok(fresh.status === 201 && fresh.id !== id, scenario);
      }
    }
  }
});

test("re-ask closes a stale question with a null answer", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const { ask, patch, answer, id } = await entryQuestion(admin, "re-ask", null);
  assert.equal((await patch({ kcal: 0 })).status, 200);
  const replacement = await ask();
  assert.equal(replacement.status, 201);
  assert.notEqual(replacement.id, id);
  await rejection(await answer(id), 409, "already_answered");
  assert.deepEqual(
    database.prepare("SELECT answer FROM questions WHERE id = ?").get(id),
    { answer: null },
  );
  const { questions } = await (await admin.request("/api/questions")).json();
  assert.partialDeepStrictEqual(questions[0], {
    id: replacement.id,
    answer_schema: { calorie_state: "zero" },
  });
});

test("entry answers preserve completed rows and close deleted or replaced rows", async (context) => {
  const { admin, setNow } = await twoUsers(context, "fallback");
  const complete = await entryQuestion(admin, "completed", 100);
  await complete.patch({ carbs_g: 7, fat_g: 3 });
  assert.equal((await complete.answer(complete.id)).status, 200);
  const { entry } = await (
    await complete.patch({ portion_note: "Serving" })
  ).json();
  assert.partialDeepStrictEqual(entry, {
    kcal: 100,
    protein_g: 6,
    carbs_g: 7,
    fat_g: 3,
    provenance: "estimated",
  });

  // A restaurant's label numbers stay a menu after an answer fills the macros.
  const restaurant = { restaurant: "Example diner", provenance: "label" };
  const menu = await entryQuestion(admin, "menu", 100, {
    ...restaurant,
    source: "Example menu",
  });
  assert.equal((await menu.answer(menu.id)).status, 200);
  const answered = await (await menu.patch({ portion_note: "Serving" })).json();
  assert.deepEqual(
    [answered.entry.kcal_basis, answered.entry.eating_out],
    ["menu", 1],
  );

  for (const clientId of ["deleted", "replaced"]) {
    const pending = await entryQuestion(admin, clientId, 100);
    assert.equal(
      (await admin.request(pending.path, { method: "DELETE" })).status,
      200,
    );
    if (clientId === "replaced") {
      setNow("2026-01-01T00:00:01.000Z");
      assert.equal((await pending.log()).id, pending.entryId);
    }
    await rejection(await pending.answer(pending.id), 409, "order_superseded");
  }
});

test("label numbers keep a restaurant one-off on the menu", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const posted = { restaurant: "Example diner", kcal_basis: "menu" };
  const answered = await entryQuestion(admin, "answered", 100, posted);
  const edited = await entryQuestion(admin, "edited", 100, posted);
  const kept = { kcal_basis: "menu", provenance: "label", eating_out: 1 };
  const read = async (response: Promise<Response>) =>
    (await (await response).json()).entry;
  const claim = { kcal_basis: "menu", provenance: "label", source: "Menu" };
  const patched = await read(edited.patch({ kcal: 250, ...claim }));
  assert.partialDeepStrictEqual(patched, { ...kept, kcal: 250 });
  assert.equal((await answered.answer(answered.id)).status, 200);
  const after = await read(answered.patch({ portion_note: "Bowl" }));
  const typed = { kcal: 200, protein_g: 12, carbs_g: 20, fat_g: 5 };
  assert.partialDeepStrictEqual(after, { ...kept, ...typed });
});

test("label numbers leave servings, estimates, label and other bases alone", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const read = async (response: Promise<Response>) =>
    (await (await response).json()).entry;
  const send = (path: string, method: string, body: object) =>
    admin.request(path, { ...post(body), method });
  const log = (client_id: string, body: object) =>
    read(send("/api/intake", "POST", { client_id, ...body }));
  const claim = { provenance: "label", source: "Menu" };
  const stew = { name: "Example stew", kcal: 100, protein_g: 6 };
  const diner = { ...stew, restaurant: "Example diner", ...claim };
  const { food_id } = await log("menu", diner);
  const answered = async (entryId: number) => {
    const asked = await send(askPath, "POST", { entry_id: entryId });
    const { id } = await asked.json();
    const body = { id, answer: label };
    assert.equal((await send(answerPath, "POST", body)).status, 200);
    const note = { portion_note: "Bowl" };
    return read(send(`/api/intake/${entryId}`, "PATCH", note));
  };
  for (const amount of [{}, { amount_estimated: true }]) {
    const served = { food_id, servings: 3, ...amount };
    const entry = await log(`served-${Object.keys(amount)}`, served);
    assert.partialDeepStrictEqual(await answered(entry.id), {
      kcal: 300,
      carbs_g: 30,
      provenance: entry.provenance,
    });
  }
  // Reusing the saved menu food without a restaurant keeps a label basis.
  const reused = await log("reused", { ...stew, ...claim });
  assert.partialDeepStrictEqual(await answered(reused.id), {
    kcal: 100,
    carbs_g: 10,
    kcal_basis: "label",
  });
  const plain = { ...stew, name: "Example soup", restaurant: "Example diner" };
  const other = await log("other", plain);
  const macros = { protein_g: 9, ...claim };
  assert.partialDeepStrictEqual(
    await read(send(`/api/intake/${other.id}`, "PATCH", macros)),
    { kcal_basis: "label", eating_out: 0 },
  );
});

async function entryQuestion(
  admin: Awaited<ReturnType<typeof twoUsers>>["admin"],
  client_id: string,
  kcal: number | null,
  bounds = {},
) {
  const log = async () => {
    const response = await admin.request(
      "/api/intake",
      post({ client_id, name: "Example stew", kcal, protein_g: 6, ...bounds }),
    );
    return (await response.json()).entry;
  };
  const { id: entryId } = await log();
  const path = `/api/intake/${entryId}`;
  const ask = async () => {
    const response = await admin.request(askPath, post({ entry_id: entryId }));
    return { ...(await response.json()), status: response.status };
  };
  return {
    ...(await ask()),
    entryId,
    path,
    log,
    ask,
    patch: (body: object) =>
      admin.request(path, { ...post(body), method: "PATCH" }),
    answer: (id: number) =>
      admin.request(answerPath, post({ id, answer: label })),
  };
}
