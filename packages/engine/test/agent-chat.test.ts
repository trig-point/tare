import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { serve } from "@hono/node-server";
import {
  chatSnapshot,
  agentChatPath as path,
} from "../src/agent/chat-contract.ts";
import type { AgentDriver, AgentTurnRequest } from "../src/agent/driver.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { readGroceryBatch } from "../src/grocery/batch-store.ts";
import { resolveGrocyOwner } from "../src/grocy/config.ts";
import { insertMessage } from "../src/queries/agent-chat/insert-message.ts";
import { insertTurn } from "../src/queries/agent-chat/insert-turn.ts";
import { selectToolCall } from "../src/queries/agent-chat/select-tool-call.ts";
import { updateTurnProgress } from "../src/queries/agent-chat/update-turn-progress.ts";
import { countUsers } from "../src/queries/count-users.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import {
  cookie,
  credentials,
  dummyHash,
  requestedWith,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  pantryHarness,
} from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";

const now = "2026-01-01T00:00:00.000Z";
const progress = {
  kind: "turn",
  chat: "example-chat",
  turn: "example-turn",
  event: 1,
} as const;
const reply = { status: "ok", reply: "Example reply", limit: null } as const;
const first = "b5a63ee9-f6c1-43b9-83d2-7fb2cbb5dd55";
const other = "fb74350e-6f34-400b-86a6-a93624722973";
const third = "e09e708c-68d9-40f7-a9d1-5ff10be2d28e";
const testKey = "invented-model-placeholder";

function workspace(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tare-agent-chat-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return (name: string) => join(directory, name);
}

