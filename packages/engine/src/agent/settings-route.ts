import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import { AgentDefinitionMismatch } from "./definition.ts";
import { HarborwallError } from "./harborwall-driver.ts";
import { createAgentDriver, OwnKeyTestError } from "./own-key-driver.ts";
import {
  agentEgress,
  draftDriver,
  resolveAgentSettings,
  saveSettings,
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
    maxSize: 32 * 1024,
    onError: (context) =>
      context.json({ error: { code: "body_too_large" } }, 413),
  });
  app.on(["GET"], [agentSettingsPath], ...guards, (context) =>
    context.json(resolveAgentSettings(deps, currentPerson(context).id).view),
  );
  app.on(["DELETE"], [agentSettingsPath], ...guards, async (context) =>
    context.json(
      await saveSettings(
        deps,
        currentPerson(context).id,
        deps.clock.now().toISOString(),
      ),
    ),
  );
  async function readDraft(context: Context<AuthEnv>) {
    const request = settingsDraft.safeParse(
      await context.req.json().catch(() => undefined),
    );
    if (!request.success) throw new OperationError(400, "invalid_request");
    return request.data;
  }
  app.on(["PUT"], [agentSettingsPath], ...guards, limit, async (context) =>
    context.json(
      await saveSettings(
        deps,
        currentPerson(context).id,
        deps.clock.now().toISOString(),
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
      const draft = draftDriver(
        deps,
        currentPerson(context).id,
        await readDraft(context),
      );
      const driver =
        draft.kind === "harborwall"
          ? draft.driver
          : draft.model &&
            createAgentDriver(
              draft.model,
              agentEgress(deps.config, draft.model),
            );
      if (!driver) throw new OperationError(409, "agent_key_required");
      let status: z.infer<typeof agentSettingsTestResult>["status"] = "ok";
      try {
        await driver.test(context.req.raw.signal);
      } catch (error) {
        if (error instanceof AgentDefinitionMismatch)
          return context.json({
            status: "definition_mismatch",
            issues: error.issues,
          });
        if (error instanceof OwnKeyTestError) status = error.status;
        else if (error instanceof HarborwallError)
          status =
            error.message === "invalid_api_key"
              ? "bad_key"
              : error.message === "unreachable"
                ? "unreachable"
                : "test_failed";
        else throw error;
      }
      return context.json({ status });
    },
  );
}
