import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { Aedes } from "aedes";
import { connectAsync } from "mqtt";
import { personDayBounds } from "../src/calendar/time.ts";
import { loadConfig } from "../src/config.ts";
import { activityEventProvider } from "../src/home-assistant/activity-event.ts";
import {
  createMealButtons,
  planPressTopic,
  pressResultTopic,
  pressTopic,
} from "../src/home-assistant/meal-buttons.ts";
import {
  medicationPressTopic,
  medicationProvider,
} from "../src/home-assistant/medications.ts";
import {
  nextSlotProvider,
  nextSlotTopic,
} from "../src/home-assistant/next-slot.ts";
import { createHomeAssistantPublisher } from "../src/home-assistant/publisher.ts";
import { sensorProvider } from "../src/home-assistant/snapshot.ts";
import { targetEventProvider } from "../src/home-assistant/target-event.ts";
import {
  workoutProvider,
  workoutRestTopic,
  workoutTopic,
} from "../src/home-assistant/workout.ts";
import { listPeople } from "../src/queries/home-assistant/list-people.ts";
import { listDoses } from "../src/queries/medications/list-doses.ts";
import { createTargetRecomputeJob } from "../src/target/job.ts";
import { profile, seed } from "./support/adaptive-seed.ts";
import { brokerPresses } from "./support/broker-presses.ts";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { planDay } from "./support/plan-day.ts";
import { buyBatch, seedBatch } from "./support/prep-batch.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";
import { exampleSchedule } from "./support/workout-schedule.ts";

type Retained = Map<string, string>;
type SensorConfig = Record<string, string> & {
  device: { identifiers: string[] };
};
type Packet = { topic: string; payload: Buffer };
type Broker = Aedes & {
  persistence: { createRetainedStream(topic: string): AsyncIterable<Packet> };
  clients: Record<string, { id: string; conn: { destroy(): void } }>;
};

function manualClock() {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const timers = new Set<{ at: number; callback(): void }>();
  return {
    timers,
    now: () => now,
    schedule(callback: () => void, delayMs: number) {
      const timer = { at: now.getTime() + delayMs, callback };
      timers.add(timer);
      return { cancel: () => timers.delete(timer) };
    },
  };
}

async function setup(context: TestContext, env: Record<string, string> = {}) {
  const broker = (await Aedes.createBroker()) as Broker;
  const server = createServer(broker.handle).listen(0);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const rules: { hold?: (topic: string, payload: string) => boolean } = {};
  const held: (() => void)[] = [];
  const published: string[] = [];
  broker.authorizePublish = (client, packet, callback) => {
    published.push(`${packet.topic} ${packet.payload}`);
    if (client && rules.hold?.(packet.topic, packet.payload.toString()))
      held.push(() => callback(null));
    else callback(null);
  };
  const retained = async () => {
    const result: Retained = new Map();
    for await (const packet of broker.persistence.createRetainedStream("#"))
      result.set(packet.topic, packet.payload.toString());
    return result;
  };
  const clock = manualClock();
  const hook = { refreshAll() {} };
  const users = await twoUsers(context, "fallback", {
    clock,
    homeAssistant: hook,
  });
  const settings = loadConfig({
    DATABASE_URL: ":memory:",
    TARE_MQTT_URL: `mqtt://127.0.0.1:${port}`,
    ...env,
  });
  const mqtt = settings.mqtt;
  assert.ok(mqtt);
  const logs: string[] = [];
  const publisher = createHomeAssistantPublisher({
    database: users.database,
    config: mqtt,
    clock,
    clientOptions: { reconnectPeriod: 10 },
    log: (code) => logs.push(code),
  });
  hook.refreshAll = () => publisher.refreshAll();
  context.after(async () => {
    await publisher.stop();
    await new Promise((done) => broker.close(() => server.close(done)));
  });
  publisher.addProvider(sensorProvider(users.database, clock, settings));
  const install = String(
    users.database.prepare("SELECT id FROM install").pluck().get(),
  );
  const state = (retained: Retained, userId: number) =>
    JSON.parse(retained.get(`tare/${install}/${userId}/state`) ?? "{}");
  return {
    ...users,
    settings,
    broker,
    port,
    clock,
    publisher,
    install,
    logs,
    published,
    held,
    retained,
    state,
    status: `tare/${install}/status`,
    statusTopic: mqtt.statusTopic,
    rules,
    settle: async (check: (retained: Retained) => boolean) => {
      while (!check(await retained())) await setImmediate();
    },
    send: async (
      request: typeof users.admin.request,
      path: string,
      body?: unknown,
      method = "POST",
    ) => (await request(path, { method, body: JSON.stringify(body) })).json(),
  };
}

