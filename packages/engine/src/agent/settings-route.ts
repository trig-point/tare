import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import { clearAgentSettings } from "../queries/agent-settings/clear-agent-settings.ts";
import { createAgentDriver, OwnKeyTestError } from "./own-key-driver.ts";
import {
  agentEgress,
  draftModel,
  putAgentSettings,
  resolveAgentSettings,
  settingsDraft,
} from "./settings.ts";
import {
  agentSettingsPath,
  agentSettingsTestPath,
  type agentSettingsTestResult,
} from "./settings-contract.ts";

export function mountAgentSettings(
  app: Hono<AuthEnv>,
  deps: OperationDependencies,
) {
  const guards = photoGuards(deps);
  const limit = bodyLimit({
    maxSize: 8192,
    onError: (context) =>
      context.json({ error: { code: "body_too_large" } }, 413),
  });
  app.on(["GET"], [agentSettingsPath], ...guards, (context) =>
    context.json(resolveAgentSettings(deps, currentPerson(context).id).view),
  );
  app.on(["DELETE"], [agentSettingsPath], ...guards, (context) => {
    const person = currentPerson(context).id;
    clearAgentSettings(deps.database, { user_id: person });
    return context.json(resolveAgentSettings(deps, person).view);
  });
  async function readDraft(context: Context<AuthEnv>) {
    const request = settingsDraft.safeParse(
      await context.req.json().catch(() => undefined),
    );
    if (!request.success) throw new OperationError(400, "invalid_request");
    return request.data;
  }
  app.on(["PUT"], [agentSettingsPath], ...guards, limit, async (context) =>
    context.json(
      putAgentSettings(
        deps,
        currentPerson(context).id,
        await readDraft(context),
      ),
    ),
  );
  app.on(
    ["POST"],
    [agentSettingsTestPath],
    ...guards,
    limit,
    async (context) => {
      const model = draftModel(
        deps,
        currentPerson(context).id,
        await readDraft(context),
      );
      if (!model) throw new OperationError(409, "agent_key_required");
      let status: z.infer<typeof agentSettingsTestResult>["status"] = "ok";
      try {
        await createAgentDriver(model, agentEgress(deps.config, model)).test(
          context.req.raw.signal,
        );
      } catch (error) {
        if (!(error instanceof OwnKeyTestError)) throw error;
        status = error.status;
      }
      return context.json({ status });
    },
  );
}
