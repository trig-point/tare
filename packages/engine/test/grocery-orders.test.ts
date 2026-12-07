import assert from "node:assert/strict";
import * as orders from "../src/grocery/orders.ts";
import { currentNonce } from "../src/grocery/store.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { readOrderLines } from "../src/queries/grocery/read-order-lines.ts";
import { readRestoreTime } from "../src/queries/grocery/read-restore-time.ts";
import { markBackup } from "../src/queries/pantry/mark-backup.ts";
import { fixture } from "./auth-support.ts";
import * as data from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";

type Order = Parameters<typeof orders.recordGroceryOrder>[1];
function setup(context: Parameters<typeof fixture>[0]) {
  const { database, admin } = fixture(context);
  const options = {
    database,
    user_id: admin.id,
    timezone: "America/New_York",
    now: data.delivered,
    enabled: data.enabled,
  };
  const lineKey = { ...data.identity, source_line_id: "line-0" };
  return {
    database,
    record: (patch: Partial<Order> = {}) =>
      orders.recordGroceryOrder(options, { ...data.orderPayload, ...patch }),
    amend(
      lines: Order["lines"],
      expected_revision = 1,
      timezone = options.timezone,
    ) {
      const input = { ...data.identity, lines, expected_revision };
      return orders.amendGroceryOrder({ ...options, timezone }, input);
    },
    ignore: (ignored: boolean, expected_revision = 1) => {
      const key = { ...lineKey, expected_revision };
      return orders.setGroceryOrderLineIgnored(options, key, ignored);
    },
    reopen(expected_line_revision: number) {
      return orders.reconcileOrderLine(options, {
        ...lineKey,
        expected_revision: 1,
        expected_line_revision,
        decision: "reopen",
      });
    },
    rows: (order_id: number) => readOrderLines(database, { order_id }),
    restart(now = data.cutoff, marked = true) {
      if (marked) markBackup(database);
      recoverRequests(database, { now: () => new Date(now) });
    },
  };
}

