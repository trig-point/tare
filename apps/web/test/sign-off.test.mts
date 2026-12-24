import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { importFiles } from "../../../packages/engine/src/import/files.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import {
  dayKey,
  nextUnsignedDay,
  readDay,
  readUnsignedDays,
  signOffDay,
  signOffValues,
  skipDay,
} from "../src/days-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { DayReview, toggledRating, UnsignedDays } = await import(
  "../src/sign-off.tsx"
);
const signal = new AbortController().signal;
const fixtureTimezone = "Asia/Kolkata";
const blank = { hunger: "", fullness: "", notes: "" };
const unsigned = async () =>
  (await readUnsignedDays(signal)).map((entry) => entry.day);

async function engine(context: TestContext) {
  const setup = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", setup.admin.request);
  const eat = async (day: string, name: string, extra = {}) => {
    const response = await fetch("/api/intake", {
      method: "POST",
      body: JSON.stringify({
        client_id: `example-${day}-${name}`,
        name,
        kcal: 400,
        protein_g: 20,
        eaten_at: `${day}T06:00:00.000Z`,
        ...extra,
      }),
    });
    assert.ok(response.ok);
    return ((await response.json()) as { entry: { id: number } }).entry.id;
  };
  return { setup, person: setup.admin.user.id, eat };
}

async function review(person: number, day: string, next: string | null) {
  const client = new QueryClient();
  client.setQueryData(dayKey(person, day), await readDay(day, signal));
  const node: ReactElement = createElement(DayReview, {
    person,
    day,
    timezone: fixtureTimezone,
    online: true,
    next,
    open: () => {},
    close: () => {},
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, node),
  );
}

test("sign-off from the screen records the time and shows the complete marker", async (context) => {
  const { person, eat } = await engine(context);
  await eat("2025-12-30", "Example soup");
  const before = await review(person, "2025-12-30", null);
  assert.match(before, /Example soup/);
  assert.match(before, /Not signed off/);
  assert.match(before, /Tuesday, December 30/);
  assert.match(before, /type="submit"[^>]*>Sign off<\/button>/);
  assert.equal(before.match(/name="sign-off-hunger"/g)?.length, 5);
  const values = signOffValues(await readDay("2025-12-30", signal));
  await signOffDay("2025-12-30", values, {
    ...values,
    hunger: "3",
    fullness: "4",
    notes: "Example note",
  });
  const day = await readDay("2025-12-30", signal);
  assert.equal(day.signed_off_at, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(
    [day.hunger, day.fullness, day.notes],
    [3, 4, "Example note"],
  );
  const after = await review(person, "2025-12-30", null);
  const shown = new Date("2026-01-01T00:00:00.000Z").toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: fixtureTimezone,
  });
  assert.ok(
    after.includes(
      `Complete <time dateTime="2026-01-01T00:00:00.000Z">${shown}</time>`,
    ),
  );
  assert.doesNotMatch(after, />Sign off<\/button>/);
  assert.doesNotMatch(after, /\d to \d/);
});

test("a day with a range shows the day and row ranges on the sign-off", async (context) => {
  const { person, eat } = await engine(context);
  await eat("2025-12-30", "Example soup");
  const bounds = { kcal: 330, kcal_low: 300.5, kcal_high: 360 };
  await eat("2025-12-30", "Example platter", bounds);
  const html = await review(person, "2025-12-30", null);
  assert.match(html, />300\.5 to 360 kcal</);
  assert.match(html, />600\.5 to 860 kcal</);
});

test("unsigned days are listed and reviewed in turn", async (context) => {
  const { person, eat } = await engine(context);
  assert.match(
    renderToStaticMarkup(
      createElement(UnsignedDays, {
        days: await readUnsignedDays(signal),
        failed: false,
        online: true,
        open: () => {},
        skip: () => {},
        skipping: false,
      }),
    ),
    /No past days to review/,
  );
  for (const day of ["2025-12-28", "2025-12-29", "2025-12-30"])
    await eat(day, "Example rice");
  await eat("2026-01-01", "Example toast");
  const days = await readUnsignedDays(signal);
  assert.deepEqual(
    days.map((entry) => entry.day),
    ["2025-12-30", "2025-12-29", "2025-12-28"],
  );
  const list = renderToStaticMarkup(
    createElement(UnsignedDays, {
      days,
      failed: false,
      online: true,
      open: () => {},
      skip: () => {},
      skipping: false,
    }),
  );
  assert.equal(list.match(/aria-label="Review 2025-12-\d\d"/g)?.length, 3);
  assert.equal(list.match(/aria-label="Skip 2025-12-\d\d"/g)?.length, 3);
  const next = nextUnsignedDay(days, "2025-12-30");
  assert.equal(next, "2025-12-29");
  assert.match(await review(person, "2025-12-30", next), /Next day/);
  const [first] = days;
  assert.ok(first);
  await signOffDay("2025-12-30", signOffValues(first), signOffValues(first));
  const remaining = await readUnsignedDays(signal);
  assert.deepEqual(
    remaining.map((entry) => entry.day),
    ["2025-12-29", "2025-12-28"],
  );
  assert.equal(nextUnsignedDay(remaining, "2025-12-29"), "2025-12-28");
  const last = nextUnsignedDay(remaining, "2025-12-28");
  assert.equal(last, null);
  assert.doesNotMatch(await review(person, "2025-12-28", last), /Next day/);
  assert.deepEqual(await skipDay("2025-12-28"), { skipped: true });
  assert.deepEqual(
    (await readUnsignedDays(signal)).map((entry) => entry.day),
    ["2025-12-29"],
  );
});