test("devices carry their person's sensors through edits, day changes, births and removals", async (context) => {
  const harness = await setup(context, {
    TARE_HA_DISCOVERY_PREFIX: "custom-ha",
  });
  const { admin, member, install, send, settle, state } = harness;
  const device = (id: number) => `custom-ha/sensor/tare_${install}_${id}/`;
  const configCount = (retained: Retained) =>
    [...retained.keys()].filter((topic) => topic.endsWith("/config")).length;
  await settle((retained) => configCount(retained) === 16);
  const retained = await harness.retained();
  for (const user of [admin.user, member.user]) {
    const configs: Record<string, SensorConfig> = Object.fromEntries(
      [...retained]
        .filter(([topic]) => topic.startsWith(device(user.id)))
        .map(([topic, payload]) => [topic.split("/")[3], JSON.parse(payload)]),
    );
    assert.equal(
      Object.keys(configs).sort().join(),
      "calorie_target,calories_eaten,calories_remaining,protein_eaten,protein_remaining,protein_target,tdee_estimate,weight_trend",
    );
    const slug = user.username.replace("-", "_");
    for (const [key, config] of Object.entries(configs)) {
      assert.equal(config.unique_id, `tare_${install}_${user.id}_${key}`);
      assert.equal(
        `${config.device.identifiers}`,
        `tare_${install}_${user.id}`,
      );
      assert.equal(config.default_entity_id, `sensor.tare_${slug}_${key}`);
      assert.equal(config.state_class, "measurement");
      assert.equal(
        config.suggested_display_precision,
        key === "weight_trend" ? 1 : 0,
      );
    }
    assert.match(
      `${configs.calories_eaten?.json_attributes_template}`,
      /kcal_/,
    );
    assert.match(`${configs.protein_eaten?.json_attributes_template}`, /prot/);
  }

  const soup = { client_id: "a", name: "Example soup", kcal: 500 };
  const logged = await send(admin.request, "/api/intake", soup);
  await send(member.request, "/api/weights", { client_id: "w", weight_kg: 70 });
  await send(member.request, "/api/intake", { ...soup, kcal: 300 });
  await settle((now) => state(now, member.user.id).calories_eaten === 300);
  const now = await harness.retained();
  assert.equal(state(now, member.user.id).protein_complete, false);
  assert.equal(state(now, member.user.id).weight_trend, 70);
  await send(admin.request, `/api/intake/${logged.entry.id}`, null, "DELETE");
  await settle(
    (now) =>
      state(now, admin.user.id).calories_eaten === 0 &&
      state(now, member.user.id).calories_eaten === 300,
  );

  const before = [...harness.clock.timers];
  const settings = { timezone: "Pacific/Honolulu", day_start_hour: 4 };
  await send(member.request, "/api/me", settings, "PATCH");
  await settle((now) => state(now, member.user.id).calories_eaten === 0);
  const after = [...harness.clock.timers];
  const end = (day: string, zone: string) =>
    personDayBounds(day, zone, 4).end.getTime();
  assert.deepEqual(
    before.filter((timer) => after.includes(timer)).map((timer) => timer.at),
    [end("2026-01-01", admin.user.timezone)],
  );
  assert.deepEqual(
    after.filter((timer) => !before.includes(timer)).map((timer) => timer.at),
    [end("2025-12-31", settings.timezone)],
  );

  const watcher = await connectAsync(`mqtt://127.0.0.1:${harness.port}`);
  context.after(() => watcher.endAsync());
  const cleared = `${device(member.user.id)}weight_trend/config`;
  await watcher.publishAsync(cleared, "", { retain: true, qos: 1 });
  await watcher.publishAsync("homeassistant/status", "online", { qos: 1 });
  await settle((now) => now.has(cleared));

  const guest = await send(admin.request, "/api/users", {
    username: "example-guest",
    password: "invented-guest-password",
  });
  const extra = `${device(guest.user.id)}extra/config`;
  let extraEnabled = true;
  harness.publisher.addProvider((person) => ({
    entities:
      extraEnabled && person.id === guest.user.id
        ? [{ component: "sensor", key: "extra", config: { name: "Extra" } }]
        : [],
    state: {},
  }));
  await settle((now) => now.has(extra));
  const rows = harness.database
    .prepare("SELECT count(*) FROM ha_entities WHERE topic = ?")
    .pluck();
  harness.rules.hold = (topic) => topic === extra;
  extraEnabled = false;
  harness.publisher.refreshAll();
  while (!harness.held.length) await setImmediate();
  assert.equal(rows.get(extra), 1);
  harness.held.splice(0)[0]?.();
  await settle((now) => !now.has(extra) && configCount(now) === 24);
  while (rows.get(extra) !== 0) await setImmediate();
});

