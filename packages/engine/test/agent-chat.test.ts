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
import type { AgentDriver } from "../src/agent/driver.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { insertMessage } from "../src/queries/agent-chat/insert-message.ts";
import { countUsers } from "../src/queries/count-users.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import {
  cookie,
  credentials,
  dummyHash,
  requestedWith,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, pantryHarness } from "./support/pantry-fake.ts";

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

function workspace(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tare-agent-chat-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return (name: string) => join(directory, name);
}

async function setup(
  context: TestContext,
  file: string,
  driver: Partial<AgentDriver>,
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
  let definition = "fixture";
  const resolveChatDriver = () => ({
    kind: "available" as const,
    definition,
    driver: {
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
  });
  const options = {
    database: connection.database,
    config: loadConfig({ DATABASE_URL: file }),
    clock: { now: () => new Date(nowAt) },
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
  const signIn = async () =>
    cookie(
      await fetch(`${base}/api/session`, {
        method: "POST",
        headers: { ...requestedWith, Connection: "close" },
        body: JSON.stringify(credentials),
      }),
    );
  let session = await signIn();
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
    setDefinition: (value: string) => {
      definition = value;
    },
    cleanup: app.cleanAgentChats,
    reconnect: async () => {
      session = await signIn();
    },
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
  const afterChange = await app.read();
  assert.ok(afterChange.history_from > afterDay.history_from);
  assert.equal((await app.change("/new", { chat_id })).status, 204);
  assert.ok((await app.read()).history_from > afterChange.history_from);
  assert.equal((await app.change("", { chat_id }, "DELETE")).status, 204);
  const fresh = await app.read();
  assert.notEqual(fresh.chat_id, chat_id);
  assert.deepEqual(fresh.messages, []);
  app.setNow("2026-02-01T04:00:00.000Z");
  assert.equal(app.cleanup(), "agent_chats_deleted:1");
  await app.reconnect();
  assert.notEqual((await app.read()).chat_id, fresh.chat_id);
});

test("Startup settles the in-flight snapshot through HTTP without starting another turn", async (context) => {
  const file = workspace(context);
  const saved = Promise.withResolvers<void>();
  const app = await setup(context, file("before.db"), {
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

test("Shutdown stops the active driver before closing the SQLite file", async (context) => {
  const saved = Promise.withResolvers<void>();
  const file = workspace(context)("shutdown.db");
  let stopped = false;
  const app = await setup(context, file, {
    async runTurn(request, save) {
      await save(progress);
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
    async stop(current) {
      assert.deepEqual(current, progress);
      assert.equal(app.database.open, true);
      stopped = true;
      await new Promise<never>(() => {});
    },
  });
  const { chat_id } = await app.read();
  const started = await app.start(chat_id, first);
  assert.equal(started.status, 202);
  const { id } = await started.json();
  await saved.promise;
  assert.equal(
    (await app.change("/stop", { chat_id, turn_id: id + 1 })).status,
    204,
  );
  assert.equal((await app.read()).turn?.state, "running");
  await app.close();
  assert.equal(stopped, true);
  const restarted = await setup(context, file, {});
  assert.equal((await restarted.read()).turn?.result?.status, "aborted");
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
