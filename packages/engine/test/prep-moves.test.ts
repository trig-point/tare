import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { setup } from "./support/prep-batch.ts";
import { afterLunch, code, sweepSetup } from "./support/prep-sweep.ts";

test("a container whose slot ended with nothing logged moves to the earliest later lunch that passes, and the week revision stays", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users, afterLunch);
  const lunch = sweep.plant(users.admin, { day: "2026-01-06" });
  const week = users.revision();

  assert.equal(await sweep.run(), code(0, 0, { moved: 1 }));
  assert.deepEqual(sweep.placement(lunch), {
    day: "2026-01-08",
    position: 0,
    state: "planned",
    old: "skipped",
  });
  assert.equal(users.revision(), week);
});