test("the latest value wins over held acks and outages, and stop marks offline", async (context) => {
  const harness = await setup(context);
  const { admin, send, settle, state, status } = harness;
  const eaten = (now: Retained) => state(now, admin.user.id).calories_eaten;
  await settle((now) => now.get(status) === "online" && eaten(now) === 0);
  harness.rules.hold = (topic) => topic.endsWith(`/${admin.user.id}/state`);
  const soup = { client_id: "a", name: "Example soup", kcal: 500 };
  const logged = await send(admin.request, "/api/intake", soup);
  while (!harness.held.length) await setImmediate();
  await send(admin.request, `/api/intake/${logged.entry.id}`, null, "DELETE");
  harness.rules.hold = undefined;
  const stale = harness.published.length;
  harness.held.splice(0)[0]?.();
  const later = () => harness.published.slice(stale).join("\n");
  while (!later().includes("/state")) await setImmediate();
  await settle((now) => eaten(now) === 0);

  for (const client of Object.values(harness.broker.clients))
    if (client.id === `tare-${harness.install}`) client.conn.destroy();
  await settle((now) => now.get(status) === "offline");
  await send(admin.request, "/api/intake", { ...soup, client_id: "b" });
  await send(admin.request, "/api/intake", { ...soup, client_id: "c" });
  await settle((now) => now.get(status) === "online" && eaten(now) === 1000);
  await harness.publisher.stop();
  assert.equal((await harness.retained()).get(status), "offline");

  const lost = await setup(context);
  await lost.settle((now) => now.get(lost.status) === "online");
  lost.rules.hold = (_topic, payload) => payload === "offline";
  const stopping = lost.publisher.stop();
  while (!lost.held.length) await setImmediate();
  lost.rules.hold = undefined;
  const before = lost.published.length;
  for (const timer of [...lost.clock.timers]) timer.callback();
  await stopping;
  assert.deepEqual(lost.logs, ["mqtt_offline_unconfirmed"]);
  assert.ok(
    !lost.published.slice(before).some((line) => line.endsWith(" online")),
  );
});

test("meal button presses arrive through the broker, after a reconnect and a new day", async (context) => {
  const harness = await setup(context);
  const { admin, member, database, install, clock, publisher, settle } =
    harness;
  const now = clock.now().toISOString();
  const due = await orderMeal(database, admin, "2026-01-01", 3, now);
  const later = await orderMeal(database, admin, "2026-01-02", 1, now);
  const foreign = await orderMeal(database, member, "2026-01-01", 1, now);
  publisher.addProvider(
    createMealButtons({ database, clock, publisher, stock: disabledStock })
      .provider,
  );
  const button = `homeassistant/button/tare_${install}_${admin.user.id}`;
  const config = (now: Retained, meal: number, action = "ate") =>
    now.get(`${button}/meal_${meal}_${action}/config`);
  const payload = (now: Retained, meal: number, action = "ate") =>
    JSON.parse(config(now, meal, action) ?? "{}").payload_press;
  const revision = (now: Retained, meal: number, action = "ate") =>
    JSON.parse(payload(now, meal, action) ?? "{}").revision;
  const resultTopic = pressResultTopic(install, admin.user.id);
  const result = (now: Retained) =>
    JSON.parse(now.get(resultTopic) ?? "{}").result;
  await settle(
    (now) =>
      revision(now, due) === 1 &&
      revision(now, due, "ate_three_quarters") === 1 &&
      result(now) === "none",
  );
  const first = await harness.retained();
  assert.equal(config(first, later), undefined);

  const topic = pressTopic(install, admin.user.id);
  const { press } = await brokerPresses(context, harness, topic, resultTopic);
  await press(payload(first, due), "logged");
  await settle((now) => revision(now, due) === 2);
  await press(payload(first, due, "ate_three_quarters"), "stale_revision");
  await press(payload(first, due), "logged");
  const foreignPress = { meal_id: foreign, revision: 1, action: "ate" };
  await press(JSON.stringify(foreignPress), "meal_not_found");
  await press("not json", "invalid_press");
  const count = database.prepare("SELECT count(*) FROM intake_entries");
  assert.equal(count.pluck().get(), 1);

  for (const peer of Object.values(harness.broker.clients))
    if (peer.id === `tare-${install}`) peer.conn.destroy();
  await settle((now) => now.get(harness.status) === "offline");
  await settle((now) => now.get(harness.status) === "online");
  await press(payload(await harness.retained(), due), "logged");
  await settle((now) => revision(now, due) === 3);

  const dayEnd = personDayBounds("2026-01-01", admin.user.timezone, 4).end;
  clock.now().setTime(dayEnd.getTime());
  for (const timer of [...clock.timers])
    if (timer.at <= dayEnd.getTime()) timer.callback();
  await settle((now) => revision(now, later) === 1);
  await press(payload(await harness.retained(), later), "logged");
  await settle((now) => config(now, later) === undefined);
});

