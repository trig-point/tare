import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import {
  agentChatCardPath,
  agentChatPath,
  chatCardConfirm,
  chatCardEdit,
  chatStart,
  chatStop,
  chatTarget,
} from "./chat-contract.ts";
import type { AgentTurnRunner } from "./chat-runner.ts";
import { foodRequestBytes } from "./food-contract.ts";
import { runFoodTurn } from "./food-turn.ts";

const afterId = z.coerce.number().int().nonnegative();
const body = bodyLimit({
  maxSize: foodRequestBytes,
  onError: (context) =>
    context.json({ error: { code: "body_too_large" } }, 413),
});

function parse<Schema extends z.ZodType>(schema: Schema, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) throw new OperationError(400, "invalid_request");
  return result.data;
}

export function mountAgentChat(
  app: Hono<AuthEnv>,
  deps: OperationDependencies,
  runner: AgentTurnRunner,
) {
  const guards = photoGuards(deps);
  app.on(["GET"], [agentChatPath], ...guards, (context) =>
    context.json(
      runner.read(
        currentPerson(context),
        parse(afterId, context.req.query("after") ?? 0),
      ),
    ),
  );
  app.on(
    ["POST"],
    [`${agentChatPath}/turn`],
    ...guards,
    body,
    async (context) => {
      const input = parse(
        chatStart,
        await context.req.json().catch(() => undefined),
      );
      const person = currentPerson(context);
      const identity = { person, credential: context.get("credential") };
      const turn = runner.start(
        person,
        input,
        (driver, messages, signal, rows) =>
          runFoodTurn({
            deps,
            identity,
            driver,
            messages,
            call: { signal },
            rows,
          }),
      );
      return context.json(turn, turn.state === "finished" ? 200 : 202);
    },
  );
  app.on(["PATCH"], [agentChatCardPath], ...guards, body, async (context) => {
    const input = parse(
      chatCardEdit,
      await context.req.json().catch(() => undefined),
    );
    return context.json(runner.editCard(currentPerson(context), input));
  });
  app.on(
    ["POST"],
    [`${agentChatCardPath}/confirm`],
    ...guards,
    body,
    async (context) => {
      const input = parse(
        chatCardConfirm,
        await context.req.json().catch(() => undefined),
      );
      return context.json(runner.confirmCard(currentPerson(context), input));
    },
  );
  app.on(
    ["POST"],
    [`${agentChatPath}/stop`],
    ...guards,
    body,
    async (context) => {
      const input = parse(
        chatStop,
        await context.req.json().catch(() => undefined),
      );
      runner.stop(currentPerson(context), input.chat_id, input.turn_id);
      return context.body(null, 204);
    },
  );
  for (const [method, path] of [
    ["POST", `${agentChatPath}/new`],
    ["DELETE", agentChatPath],
  ] as const) {
    app.on([method], [path], ...guards, body, async (context) => {
      const input = parse(
        chatTarget,
        await context.req.json().catch(() => undefined),
      );
      await runner.reset(
        currentPerson(context),
        input.chat_id,
        method === "DELETE",
      );
      return context.body(null, 204);
    });
  }
}
