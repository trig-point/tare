import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { createWaterSubscriber } from "../src/water/ingest.ts";
import { test } from "./support/hang-ceiling.ts";

const BASE = "water/drinks";
const clock = { now: () => new Date("2030-03-03T12:00:00.000Z") };
const FROM = "2030-03-01T00:00:00+00:00";
const drink = (id: string, time: string, ml: number) => ({
  id,
  time: `2030-03-${time}:00+00:00`,
  ml,
});

function setup() {
  const { database } = openDatabase(":memory:");
  database.exec(`INSERT INTO users (id, username, timezone, day_start_hour, created_at) VALUES
    (1, 'example-alex', 'UTC', 4, '2030-01-01T00:00:00.000Z'),
    (2, 'example-sam', 'Asia/Tokyo', 4, '2030-01-01T00:00:00.000Z');
  INSERT INTO daily_signals (user_id, day, metric, value, source, updated_at)
    VALUES (1, '2030-03-02', 'water', 100, 'agent', '2030-03-02T00:00:00.000Z')`);
  const logs: string[] = [];
  const handle = createWaterSubscriber({
    database,
    topic: BASE,
    users: new Map([
      ["alex", 1],
      ["sam", 2],
    ]),
    clock,
    log: (code, detail) => logs.push(`${code} ${detail}`),
  });
  return {
    database,
    logs,
    send(drinks: unknown, from = FROM, name = "alex") {
      const text =
        typeof drinks === "string" ? drinks : JSON.stringify({ from, drinks });
      return handle(Buffer.from(text), `${BASE}/${name}`).status;
    },
    water: (userId = 1) =>
      database
        .prepare(
          "SELECT substr(day, 9), source, value FROM daily_signals WHERE user_id = ? ORDER BY day, source",
        )
        .raw()
        .all(userId),
  };
}

test("a list is totalled per Tare day, replays unchanged and follows late and removed drinks", () => {
  const { send, water } = setup();
  const early = drink("a", "02T03:59", 200);
  const late = drink("b", "02T04:00", 300);
  const list = [drink("z", "01T03:00", 999), early, late, late];
  assert.equal(send(list), "stored");
  assert.equal(send(list), "unchanged");
  assert.deepEqual(water(), [
    ["01", "waterh", 200],
    ["02", "agent", 100],
    ["02", "waterh", 300],
  ]);
  assert.equal(send([early, drink("c", "01T20:00", 50)]), "stored");
  assert.deepEqual(water(), [
    ["01", "waterh", 250],
    ["02", "agent", 100],
    ["02", "waterh", 0],
  ]);
});

test("today is left alone when the list starts after it did", () => {
  const { send, water, database } = setup();
  database.exec(`INSERT INTO daily_signals (user_id, day, metric, value, source, updated_at)
    VALUES (1, '2030-03-03', 'water', 500, 'waterh', '2030-03-03T04:00:00.000Z')`);
  // At noon on the 3rd, a list from 05:00 misses the first hour of the Tare day.
  const list = [drink("a", "03T06:00", 200)];
  assert.equal(send(list, "2030-03-03T05:00:00+00:00"), "unchanged");
  assert.deepEqual(water(), [
    ["02", "agent", 100],
    ["03", "waterh", 500],
  ]);
  assert.equal(send(list, "2030-03-03T04:00:00+00:00"), "stored");
});

test("one person's list never changes the other person's water", () => {
  const { send, water } = setup();
  send([drink("a", "02T10:00", 400)]);
  const before = water();
  assert.equal(send([drink("a", "02T22:00", 150)], FROM, "sam"), "stored");
  assert.equal(send([], FROM, "sam"), "stored");
  assert.deepEqual(water(), before);
  assert.deepEqual(water(2), [["03", "waterh", 0]]);
});

test("a bad message changes nothing and logs one line without its contents", () => {
  const { send, water, logs } = setup();
  const good = drink("a", "02T10:00", 400);
  const bad: [unknown, string?, string?][] = [
    ["{nope"],
    [[good], FROM, "kim"],
    [[{ ...good, time: "2030-03-02T10:00:00" }]],
    [[drink("b", "03T13:00", 1)]],
    [[good], "2030-03-04T00:00:00+00:00"],
    [[{ ...good, ml: -1 }]],
    [[{ ...good, ml: 10_001 }]],
    [[good, drink("b", "02T11:00", 9_601)]],
  ];
  for (const [drinks, from, name] of bad)
    assert.equal(send(drinks, from, name), "invalid_input");
  assert.deepEqual(water(), [["02", "agent", 100]]);
  assert.equal(logs.length, bad.length);
  assert.ok(logs.every((line) => /^water_message_invalid [a-z_]+$/.test(line)));
});

test("water settings stay off without users and need a broker", () => {
  const env = { DATABASE_URL: ":memory:", TARE_MQTT_URL: "mqtt://127.0.0.1" };
  const users = '{"alex":"example-alex"}';
  assert.equal(loadConfig(env).water, null);
  assert.deepEqual(loadConfig({ ...env, TARE_WATER_USERS: users }).water, {
    topic: BASE,
    users: { alex: "example-alex" },
  });
  assert.throws(
    () => loadConfig({ DATABASE_URL: ":memory:", TARE_WATER_USERS: users }),
    /TARE_WATER_USERS requires TARE_MQTT_URL/,
  );
});