test("planned-item buttons and the next-slot sensor follow presses, entries, plan edits and slot ends", async (context) => {
  const harness = await setup(context);
  const { admin, member, database, install, clock, publisher, send } = harness;
  const soup = await planDay(database, admin, "UTC");
  const memberSoup = await planDay(database, member, "UTC");
  const plan = async (person: typeof admin, position: number, food_id = soup) =>
    (
      await send(person.request, "/api/plan/slot", {
        position,
        food_id,
        needs_buying: false,
      })
    ).item;
  const breakfast = await plan(admin, 0);
  const dinner = await plan(admin, 1);
  const foreign = await plan(member, 1, memberSoup);
  publisher.addProvider(
    createMealButtons({ database, clock, publisher, stock: disabledStock })
      .provider,
  );
  publisher.addProvider(nextSlotProvider(database, clock, harness.settings));
  let failing = false;
  publisher.addProvider(() => {
    if (failing) throw new Error("provider_failed");
    return { entities: [], state: {} };
  });
  const prefix = `homeassistant/button/tare_${install}_${admin.user.id}/plan_`;
  const button = (now: Retained, item: number, action = "ate") =>
    JSON.parse(now.get(`${prefix}${item}_${action}/config`) ?? "null");
  const slotTopic = nextSlotTopic(install, admin.user.id);
  const next = async () =>
    JSON.parse(`${(await harness.retained()).get(slotTopic)}`);
  await harness.settle((now) => now.get(harness.status) === "online");
  const { flushed, press } = await brokerPresses(
    context,
    harness,
    planPressTopic(install, admin.user.id),
    pressResultTopic(install, admin.user.id),
  );
  await flushed();
  const first = await harness.retained();
  const name = button(first, dinner.id, "ate_three_quarters")?.name;
  assert.equal(name, "Dinner: Example soup ate 3/4");
  assert.equal(button(first, foreign.id), null);

  const edit = {
    position: 1,
    needs_buying: false,
    food_id: soup,
    servings: 2,
    revision: 1,
  };
  await send(admin.request, "/api/plan/slot", { ...edit, item_id: dinner.id });
  await flushed();
  const edited = button(await harness.retained(), dinner.id).payload_press;
  assert.equal(JSON.parse(edited).revision, 2);
  await press(button(first, dinner.id).payload_press, "stale_revision");
  await press(button(first, breakfast.id, "skip").payload_press, "logged");
  assert.equal(button(await harness.retained(), breakfast.id, "skip"), null);

  const oats = { client_id: "a", name: "Example oats", kcal: 1440 };
  await send(admin.request, "/api/intake", oats);
  await flushed();
  const slotEnd = Date.parse("2026-01-01T10:00:00.000Z");
  const due = [...clock.timers].filter((timer) => timer.at === slotEnd);
  assert.equal(due.length, 2);
  clock.now().setTime(slotEnd);
  failing = true;
  const failures = harness.logs.length;
  for (const timer of due) {
    clock.timers.delete(timer);
    timer.callback();
  }
  while (
    !harness.logs.slice(failures).includes("home_assistant_publish_failed")
  )
    await setImmediate();
  const dayEnd = Date.parse("2026-01-02T00:00:00.000Z");
  const armed = [...clock.timers].filter((timer) => timer.at === dayEnd);
  assert.equal(armed.length, 2);
  failing = false;
  await flushed();
  assert.deepEqual(await next(), {
    remaining: 560,
    slot: "Dinner",
    budget: 560,
  });
  await press(edited, "logged");
  assert.equal(button(await harness.retained(), dinner.id), null);
  assert.deepEqual(await next(), {
    remaining: 360,
    slot: "Dinner",
    budget: 560,
  });

  const foreignPress = { item_id: foreign.id, revision: 1, action: "ate" };
  await press(JSON.stringify(foreignPress), "planned_item_not_found");
  const count = "SELECT count(*) FROM intake_entries WHERE user_id = ?";
  assert.equal(database.prepare(count).pluck().get(admin.user.id), 2);
  assert.equal(database.prepare(count).pluck().get(member.user.id), 0);
});