test("an 18-line order replays regardless of payload line order", (context) => {
  const { record } = setup(context);
  const lines = Array.from({ length: 18 }, (_, index) => data.orderLine(index));
  const first = record({ lines });
  assert.equal(first.lines.length, 18);
  const replay = record({ lines: lines.toReversed() });
  assert.deepEqual(replay, { ...first, repeat: true });
  assert.throws(() => record(), /grocery_order_exists/);
  assert.throws(
    () => record({ lines, placed_at: data.cutoff }),
    /grocery_order_exists/,
  );
  assert.throws(
    () => record({ lines, delivered_at: data.cutoff }),
    /grocery_order_exists/,
  );
});
test("amend changes open lines, appends and keeps original replay", (context) => {
  const { record, amend, rows } = setup(context);
  const lines = [data.orderLine(0), data.orderLine(1)];
  const { order_id } = record({ lines });
  const changes = [data.orderLine(0, "2.5"), data.orderLine(2)];
  const amended = amend(changes);
  const revisions = amended.lines.map((line) => line.revision);
  assert.deepEqual([amended.revision, ...revisions], [2, 2, 1, 1]);
  assert.equal(rows(order_id)[0]?.delivered_micros, 2_500_000);
  assert.deepEqual(amend([], 2), { ...amended, repeat: true });
  assert.deepEqual(record({ lines }), { ...amended, repeat: true });
});
test("restore holds existing lines and admission applies to edits and appends", (context) => {
  const { record, amend, rows, restart, reopen } = setup(context);
  const { order_id } = record();
  const purchasedDate = rows(order_id)[0]?.purchased_date;
  restart(data.delivered);
  const edited = { ...data.orderLine(0), name: "Revised item" };
  assert.equal(rows(order_id)[0]?.state, "held");
  assert.throws(() => amend([edited]), { code: "grocery_line_locked" });
  const released = reopen(2);
  const result = amend([edited, data.orderLine(1)], released.revision);
  assert.deepEqual(
    result.lines.map(({ state }) => state),
    ["held", "held"],
  );
  assert.equal(
    rows(order_id)[0]?.purchased_date,
    purchasedDate,
    "purchase date stays fixed",
  );
});
test("amend refuses a stale revision", (context) => {
  const { record, amend } = setup(context);
  record();
  const lines = [data.orderLine(0, "2")];
  amend(lines);
  assert.throws(() => amend(lines), /grocery_order_changed/);
});
test("a name-only amendment preserves the purchase date after a timezone change", (context) => {
  const { record, amend, rows } = setup(context);
  const { order_id } = record();
  const edited = { ...data.orderLine(0), name: "Revised item" };
  amend([edited, data.orderLine(1)], 1, "America/Los_Angeles");
  assert.deepEqual(
    rows(order_id).map(({ name, purchased_date }) => [name, purchased_date]),
    [
      ["Revised item", "2026-11-30"],
      ["Example product 1", "2026-11-29"],
    ],
  );
});
test("duplicate source lines fail atomically", (context) => {
  const { record } = setup(context);
  const lines = [data.orderLine(0), data.orderLine(0)];
  assert.throws(() => record({ lines }), /grocery_line_duplicate/);
  assert.equal(record().repeat, false);
});
test("held and fulfillment states refuse edits and ignore", (context) => {
  const { record, amend, ignore, restart, database } = setup(context);
  restart();
  record({ placed_at: null });
  const locked = /grocery_line_locked/;
  assert.throws(() => ignore(false), locked);
  for (const state of ["held", "frozen", "stocked"]) {
    database.prepare("UPDATE grocery_order_lines SET state = ?").run(state);
    assert.throws(() => amend([data.orderLine(1), data.orderLine(0)]), locked);
    assert.throws(() => ignore(true), locked);
  }
  assert.equal(record({ placed_at: null }).lines.length, 1);
});
test("both timestamps must be present and strictly after the cutoff", (context) => {
  const { record, restart } = setup(context);
  restart();
  assert.equal(record({ source_order_id: "later" }).lines[0]?.state, "open");
  const times = [null, data.cutoff, "2026-11-29"];
  for (const [index, placed_at] of times.entries()) {
    const order = record({ source_order_id: `held-${index}`, placed_at });
    assert.equal(order.lines[0]?.state, "held");
  }
  const cases = [
    ["delivery-equal", data.delivered, data.cutoff, "held"],
    ["delivery-missing", data.delivered, null, "held"],
    ["date-after", "2026-11-30", "2026-11-30", "open"],
    ["day-start-equal", "2026-11-30", "2026-11-30T05:00:01Z", "held"],
    [
      "sub-ms-after",
      "2026-11-30T05:00:00.0001Z",
      "2026-11-30T05:00:00.0001Z",
      "open",
    ],
    [
      "sub-ms-equal",
      "2026-11-30T05:00:00.0000Z",
      "2026-11-30T05:00:00.0000Z",
      "held",
    ],
  ] as const;
  for (const [source_order_id, placed_at, delivered_at, expected] of cases) {
    if (source_order_id === "day-start-equal") restart(data.delivered);
    const order = record({ source_order_id, placed_at, delivered_at });
    assert.equal(order.lines[0]?.state, expected, source_order_id);
  }
});
test("ignore reserves its ID; un-ignore after restore holds", (context) => {
  const { record, amend, ignore, restart, database } = setup(context);
  record();
  const ignored = ignore(true);
  assert.equal(ignored.lines[0]?.state, "ignored");
  assert.deepEqual(ignore(true, 2), { ...ignored, repeat: true });
  assert.throws(() => amend([data.orderLine(0)], 2), /grocery_line_locked/);
  database.exec(
    "CREATE TEMP TABLE duplicate AS SELECT * FROM grocery_order_lines",
  );
  database.exec("UPDATE duplicate SET id = NULL");
  const copy = database.prepare(
    "INSERT INTO grocery_order_lines SELECT * FROM duplicate",
  );
  assert.throws(() => copy.run(), /UNIQUE constraint/);
  restart(data.delivered);
  assert.equal(ignore(false, 2).lines[0]?.state, "held");
});
test("near-midnight and missing delivery use the install day or null", (context) => {
  const { record, rows } = setup(context);
  const dates = ["2026-11-29", "2026-11-30", null];
  const times = [data.cutoff, data.delivered, null];
  for (const [index, delivered_at] of times.entries()) {
    const order = record({ source_order_id: `day-${index}`, delivered_at });
    assert.equal(order.lines[0]?.state, "open");
    assert.equal(rows(order.order_id)[0]?.purchased_date, dates[index]);
  }
});
test("restore stamp and nonce move only on marked startup", (context) => {
  const { database, restart } = setup(context);
  const stamp = () => readRestoreTime(database)?.restored_at;
  const initial = currentNonce(database);
  assert.equal(stamp(), null);
  restart();
  const nonce = currentNonce(database);
  const first = new Date(data.cutoff).toISOString();
  assert.notEqual(nonce, initial);
  assert.equal(stamp(), first);
  restart(data.delivered, false);
  assert.deepEqual([stamp(), currentNonce(database)], [first, nonce]);
  restart(data.delivered);
  assert.equal(stamp(), new Date(data.delivered).toISOString());
  assert.notEqual(currentNonce(database), nonce);
});
test("zero cannot enter a stock state and quantities are exact decimals", (context) => {
  const { record, database, rows } = setup(context);
  const lines = [data.orderLine(0, "0"), data.orderLine(1)];
  const { order_id } = record({ lines });
  const update = database.prepare("UPDATE grocery_order_lines SET state = ?");
  const amounts = rows(order_id).map((line) => line.delivered_micros);
  assert.deepEqual(amounts, [0, 1_000_001]);
  for (const state of ["frozen", "stocked"])
    assert.throws(() => update.run(state), /CHECK constraint/);
  const parse = orders.recordGroceryOrderInput.safeParse;
  for (const quantity of ["1.0000001", "-1", "1e2", 100, "999999999999", ""]) {
    const lines = [{ ...data.orderLine(0), delivered_quantity: quantity }];
    assert.ok(!parse({ ...data.orderPayload, lines }).success);
  }
  for (const placed_at of [undefined, "", "2026-02-30"])
    assert.ok(!parse({ ...data.orderPayload, placed_at }).success);
});
test("appends cannot exceed 60 total lines", (context) => {
  const { record, amend } = setup(context);
  const lines = Array.from({ length: 60 }, (_, index) => data.orderLine(index));
  record({ lines });
  assert.throws(() => amend([data.orderLine(60)]), /grocery_order_too_large/);
});

test("an appended line uses the delivery day across install midnight", (context) => {
  const { record, amend, rows } = setup(context);
  const { order_id } = record({
    placed_at: data.cutoff,
    delivered_at: data.delivered,
  });
  amend([data.orderLine(1)]);
  const appended = rows(order_id).find(
    (line) => line.source_line_id === "line-1",
  );
  assert.equal(appended?.purchased_date, "2026-11-30");
});
