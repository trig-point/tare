import assert from "node:assert/strict";
import { insertTargetResult } from "../src/queries/insert-target-result.ts";
import { selectTargetResult } from "../src/queries/select-target-result.ts";
import { profile, seed } from "./support/adaptive-seed.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const scan = {
  ...{ day: "2025-12-20", method: "dexa", total_mass_kg: 100 },
  ...{ body_fat_pct: 26, fat_mass_kg: 20, lean_mass_kg: 73.9 },
  bone_mineral_kg: 3,
};

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const { database, admin } = await twoUsers(context, "fallback");
  const send = (path: string, method: string, body?: unknown) =>
    admin.request(path, { method, body: JSON.stringify(body) });
  const stored = () => {
    const row = selectTargetResult(database, { user_id: admin.user.id });
    return [row?.protein_low_g, row?.protein_g, row?.lean_scan_day];
  };
  return { database, admin, send, stored };
}

test("a scan save and delete change the stored target's range and scan day", async (context) => {
  const { database, admin, send, stored } = await setup(context);
  seed(database, admin.user.id);
  await send("/api/profile", "POST", profile);
  assert.deepEqual(stored(), [null, 128, null]);
  const saved = await send("/api/body-scans", "POST", scan);
  assert.deepEqual(stored(), [128, 163, "2025-12-20"]);
  await send(`/api/body-scans/${(await saved.json()).scan.id}`, "DELETE");
  assert.deepEqual(stored(), [null, 128, null]);
});

test("a stored target without the newest scan is recomputed when read", async (context) => {
  const { database, admin, send, stored } = await setup(context);
  seed(database, admin.user.id);
  await send("/api/profile", "POST", profile);
  database
    .prepare(
      "INSERT INTO body_scans(user_id,day,method,total_mass_kg,body_fat_pct,fat_mass_kg,lean_mass_kg,bone_mineral_kg,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run(
      admin.user.id,
      scan.day,
      "dexa",
      100,
      26,
      20,
      73.9,
      3,
      "2025-12-20T00:00:00.000Z",
    );
  const { target } = await (await send("/api/today", "GET")).json();
  assert.deepEqual(
    [target.protein_low_g, target.protein_g, target.lean_scan_day],
    [128, 163, "2025-12-20"],
  );
  assert.deepEqual(stored(), [128, 163, "2025-12-20"]);
});

test("a scan write without a weight trend keeps stored targets", async (context) => {
  const { database, admin, send, stored } = await setup(context);
  await send("/api/profile", "POST", profile);
  insertTargetResult(database, {
    ...{ user_id: admin.user.id, computed_at: "2025-12-01T00:00:00.000Z" },
    ...{ kcal: 2000, protein_g: 150, protein_low_g: null },
    ...{ trigger: "weekly", basis: "formula", lean_scan_day: null },
    ...{ tdee_kcal: null, low_kcal: null, high_kcal: null },
  });
  const saved = await send("/api/body-scans", "POST", scan);
  await send(`/api/body-scans/${(await saved.json()).scan.id}`, "DELETE");
  assert.deepEqual(stored(), [null, 150, null]);
});

test("a first scan on a live formula target writes a change notice", async (context) => {
  const { send } = await setup(context);
  await send("/api/profile", "POST", profile);
  await send("/api/weights", "POST", { client_id: "example", weight_kg: 80 });
  await send("/api/body-scans", "POST", scan);
  const { target_notice } = await (await send("/api/today", "GET")).json();
  assert.deepEqual(
    [target_notice.old_protein_g, target_notice.new_protein_g],
    [128, 163],
  );
  assert.notEqual(target_notice.old_kcal, target_notice.new_kcal);
});

test("a scan that changes only the low end writes no change notice", async (context) => {
  const { database, admin, send } = await setup(context);
  seed(database, admin.user.id);
  await send("/api/profile", "POST", profile);
  const notices = () =>
    database.prepare("SELECT count(*) AS total FROM target_notices").get();
  const before = notices();
  // 2.2 x 50 kg lean is under 128 g, so the high end and the adaptive kcal stay.
  await send("/api/body-scans", "POST", { ...scan, lean_mass_kg: 50 });
  assert.deepEqual(notices(), before);
});