test("the next-slot refresh lands on the true slot end across clock changes", async (context) => {
  const clock = manualClock();
  const { admin, database } = await twoUsers(context, "fallback", { clock });
  await planDay(database, admin, "America/New_York", [
    { name: "Early", start_minute: 0, end_minute: 90, share: 20 },
    { name: "Breakfast", start_minute: 90, end_minute: 210, share: 30 },
    { name: "Dinner", start_minute: 210, end_minute: 1440, share: 50 },
  ]);
  const settings = loadConfig({ DATABASE_URL: ":memory:" });
  const provider = nextSlotProvider(database, clock, settings);
  const person = listPeople(database).find(({ id }) => id === admin.user.id);
  assert.ok(person);
  // Spring forward at 1:40 AM EST: Breakfast ends at 3:30 AM EDT. Fall back at 1:10 AM EST, the
  // second pass of the repeated hour: Early ends at 1:30 AM EST.
  for (const [now, end] of [
    ["2026-03-08T06:40:00.000Z", "2026-03-08T07:30:00.000Z"],
    ["2026-11-01T06:10:00.000Z", "2026-11-01T06:30:00.000Z"],
  ]) {
    clock.now().setTime(Date.parse(`${now}`));
    const output = provider(person, { state: "", events: "" });
    assert.equal(output.refreshAt?.toISOString(), end);
  }
});

test("the workout sensor shows no schedule, then today's session after a replace and the next day's at day end", async (context) => {
  const harness = await setup(context);
  const { admin, database, install, clock, publisher, send } = harness;
  publisher.addProvider(workoutProvider(database, clock));
  const topic = workoutTopic(install, admin.user.id);
  const sensor = (now: Retained) => JSON.parse(now.get(topic) ?? "null");
  const config = `homeassistant/sensor/tare_${install}_${admin.user.id}/workout_today/config`;
  await harness.settle(
    (now) => now.has(config) && sensor(now)?.state === "No schedule",
  );
  assert.deepEqual(sensor(await harness.retained()), {
    state: "No schedule",
    today: null,
    week: null,
  });
  assert.equal(
    JSON.parse(`${(await harness.retained()).get(config)}`).default_entity_id,
    `sensor.tare_${admin.user.username.replace("-", "_")}_workout_today`,
  );
  await send(admin.request, "/api/workout-schedule", exampleSchedule());
  await harness.settle((now) => sensor(now)?.state === "Legs A");
  const replaced = sensor(await harness.retained());
  assert.equal(replaced.today.day, "2026-01-01");
  assert.deepEqual(replaced.week, exampleSchedule().week);
  const dayEnd = personDayBounds(
    "2026-01-01",
    admin.user.timezone,
    admin.user.day_start_hour,
  ).end.getTime();
  const day = async () =>
    (await send(admin.request, "/api/workout-schedule/today", undefined, "GET"))
      .today.day;
  clock.now().setTime(dayEnd - 1);
  assert.equal(await day(), "2026-01-01");
  clock.now().setTime(dayEnd);
  for (const timer of [...clock.timers])
    if (timer.at <= dayEnd) timer.callback();
  await harness.settle((now) => sensor(now)?.state === "Push B");
  assert.equal(await day(), "2026-01-02");
  assert.equal(sensor(await harness.retained()).today.source, "planned");
});

