import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { buildDefinition } from "../src/agent/definition.ts";
import { loadConfig } from "../src/config.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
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
        if (id !== "old-address")
          return respond(
            { error: { code: "not_found", message: "Missing" } },
            404,
          );
        return respond({
          deleted: true,
          conversationId: id,
          purgeStatus: "purge_pending",
        });
      }
      const wire = "/api/app/v1";
      if (incoming.url === `${wire}/conversations`)
        return respond(
          { ...valid.conversation[0], appId, definitionVersion, sourceHash },
          201,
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
      if (incoming.url === `${wire}/conversations/chat/turns`)
        return respond(valid.createTurnResponse[0]);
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
  const { app, signIn, database, setNow } = fixture(context, {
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
  async function turn() {
    const response = await send("POST", `${chatPath}/turn`, {
      chat_id,
      client_message_id: randomUUID(),
      text: "Example meal",
    });
    assert.equal(response.status, 202);
    let chat = await readChat();
    while (chat.turn?.state !== "finished") {
      await setImmediate(undefined, { signal: context.signal });
      chat = await readChat();
    }
    return chat;
  }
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
  ({ chat_id } = await readChat());
  attach("delete-chat");
  assert.equal((await send("DELETE", chatPath, { chat_id })).status, 204);
  assert.notEqual((await readChat()).chat_id, chat_id);
  assert.ok(deleted.includes("delete-chat"));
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
  attach("old-address");
  const updated = await save(changed);
  assert.equal(updated.status, 200);
  assert.ok(deleted.includes("new-chat"));
  assert.ok(deleted.includes("expired"));
  assert.ok(deleted.includes("old-address"));
  const view = await updated.json();
  assert.equal(view.pending_deletions, 1);
  assert.equal(view.key_status, "missing");
  assert.ok(!JSON.stringify(view).includes(appKey));
  assert.equal(users.size, 1);
});
