import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { proposeCard } from "../src/agent/chat-card.ts";
import { decodeProgress } from "../src/agent/chat-store.ts";
import { agentLimits } from "../src/agent/contract.ts";
import { buildDefinition } from "../src/agent/definition.ts";
import { loadConfig } from "../src/config.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { queueChatDeletion } from "../src/queries/agent-chat/queue-chat-deletion.ts";
import { selectChat } from "../src/queries/agent-chat/select-chat.ts";
import { markBackup } from "../src/queries/pantry/mark-backup.ts";
import { cookie, fixture, rejection, requestedWith } from "./auth-support.ts";
import fixtures from "./fixtures/harborwall-v1/conformance-fixtures.json" with {
  type: "json",
};
import { test } from "./support/hang-ceiling.ts";

const env = {
  TARE_SESSION_DAYS: "365",
  DATABASE_URL: ":memory:",
  TARE_SECRETS_KEY: Buffer.alloc(32, 5).toString("base64"),
};
const settings = "/api/settings/agent";
const chatPath = "/api/agent/chat";
const appKey = "invented-harborwall-key";
const access = {
  clientId: "invented-access-id",
  secret: "invented-access-secret",
};
const idHeader = "x-harborwall-app-user-id";

test("saved Harborwall chat keeps its history on refused starts and queues remote deletions", async (context) => {
  let matchingDefinition = false;
  let beforeStart: "online" | "unreachable" | "offline" = "online";
  let startError: { status: number; code: string } | undefined;
  let wrongNewPin = false;
  let throttle = false;
  const deleting = Promise.withResolvers<void>();
  const releaseDelete = Promise.withResolvers<void>();
  const users = new Set<string>();
  const deleted: string[] = [];
  let serveFailure: unknown;
  const { valid } = fixtures;
  const { appId, definitionVersion, sourceHash } = buildDefinition();
  const server = createServer((incoming, outgoing) => {
    const respond = (payload: unknown, status = 200) =>
      outgoing
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(payload));
    try {
      assert.equal(incoming.headers.authorization, `Bearer ${appKey}`);
      assert.equal(incoming.headers["cf-access-client-id"], access.clientId);
      assert.equal(incoming.headers["cf-access-client-secret"], access.secret);
      const user = incoming.headers[idHeader];
      assert.equal(typeof user, "string");
      assert.match(String(user), /^[0-9a-f-]{36}$/);
      users.add(String(user));
      if (incoming.method === "DELETE") {
        const id = incoming.url?.split("/").at(-1) ?? assert.fail();
        assert.equal(incoming.url, `/api/app/v1/conversations/${id}`);
        assert.equal(queued(id), 1);
        deleted.push(id);
        if (id === "running-delivery") {
          deleting.resolve();
          void releaseDelete.promise.then(() =>
            respond(
              { error: { code: "internal_error", message: "Unavailable" } },
              500,
            ),
          );
          return;
        }
        return respond(
          { error: { code: "not_found", message: "Missing" } },
          404,
        );
      }
      const wire = "/api/app/v1";
      if (incoming.url === `${wire}/conversations`)
        return respond(
          {
            ...valid.conversation[0],
            appId,
            definitionVersion,
            sourceHash: wrongNewPin ? "old" : sourceHash,
          },
          201,
        );
      if (incoming.url === `${wire}/conversations/replaced`)
        return respond(
          { error: { code: "not_found", message: "Missing" } },
          404,
        );
      if (incoming.url === `${wire}/conversations/chat`)
        return respond({
          ...valid.conversation[3],
          appId,
          definitionVersion,
          sourceHash,
        });
      if (
        incoming.url === `${wire}/conversations/chat/turns` &&
        beforeStart === "offline"
      )
        return respond(
          { error: { code: "worker_node_offline", message: "Offline" } },
          503,
        );
      if (incoming.url === `${wire}/conversations/chat/turns`) {
        if (throttle)
          return respond(
            { error: { code: "rate_limited", message: "Refused" } },
            429,
          );
        if (startError) {
          if (startError.status === 429 || startError.status === 502)
            setNow(
              new Date(
                Date.parse(initialTime) + agentLimits.turnMs,
              ).toISOString(),
            );
          return respond(
            { error: { code: startError.code, message: "Refused" } },
            startError.status,
          );
        }
        return respond(valid.createTurnResponse[0]);
      }
      if (incoming.url === `${wire}/conversations/chat/events?afterEventId=0`)
        return respond({
          events: ["text_delta", "turn_done"].map((type, index) => ({
            ...valid.eventEnvelope[0],
            eventId: index + 1,
            event: valid.event.find((entry) => entry.type === type),
          })),
        });
      assert.equal(incoming.url, `${wire}/capabilities`);
      if (beforeStart === "unreachable") return incoming.socket.destroy();
      return respond({
        ...valid.capabilities[0],
        appId,
        definitionVersion,
        sourceHash: matchingDefinition ? sourceHash : "old",
      });
    } catch (error) {
      serveFailure ??= error;
      return respond({ error: { code: "internal_error" } }, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  context.after(() => {
    server.closeAllConnections();
    server.close();
    assert.ifError(serveFailure);
  });
  await once(server, "listening");
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const initialTime = "2026-01-01T00:00:00.000Z";
  const { app, signIn, database, setNow, admin } = fixture(context, {
    config: loadConfig(env),
    harborwallAvailable: true,
  });
  const queued = (id: string) =>
    database
      .prepare(
        "SELECT count(*) FROM agent_chat_deletions WHERE conversation_id = ?",
      )
      .pluck()
      .get(id);
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const send = async (method: string, target: string, body?: object) =>
    app.request(target, { method, headers, body: JSON.stringify(body) });
  const draft = { driver: "harborwall", address };
  const save = (body: object) => send("PUT", settings, body);
  const current = () =>
    send("GET", settings).then((response) => response.json());
  assert.equal((await save({ ...draft, api_key: appKey, access })).status, 200);
  matchingDefinition = true;
  const changed = { ...draft, address: `${address}/different` };

  const readChat = async () => (await send("GET", chatPath)).json();
  let { chat_id } = await readChat();
  async function start() {
    const response = await send("POST", `${chatPath}/turn`, {
      chat_id,
      client_message_id: randomUUID(),
      text: "Example meal",
    });
    assert.equal(response.status, 202);
    return (await response.json()).id;
  }
  async function finished() {
    let chat = await readChat();
    while (chat.turn?.state !== "finished") {
      await setImmediate(undefined, { signal: context.signal });
      chat = await readChat();
    }
    return chat;
  }
  async function turn() {
    await start();
    return finished();
  }
  for (const [status, code, expected] of [
    [503, "worker_node_offline", "agent_failed"],
    [503, "claude_route_unavailable", "agent_failed"],
    [429, "rate_limited", "agent_rate_limited"],
    [401, "invalid_api_key", "agent_key_required"],
    [413, "payload_too_large", "agent_invalid_response"],
    [400, "invalid_request", "agent_failed"],
    [409, "definition_mismatch", "agent_definition_mismatch"],
    [201, "wrong_pin", "agent_definition_mismatch"],
  ] as const) {
    await context.test(
      `first start refused with ${code} keeps the conversation for Delete`,
      async () => {
        startError = status === 201 ? undefined : { status, code };
        wrongNewPin = status === 201;
        const rejected = await turn();
        startError = undefined;
        wrongNewPin = false;
        setNow(initialTime);
        const priorDeletes = deleted.length;
        assert.equal((await send("DELETE", chatPath, { chat_id })).status, 204);
        ({ chat_id } = await readChat());
        assert.equal(rejected.turn.result.status, expected);
        assert.equal(rejected.history_from, 0);
        assert.deepEqual(
          rejected.messages.map(({ role }: { role: string }) => role),
          ["user"],
        );
        assert.deepEqual(deleted.slice(priorDeletes), ["chat"]);
        assert.equal(queued("chat"), 0);
      },
    );
  }
  assert.equal((await turn()).turn.result.reply, "Hello");
  const priorDeletes = deleted.length;
  assert.equal((await send("DELETE", chatPath, { chat_id })).status, 204);
  assert.deepEqual(deleted.slice(priorDeletes), ["chat"]);
  deleted.length = 0;
  ({ chat_id } = await readChat());
  assert.equal((await turn()).turn.result.reply, "Hello");
  for (const state of ["unreachable", "offline", "mismatch"] as const) {
    beforeStart = state === "mismatch" ? "online" : state;
    matchingDefinition = state !== "mismatch";
    const rejected = await turn();
    assert.equal(
      rejected.turn.result.status,
      state === "mismatch" ? "agent_definition_mismatch" : "agent_failed",
    );
    assert.equal(rejected.history_from, 0, state);
    assert.ok(
      rejected.messages.every(
        ({ role }: { role: string }) => role !== "divider",
      ),
      state,
    );
  }
  matchingDefinition = true;
  await context.test(
    "Stop during throttling keeps the conversation and history",
    async (scenario) => {
      const refused = Promise.withResolvers<void>();
      const fetcher = globalThis.fetch;
      scenario.mock.method(
        globalThis,
        "fetch",
        async (...args: Parameters<typeof fetch>) => {
          const response = await fetcher(...args);
          if (response.status === 429) refused.resolve();
          return response;
        },
      );
      throttle = true;
      const turn_id = await start();
      try {
        await refused.promise;
        await setImmediate(undefined, { signal: context.signal });
        assert.equal(
          (await send("POST", `${chatPath}/stop`, { chat_id, turn_id })).status,
          204,
        );
        const stopped = await finished();
        assert.equal(stopped.turn.result.status, "aborted");
        assert.equal(stopped.history_from, 0);
        const chat = selectChat(database, { user_id: admin.id });
        assert.equal(decodeProgress(chat?.progress ?? null)?.chat, "chat");
        await app.cleanAgentChats();
        assert.deepEqual(deleted, []);
      } finally {
        throttle = false;
        deleted.length = 0;
      }
    },
  );
  const attach = (id: string) =>
    assert.equal(
      database
        .prepare(
          "UPDATE agent_chats SET remote_address = ?, progress = ? WHERE id = ?",
        )
        .run(
          address,
          JSON.stringify({ kind: "chat", chat: id, event: 1 }),
          chat_id,
        ).changes,
      1,
    );
  attach("restored");
  const activeMessage = database
    .prepare(
      "INSERT INTO agent_chat_messages (chat_id, role, content, created_at) VALUES (?, 'user', 'Example', ?)",
    )
    .run(chat_id, "2026-01-01T00:00:00.000Z").lastInsertRowid;
  database
    .prepare(
      "INSERT INTO agent_chat_turns (id, chat_id, client_message_id, state) VALUES (?, ?, 'pending', 'running')",
    )
    .run(activeMessage, chat_id);
  await rejection(await save(changed), 409, "turn_active");
  markBackup(database);
  recoverRequests(database, {
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  assert.equal((await current()).pending_deletions, 1);
  await app.cleanAgentChats();
  assert.deepEqual(deleted, ["restored"]);
  assert.equal((await current()).pending_deletions, undefined);
  ({ chat_id } = await readChat());
  attach("new-chat");
  assert.equal(
    (await send("POST", `${chatPath}/new`, { chat_id })).status,
    204,
  );
  await app.cleanAgentChats();
  await context.test(
    "a replaced conversation and an uncertain submit add one divider",
    async () => {
      const before = (await readChat()).messages.at(-1)?.id ?? 0;
      attach("replaced");
      startError = { status: 502, code: "bad_gateway" };
      const rejected = await turn();
      startError = undefined;
      setNow(initialTime);
      assert.equal(rejected.turn.result.status, "agent_failed");
      assert.equal(
        rejected.messages.filter(
          ({ role, id }: { role: string; id: number }) =>
            role === "divider" && id > before,
        ).length,
        1,
      );
    },
  );
  await app.cleanAgentChats();
  ({ chat_id } = await readChat());
  attach("expired");
  database
    .prepare(
      "INSERT INTO agent_chat_messages (chat_id, role, content, created_at) VALUES (?, 'user', 'Example', ?)",
    )
    .run(chat_id, "2026-01-01T00:00:00.000Z");
  setNow("2026-02-02T00:00:00.000Z");
  await app.cleanAgentChats();
  ({ chat_id } = await readChat());
  assert.equal((await turn()).turn.result.reply, "Hello");
  const chat = selectChat(database, { user_id: admin.id });
  assert.ok(chat);
  proposeCard(database, chat, [
    {
      words: "Example food",
      reference: null,
      servings: 1,
      food: null,
      on_hand: null,
    },
  ]);
  for (const conversation_id of ["running-delivery", "unreached"])
    queueChatDeletion(database, {
      user_id: admin.id,
      address,
      conversation_id,
    });
  const expiry = new AbortController();
  const timeout = AbortSignal.timeout;
  const deletionDeadline = context.mock.method(
    AbortSignal,
    "timeout",
    (ms: number) => (ms === 2_000 ? expiry.signal : timeout(ms)),
  );
  const deletionLog = context.mock.method(console, "error", () => {});
  const delivery = app.cleanAgentChats();
  await deleting.promise;
  deletionDeadline.mock.restore();
  const saving = save(changed);
  try {
    while ((await current()).address === address)
      await setImmediate(undefined, { signal: context.signal });
    assert.equal(queued("chat"), 1);
    assert.equal(queued("unreached"), 1);
  } finally {
    expiry.abort();
    releaseDelete.resolve();
  }
  const updated = await saving;
  await delivery;
  assert.equal(updated.status, 200);
  assert.ok(deleted.includes("new-chat"));
  assert.ok(deleted.includes("expired"));
  assert.deepEqual(deleted.slice(-3).sort(), [
    "chat",
    "running-delivery",
    "unreached",
  ]);
  const view = await updated.json();
  assert.equal(view.pending_deletions, 1);
  assert.deepEqual(
    deletionLog.mock.calls.map(({ arguments: args }) => args),
    [["agent_chat_deletion_failed"]],
  );
  assert.equal(view.key_status, "missing");
  assert.ok(!JSON.stringify(view).includes(appKey));
  assert.equal(
    (await save({ ...changed, api_key: appKey, access })).status,
    200,
  );
  assert.equal(users.size, 1);
  setNow("2026-02-03T00:00:00.000Z");
  const nextDay = await readChat();
  assert.equal(nextDay.card?.read_only, true);
  assert.equal(
    nextDay.messages.filter(({ role }: { role: string }) => role === "divider")
      .length,
    1,
  );
});
