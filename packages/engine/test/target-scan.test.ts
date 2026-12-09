import assert from "node:assert/strict";
import { profile, seed } from "./support/adaptive-seed.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

// Saving or deleting a scan must reach the stored target without waiting for the weekly job.
test("a body scan sets and clears the protein range and scan day", async (context) => {
  const { database, admin } = await twoUsers(context, "fallback");
  await admin.request("/api/profile", {
    method: "POST",
    body: JSON.stringify(profile),
  });
  seed(database, admin.user.id);
  const range = async () => {
    const { target } = await (await admin.request("/api/today")).json();
    return [target.protein_low_g, target.protein_g, target.lean_scan_day];
  };
  assert.deepEqual(await range(), [null, 128, null]);
  const saved = await admin.request("/api/body-scans", {
    method: "POST",
    body: JSON.stringify({
      ...{ day: "2025-12-20", method: "dexa", total_mass_kg: 100 },
      ...{ body_fat_pct: 26, fat_mass_kg: 20, lean_mass_kg: 73.9 },
      bone_mineral_kg: 3,
    }),
  });
  assert.deepEqual(await range(), [128, 163, "2025-12-20"]);
  const { scan } = await saved.json();
  await admin.request(`/api/body-scans/${scan.id}`, { method: "DELETE" });
  assert.deepEqual(await range(), [null, 128, null]);
});