test("the rest sensor follows one person's start, replace and clear", async (context) => {
  const harness = await setup(context);
  const { admin, member, database, install, clock, publisher } = harness;
  publisher.addProvider(workoutProvider(database, clock));
  const mine = workoutRestTopic(install, admin.user.id);
  const theirs = workoutRestTopic(install, member.user.id);
  const unset = JSON.stringify({ ends_at: null, workout: null });
  const post = (body: object) =>
    admin.request("/api/workout-rest", {
      method: "POST",
      body: JSON.stringify(body),
    });
  await harness.settle(
    (now) => now.get(mine) === unset && now.get(theirs) === unset,
  );
  const longest = `2026-01-01:${"a".repeat(40)}`;
  assert.equal(
    (await post({ seconds: 5, workout: `${longest}a` })).status,
    400,
  );
  for (const [seconds, workout, endsAt] of [
    [90, longest, "2026-01-01T00:01:30.000Z"],
    [30, "2026-01-01:upper_a", "2026-01-01T00:00:30.000Z"],
    [45, undefined, "2026-01-01T00:00:45.000Z"],
    [null, undefined, null],
  ] as const) {
    assert.equal((await post({ seconds, workout })).status, 204);
    const state = { ends_at: endsAt, workout: workout ?? null };
    await harness.settle((now) => now.get(mine) === JSON.stringify(state));
    assert.equal((await harness.retained()).get(theirs), unset);
  }
  const config = [...(await harness.retained())]
    .filter(([topic]) => topic.endsWith("workout_rest/config"))
    .map(([, payload]) => JSON.parse(payload))
    .find((entry) => entry.state_topic === mine);
  assert.equal(config?.json_attributes_topic, mine);
  assert.match(
    config.json_attributes_template,
    /'workout': value_json\.workout/,
  );
});

test("a recompute that changes a target fires one event and sets the TDEE sensor, per person", async (context) => {
  const harness = await setup(context);
  const { admin, member, database, send, settle, state } = harness;
  harness.publisher.addProvider(targetEventProvider(database));
  await send(admin.request, "/api/profile", profile);
  seed(database, admin.user.id);
  await send(member.request, "/api/weights", { client_id: "w", weight_kg: 60 });
  await send(member.request, "/api/profile", profile);
  const job = createTargetRecomputeJob({
    ...{ database, clock: harness.clock, weekday: 1 },
    settings: loadConfig({ DATABASE_URL: ":memory:" }).tdee,
    onFinished: () => harness.publisher.refreshAll(),
  });
  const events = () => harness.published.filter((line) => /events /.test(line));
  const event = (id: number, kcal: number[], protein: number[]) =>
    `tare/${harness.install}/${id}/events {"event_type":"target_changed","old_kcal":${kcal[0]},"old_protein_g":${protein[0]},"new_kcal":${kcal.at(-1)},"new_protein_g":${protein.at(-1)}}`;
  await job.run({ signal: AbortSignal.any([]) });
  await settle(
    (now) =>
      state(now, admin.user.id).tdee_estimate === 2675 && events().length > 0,
  );
  assert.deepEqual(events(), [event(admin.user.id, [2410, 2400], [128])]);
  assert.equal(
    state(await harness.retained(), member.user.id).tdee_estimate,
    null,
  );
  database
    .prepare("UPDATE profiles SET protein_factor = 2 WHERE user_id = ?")
    .run(member.user.id);
  await job.run({ signal: AbortSignal.any([]) });
  while (events().length < 2) await setImmediate();
  assert.deepEqual(events().slice(1), [
    event(member.user.id, [2100], [96, 120]),
  ]);
  const restarted = targetEventProvider(database);
  for (const person of listPeople(database))
    assert.deepEqual(restarted(person, { state: "", events: "" }).events, []);
});

test("each logged record fires one activity event, once, and none replay after a restart", async (context) => {
  const harness = await setup(context);
  const { admin, database, install, send, published, clock } = harness;
  await planDay(database, admin, "UTC");
  harness.publisher.addProvider(activityEventProvider(database));
  const topic = `tare/${install}/${admin.user.id}/events/activity`;
  const events = () =>
    published
      .filter((line) => line.startsWith(`${topic} `))
      .map((line) => JSON.parse(line.slice(topic.length + 1)));
  clock.now().setTime(Date.parse("2026-01-01T09:00:00Z"));
  const { medication } = await send(admin.request, "/api/medications/save", {
    name: "Example Drops",
    days: ["thu"],
    times: ["09:30"],
  });
  const [dose] = listDoses(database, { medication_id: medication.id });
  const writes: [string, unknown][] = [
    [
      "/api/intake",
      { client_id: "a", name: "Example soup", kcal: 500, protein_g: 20 },
    ],
    ["/api/weights", { client_id: "w2", weight_kg: 70.5, note: "private" }],
    [
      "/api/activities",
      {
        client_id: "r",
        started_at: "2026-01-01T07:00:00Z",
        duration_minutes: 30,
        kind: "Run",
        notes: "private",
      },
    ],
    ["/api/medications/doses/log", { dose: dose?.id }],
    ["/api/medications/doses/undo", { dose: dose?.id }],
    ["/api/medications/doses/skip", { dose: dose?.id }],
  ];
  for (const [path, body] of writes) await send(admin.request, path, body);
  const expected = [
    {
      event_type: "food_logged",
      name: "Example soup",
      kcal: 500,
      protein_g: 20,
      slot: "Breakfast",
    },
    { event_type: "weight_logged", kg: 70.5 },
    { event_type: "workout_logged", kind: "Run", duration_minutes: 30 },
    { event_type: "dose_logged", medication: "Example Drops", status: "taken" },
    {
      event_type: "dose_logged",
      medication: "Example Drops",
      status: "skipped",
    },
  ];
  while (!events().some((event) => event.status === "skipped"))
    await setImmediate();
  assert.deepEqual(events(), expected);
  const config = JSON.parse(
    (await harness.retained()).get(
      `homeassistant/event/tare_${install}_${admin.user.id}/activity/config`,
    ) ?? "{}",
  );
  assert.equal(config.state_topic, topic);
  assert.deepEqual(config.event_types, [
    "food_logged",
    "dose_logged",
    "weight_logged",
    "workout_logged",
  ]);
  const restarted = activityEventProvider(database);
  for (const person of listPeople(database))
    assert.deepEqual(restarted(person, { state: "", events: "" }).events, []);
  const weightEvents = "SELECT count(*) FROM activity_events WHERE kind = ?";
  assert.equal(database.prepare(weightEvents).pluck().get("weight"), 2);
  for (const id of database.prepare("SELECT id FROM weights").pluck().all())
    await admin.request(`/api/weights/${id}`, { method: "DELETE" });
  assert.equal(database.prepare(weightEvents).pluck().get("weight"), 0);
});