test("imported days are listed until signed off", async (context) => {
  const { setup } = await engine(context);
  const folder = await mkdtemp(join(tmpdir(), "tare-sign-off-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "days.jsonl");
  await writeFile(
    file,
    `${JSON.stringify({ day: "2025-12-20", hunger: 2 })}\n`,
  );
  await importFiles(setup.database, setup.admin.user.username, { days: file });
  assert.deepEqual(await unsigned(), ["2025-12-20"]);
  await signOffDay("2025-12-20", blank, blank);
  assert.deepEqual(await unsigned(), []);
});

test("an intake change clears the sign-off and returns the day to the list", async (context) => {
  const { person, eat } = await engine(context);
  const id = await eat("2025-12-30", "Example stew");
  await signOffDay("2025-12-30", blank, blank);
  assert.deepEqual(await unsigned(), []);
  const response = await fetch(`/api/intake/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ kcal: 450 }),
  });
  assert.ok(response.ok);
  assert.deepEqual(await unsigned(), ["2025-12-30"]);
  assert.equal((await readDay("2025-12-30", signal)).signed_off_at, null);
  assert.match(await review(person, "2025-12-30", null), /Not signed off/);
});

test("sign-off keeps a note added after the form opened", async (context) => {
  const { eat } = await engine(context);
  await eat("2025-12-30", "Example salad");
  const seeded = signOffValues(await readDay("2025-12-30", signal));
  const note = await fetch("/api/days/note", {
    method: "POST",
    body: JSON.stringify({ day: "2025-12-30", note: "Example agent note" }),
  });
  assert.ok(note.ok);
  await signOffDay("2025-12-30", seeded, seeded);
  assert.match(
    (await readDay("2025-12-30", signal)).notes ?? "",
    /Example agent note/,
  );
});

test("a day with an unknown entry reads Unknown and keeps stored ratings", async () => {
  const client = new QueryClient();
  const unknown = { total: null, complete: false, known_subtotal: 0 };
  client.setQueryData(dayKey(1, "2025-12-30"), {
    day: "2025-12-30",
    signed_off_at: null,
    hunger: 2,
    fullness: null,
    notes: "Example note",
    entries: [
      {
        id: 1,
        client_id: "example-cake",
        name: "Example cake",
        food_id: null,
        source_food_id: null,
        servings: 1,
        eaten_at: "2025-12-30T10:00:00.000Z",
        provenance: "estimated",
        source: null,
        kcal_low: null,
        kcal_high: null,
        kcal: null,
        protein_g: null,
        carbs_g: null,
        fat_g: null,
        fiber_g: null,
      },
    ],
    totals: {
      kcal: unknown,
      protein_g: unknown,
      carbs_g: unknown,
      fat_g: unknown,
      fiber_g: unknown,
    },
  });
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(DayReview, {
        person: 1,
        day: "2025-12-30",
        timezone: fixtureTimezone,
        online: false,
        next: null,
        open: () => {},
        close: () => {},
      }),
    ),
  );
  assert.match(html, />Unknown</);
  assert.match(html, />Incomplete</);
  assert.match(html, /name="sign-off-hunger" checked="" value="2"/);
  assert.doesNotMatch(html, /name="sign-off-fullness" checked/);
  assert.match(html, /aria-expanded="true"[^>]*>Note</);
});

test("picking the selected rating again clears it", () => {
  assert.equal(toggledRating("", "3"), "3");
  assert.equal(toggledRating("2", "3"), "3");
  assert.equal(toggledRating("3", "3"), "");
});