async function setup(
  context: TestContext,
  file: string,
  driver: Partial<AgentDriver>,
  withPantry = false,
) {
  const connection = openDatabase(file);
  if (!countUsers(connection.database)?.count)
    insertAccount(connection.database, {
      username: credentials.username,
      password_hash: "fixture",
      access_email: null,
      timezone: "UTC",
      is_admin: 1,
      created_at: now,
    });
  let nowAt = now;
  let definition: string | null = "fixture";
  const resolveChatDriver = () =>
    definition === null
      ? { kind: "unavailable" as const, status: "agent_key_required" }
      : {
          kind: "available" as const,
          definition,
          driver: {
            history: "local",
            async runTurn() {
              assert.fail("Unexpected turn");
            },
            async settle() {
              assert.fail("Unexpected settlement");
            },
            async stop() {},
            async test() {},
            async deleteChat() {},
            ...driver,
          } satisfies AgentDriver,
        };
  const clock = { now: () => new Date(nowAt) };
  const pantry = withPantry
    ? createPantryService({
        database: connection.database,
        config: grocy,
        ownerId: resolveGrocyOwner(connection.database, grocy),
        clock,
      })
    : undefined;
  const options = {
    database: connection.database,
    config: {
      ...loadConfig({
        DATABASE_URL: file,
        TARE_SESSION_DAYS: "365",
        TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
        TARE_AGENT_MODEL: "fixture",
        TARE_AGENT_MODEL_API_KEY: testKey,
      }),
      grocy: withPantry ? grocy : null,
    },
    clock,
    pantry,
    stock: withPantry ? disabledStock : undefined,
    dummyHash,
    verifyPassword: async () => true,
    resolveChatDriver,
  };
  const app = createApp(options);
  const listening = Promise.withResolvers<number>();
  const server = serve(
    { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
    ({ port }) => listening.resolve(port),
  );
  const base = `http://127.0.0.1:${await listening.promise}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await app.stopAgentChat();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      connection.close();
    }
  };
  context.after(close);
  app.startAgentChat();
  const session = cookie(
    await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { ...requestedWith, Connection: "close" },
      body: JSON.stringify(credentials),
    }),
  );
  const call = (suffix = "", init: RequestInit = {}) =>
    fetch(`${base}${path}${suffix}`, {
      ...init,
      headers: {
        ...requestedWith,
        Connection: "close",
        Cookie: session,
        "Content-Type": "application/json",
      },
    });
  const read = async (after?: number) => {
    const response = await call(after === undefined ? "" : `?after=${after}`);
    assert.equal(response.status, 200);
    return chatSnapshot.parse(await response.json());
  };
  const start = (
    chat_id: number,
    client_message_id: string,
    text = "Example food",
  ) =>
    call("/turn", {
      method: "POST",
      body: JSON.stringify({ chat_id, client_message_id, text, rows: [] }),
    });
  const change = (suffix: string, body: object, method = "POST") =>
    call(suffix, { method, body: JSON.stringify(body) });
  return {
    read,
    start,
    change,
    close,
    database: connection.database,
    setNow: (value: string) => {
      nowAt = value;
    },
    setDefinition: (value: string | null) => {
      definition = value;
    },
    cleanup: app.cleanAgentChats,
  };
}

async function finished(
  app: Awaited<ReturnType<typeof setup>>,
  signal: AbortSignal,
) {
  while (true) {
    signal.throwIfAborted();
    const snapshot = await app.read();
    if (snapshot.turn?.state === "finished")
      return { ...snapshot, turn: snapshot.turn };
    await setImmediate(undefined, { signal });
  }
}

test("A disconnected tab gets its reply on return and a second tab cannot start a turn", async (context) => {
  const gate = Promise.withResolvers<void>();
  let runs = 0;
  const app = await setup(context, workspace(context)("chat.db"), {
    async runTurn(request, save) {
      runs++;
      await save(progress);
      await gate.promise;
      assert.equal(request.budget.signal.aborted, false);
      return reply;
    },
  });
  const { chat_id } = await app.read();
  try {
    const started = await app.start(chat_id, first);
    const [retried, conflict] = await Promise.all([
      app.start(chat_id, first),
      app.start(chat_id, other),
    ]);
    assert.equal(started.status, 202);
    assert.equal(retried.status, 202);
    assert.equal((await started.json()).id, (await retried.json()).id);
    assert.equal(conflict.status, 409);
    assert.equal(
      (await app.start(chat_id, first, "Different text")).status,
      409,
    );
  } finally {
    gate.resolve();
  }
  const snapshot = await finished(app, context.signal);
  assert.equal(runs, 1);
  assert.deepEqual(
    snapshot.messages.map(({ content }) => content),
    ["Example food", reply.reply],
  );
  app.setDefinition(null);
  assert.equal((await app.read()).history_from, snapshot.history_from);
  app.setDefinition("fixture");
  const lastId = snapshot.messages.at(-1)?.id;
  assert.ok(lastId);
  assert.deepEqual((await app.read(lastId)).messages, []);
  app.database.prepare("UPDATE users SET day_start_hour = 4").run();
  app.setNow("2026-01-01T03:59:00.000Z");
  const beforeDay = await app.read();
  app.setNow("2026-01-01T04:00:00.000Z");
  const afterDay = await app.read(beforeDay.history_from);
  assert.ok(afterDay.history_from > beforeDay.history_from);
  assert.equal(afterDay.messages.at(-1)?.role, "divider");
  app.setDefinition("changed");
  assert.equal((await app.read()).history_from, afterDay.history_from);
  assert.equal((await app.change("/new", { chat_id })).status, 204);
  assert.equal((await app.read()).history_from, afterDay.history_from);
  for (let day = 2; day <= 30; day++) {
    app.setNow(new Date(Date.UTC(2026, 0, day, 4)).toISOString());
    assert.equal((await app.read()).chat_id, chat_id);
  }
  assert.equal((await app.start(chat_id, other, "Recent food")).status, 202);
  await finished(app, context.signal);
  app.setNow("2026-02-01T04:00:00.000Z");
  await app.read();
  app.cleanup();
  const retained = await app.read();
  assert.equal(retained.chat_id, chat_id);
  assert.equal(retained.history_from, retained.messages.at(-1)?.id);
  assert.deepEqual(
    retained.messages.map(({ content }) => content),
    ["Recent food", reply.reply, ""],
  );
  assert.equal((await app.start(chat_id, first, "Recent retry")).status, 202);
  await finished(app, context.signal);
  assert.equal((await app.change("", { chat_id }, "DELETE")).status, 204);
  const fresh = await app.read();
  assert.notEqual(fresh.chat_id, chat_id);
  assert.deepEqual(fresh.messages, []);
  app.cleanup();
  assert.notEqual((await app.read()).chat_id, fresh.chat_id);
});

test("Startup settles the in-flight snapshot through HTTP without starting another turn", async (context) => {
  const file = workspace(context);
  const saved = Promise.withResolvers<void>();
  const app = await setup(context, file("before.db"), {
    history: "remote",
    async runTurn(request, save) {
      await save(progress);
      const propose = () =>
        request.tools.execute(
          "propose_entries",
          { rows: [{ words: "Example food", reference: null, servings: 1 }] },
          { callId: "fixture-call", reply: "", signal: request.budget.signal },
        );
      assert.deepEqual(await propose(), {
        output: { accepted: true },
        endTurn: true,
      });
      assert.deepEqual(await propose(), {
        output: { accepted: true },
        endTurn: true,
      });
      saved.resolve();
      await new Promise<void>((resolve) =>
        request.budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return reply;
    },
    async settle() {
      return { kind: "missing" };
    },
  });
  const { chat_id } = await app.read();
  assert.equal((await app.start(chat_id, first)).status, 202);
  await saved.promise;
  await app.database.backup(file("restart.db"));
  await app.close();
  const gate = Promise.withResolvers<void>();
  let settlements = 0;
  const restarted = await setup(context, file("restart.db"), {
    history: "remote",
    async settle(savedProgress) {
      settlements++;
      assert.deepEqual(savedProgress, progress);
      await gate.promise;
      return { kind: "finished", progress, outcome: reply };
    },
  });
  try {
    assert.equal((await restarted.read()).turn?.state, "settling");
    assert.equal((await restarted.start(chat_id, other)).status, 409);
  } finally {
    gate.resolve();
  }
  assert.equal(
    (await finished(restarted, context.signal)).turn.result.reply,
    reply.reply,
  );
  assert.equal(settlements, 1);
});

test("Stop keeps local history and shutdown aborts the next active turn", async (context) => {
  const startedFirst = Promise.withResolvers<void>();
  const startedAgain =
    Promise.withResolvers<Pick<AgentTurnRequest, "messages" | "context">>();
  const file = workspace(context)("shutdown.db");
  let stops = 0;
  const app = await setup(context, file, {
    async runTurn(request, save) {
      await save(progress);
      if (request.messageId === other) startedAgain.resolve(request);
      else startedFirst.resolve();
      await new Promise<void>((resolve) =>
        request.budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return reply;
    },
    async settle() {
      return { kind: "missing" };
    },
    async stop(current) {
      assert.deepEqual(current, progress);
      assert.equal(app.database.open, true);
      if (++stops === 2) await new Promise<never>(() => {});
    },
  });
  const { chat_id } = await app.read();
  const started = await app.start(chat_id, first);
  assert.equal(started.status, 202);
  const { id } = await started.json();
  await startedFirst.promise;
  assert.equal(
    (await app.change("/stop", { chat_id, turn_id: id })).status,
    204,
  );
  const stopped = await finished(app, context.signal);
  assert.equal(stopped.turn.result.status, "aborted");
  assert.equal(stopped.history_from, 0);
  assert.equal((await app.start(chat_id, other, "Another food")).status, 202);
  const next = await startedAgain.promise;
  assert.ok(
    next.context.includes(
      JSON.stringify({ role: "user", content: "Example food" }),
    ),
  );
  assert.deepEqual(
    next.messages.map(({ content }) => content),
    ["Another food"],
  );
  await app.close();
  assert.equal(stops, 2);
  const restarted = await setup(context, file, {});
  const reopened = await restarted.read();
  assert.equal(reopened.turn?.result?.status, "aborted");
  assert.equal(reopened.history_from, 0);
});

test("Requests settle an orphaned remote turn once and preserve a withheld result", async (context) => {
  const gate = Promise.withResolvers<void>();
  let settlements = 0;
  const app = await setup(context, workspace(context)("orphan.db"), {
    history: "remote",
    async runTurn(_request, save) {
      await save(progress);
      return { ...reply, reply: testKey };
    },
    async settle() {
      if (++settlements === 1) {
        await gate.promise;
        return { kind: "missing" };
      }
      return { kind: "finished", progress, outcome: reply };
    },
  });
  const { chat_id } = await app.read();
  const user = insertMessage(app.database, {
    chat_id,
    role: "user",
    content: "Orphaned request",
    created_at: now,
  });
  assert.ok(user);
  insertTurn(app.database, { id: user.id, chat_id, client_message_id: first });
  updateTurnProgress(
    app.database,
    { progress: JSON.stringify(progress) },
    { id: user.id },
  );
  app.setNow("2026-02-01T00:00:00.000Z");
  app.cleanup();
  try {
    assert.equal((await app.start(chat_id, other)).status, 409);
    assert.equal(settlements, 1);
    assert.equal((await app.read()).turn?.state, "settling");
    assert.equal((await app.start(chat_id, third)).status, 409);
    app.setNow(now);
  } finally {
    gate.resolve();
  }
  const recovered = await finished(app, context.signal);
  assert.equal(recovered.turn.result.status, "agent_incomplete");
  assert.deepEqual(
    recovered.messages.map(({ role }) => role),
    ["user", "divider"],
  );
  assert.equal(settlements, 1);
  assert.equal((await app.start(chat_id, other)).status, 202);
  assert.equal(
    (await finished(app, context.signal)).turn.result.status,
    "agent_failed",
  );
});

test("a stored turn replays a grocery tool call without executing it again", async (context) => {
  const callId = "fixture-grocery-call";
  const outputs: object[] = [];
  const app = await setup(
    context,
    workspace(context)("grocery.db"),
    {
      async runTurn(request, save) {
        await save(progress);
        const toolContext = {
          callId,
          reply: "",
          signal: request.budget.signal,
        };
        outputs.push(
          await request.tools.execute(
            "grocery_add_lines",
            { names: ["Example oat drink"] },
            toolContext,
          ),
        );
        outputs.push(
          await request.tools.execute(
            "grocery_add_lines",
            { names: ["Example oat drink"] },
            toolContext,
          ),
        );
        return reply;
      },
    },
    true,
  );
  const { chat_id } = await app.read();
  const started = await app.start(
    chat_id,
    first,
    "I bought example oat drink.",
  );
  assert.equal(started.status, 202);
  const { id } = await started.json();
  assert.equal((await finished(app, context.signal)).turn.result.status, "ok");
  const expected = { output: { lines: [1], existing: [] }, endTurn: false };
  assert.deepEqual(outputs, [expected, expected]);
  assert.equal(
    selectToolCall(app.database, { turn_id: id, call_id: callId })?.result,
    JSON.stringify(expected),
  );
  const ownerId = resolveGrocyOwner(app.database, grocy);
  assert.ok(ownerId);
  const batch = readGroceryBatch(app.database, {
    config: grocy,
    userId: ownerId,
  }).batch;
  assert.deepEqual(
    batch?.lines.map(({ draft }) => draft.name),
    ["Example oat drink"],
  );
});

test("Chat polling withholds Grocy credentials and private addresses", async (context) => {
  const { admin, database } = await pantryHarness(
    context,
    undefined,
    "fallback",
  );
  const chat = chatSnapshot.parse(await (await admin.request(path)).json());
  let after = 0;
  for (const content of [grocy.apiKey, grocy.url]) {
    const message = insertMessage(database, {
      chat_id: chat.chat_id,
      role: "assistant",
      content,
      created_at: now,
    });
    assert.ok(message);
    const response = await admin.request(`${path}?after=${after}`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: { code: "pantry_response_withheld" },
    });
    after = message.id;
  }
});