test("MQTT settings parse, and the importer refuses while the engine answers", async (context) => {
  const base = { DATABASE_URL: ":memory:" };
  const url = " mqtt://broker.example:1883 ";
  const { mqtt } = loadConfig({ ...base, TARE_MQTT_URL: url });
  assert.equal(mqtt?.url, url.trim());
  for (const [env, variable] of [
    [{ TARE_MQTT_URL: "http://broker.example" }, "TARE_MQTT_URL"],
    [{ TARE_MQTT_USERNAME: "example" }, "TARE_MQTT_PASSWORD"],
  ] as const)
    assert.throws(() => loadConfig({ ...base, ...env }), {
      message: new RegExp(`^${variable}`),
    });

  const engine = createHttpServer((_request, response) =>
    response.end('{"status":"ok"}'),
  ).listen(0, "127.0.0.1");
  await once(engine, "listening");
  context.after(() => engine.close());
  const script = new URL("../scripts/import.mts", import.meta.url).pathname;
  const port = String((engine.address() as AddressInfo).port);
  const result = await promisify(execFile)(
    process.execPath,
    [script, "--user", "example", "--weight", "missing.json"],
    { env: { ...process.env, DATABASE_URL: ":memory:", PORT: port } },
  ).catch((error: { stderr: string }) => error);
  assert.deepEqual(JSON.parse(result.stderr), { code: "engine_running" });
});

test("medication sensor follows the dose clock, replays and removes retained messages", async (context) => {
  const harness = await setup(context);
  const {
    admin,
    send,
    install,
    retained,
    settle,
    clock,
    publisher,
    database,
    published,
  } = harness;
  const refusals: (string | undefined)[] = [];
  publisher.addProvider(
    medicationProvider({
      database,
      publisher,
      clock,
      log: (_code, detail) => refusals.push(detail),
    }),
  );
  await send(
    admin.request,
    "/api/me",
    { timezone: "UTC", day_start_hour: 4 },
    "PATCH",
  );
  clock.now().setTime(Date.parse("2026-01-01T07:00:00Z"));
  const { medication } = await send(admin.request, "/api/medications/save", {
    name: "Example Drops",
    days: ["thu", "fri"],
    times: ["08:10"],
  });
  const topic = `tare/${install}/${admin.user.id}/medication_${medication.id}`;
  const discovery = `homeassistant/sensor/tare_${install}_${admin.user.id}/medication_${medication.id}/config`;
  const state = (messages: Retained) =>
    JSON.parse(messages.get(topic) ?? "null");
  const expect = (status: string) =>
    settle((messages) => state(messages)?.state === status);
  const step = (at: string) => {
    clock.now().setTime(Date.parse(at));
    for (const timer of [...clock.timers])
      if (timer.at <= clock.now().getTime()) {
        clock.timers.delete(timer);
        timer.callback();
      }
  };
  await expect("scheduled");
  assert.equal(
    JSON.parse((await retained()).get(discovery) ?? "{}").name,
    "Example Drops",
  );

  for (const [at, status] of [
    ["2026-01-01T08:10:00Z", "due"],
    ["2026-01-01T09:10:00Z", "late"],
  ] as const) {
    step(at);
    await expect(status);
  }
  const late = state(await retained());
  assert.equal(late.late_count, 1);
  assert.equal(late.next_dose_at, "2026-01-01T08:10:00.000Z");
  assert.equal(late.every_days, null);
  const weekly = await send(admin.request, "/api/medications/save", {
    name: "Example Weekly",
    every_days: 7,
    times: ["20:00"],
  });
  const weeklyTopic = `tare/${install}/${admin.user.id}/medication_${weekly.medication.id}`;
  await settle(
    (messages) =>
      JSON.parse(messages.get(weeklyTopic) ?? "null")?.every_days === 7,
  );
  await send(admin.request, "/api/medications/holds/save", {
    medication_id: medication.id,
    from_date: "2026-01-02",
    to_date: "2026-01-02",
  });
  const watcher = await connectAsync(`mqtt://127.0.0.1:${harness.port}`);
  context.after(() => watcher.endAsync(true));
  const command = medicationPressTopic(install, admin.user.id);
  const press = JSON.stringify({ dose_key: late.next_dose_key });
  await watcher.publishAsync(command, press, { qos: 1 });
  await expect("taken");
  const taken = async () =>
    (await send(admin.request, "/api/today", undefined, "GET")).doses;
  const beforePress = await taken();
  assert.equal(
    beforePress.find((dose: { status: string }) => dose.status === "taken")
      .public_key,
    late.next_dose_key,
  );
  await watcher.publishAsync(command, press, { qos: 1 });
  while (!refusals.length) await setImmediate();
  assert.deepEqual(refusals, ["dose_exists"]);
  assert.deepEqual(await taken(), beforePress);

  const before = published.length;
  for (const peer of Object.values(harness.broker.clients))
    if (peer.id === `tare-${install}`) peer.conn.destroy();
  while (!published.slice(before).includes(`${harness.status} online`))
    await setImmediate();
  assert.ok(
    published.slice(before).some((line) => line.startsWith(`${topic} `)),
  );

  step("2026-01-02T08:10:00Z");
  await expect("held");
  await send(admin.request, "/api/medications/save", {
    id: medication.id,
    active: false,
  });
  await settle((messages) => !messages.has(topic) && !messages.has(discovery));
});

test("uncooked containers have no button, reject late presses, and get a button after prep", async (context) => {
  const harness = await setup(context);
  const { admin, database, install, clock, publisher } = harness;
  await planDay(database, admin, "UTC");
  const { batchId, foodId, containerIds } = seedBatch(database, admin.user.id);
  const item = Number(
    database
      .prepare(
        "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) SELECT user_id, '2026-01-01', id, 0, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM day_templates WHERE user_id = ?",
      )
      .run(foodId, admin.user.id).lastInsertRowid,
  );
  database
    .prepare("UPDATE prep_containers SET planned_item_id = ? WHERE id = ?")
    .run(item, containerIds[0]);
  publisher.addProvider(
    createMealButtons({ database, clock, publisher, stock: disabledStock })
      .provider,
  );
  await harness.settle((now) => now.get(harness.status) === "online");
  const { flushed, press } = await brokerPresses(
    context,
    harness,
    planPressTopic(install, admin.user.id),
    pressResultTopic(install, admin.user.id),
  );
  await flushed();
  const buttonPrefix = `homeassistant/button/tare_${install}_${admin.user.id}/plan_${item}_`;
  assert.equal(
    [...(await harness.retained()).keys()].some((topic) =>
      topic.startsWith(buttonPrefix),
    ),
    false,
  );
  const revision = database
    .prepare("SELECT revision FROM planned_items WHERE id = ?")
    .pluck()
    .get(item);
  const payload = JSON.stringify({ item_id: item, revision, action: "ate" });
  await press(payload, "container_not_prepped");
  assert.equal(
    database
      .prepare("SELECT state FROM planned_items WHERE id = ?")
      .pluck()
      .get(item),
    "planned",
  );
  await buyBatch(admin, batchId);
  const prepped = await admin.request("/api/plan/batch/prepped", {
    method: "POST",
    body: JSON.stringify({
      batch_id: batchId,
      mutation_id: crypto.randomUUID(),
    }),
  });
  assert.equal(prepped.status, 201);
  const button = `${buttonPrefix}ate/config`;
  await harness.settle((retained) => retained.has(button));
  assert.equal(
    JSON.parse((await harness.retained()).get(button) ?? "{}").payload_press,
    payload,
  );
});
