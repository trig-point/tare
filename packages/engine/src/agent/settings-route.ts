import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import { clearAgentSettings } from "../queries/agent-settings/clear-agent-settings.ts";
import { readVendorJson } from "../sources/vendor-request.ts";
import { agentCompletion } from "./client.ts";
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

const schemas = { connection_check: z.strictObject({}) };
const tools = { schemas, parameters: schemas };
const providerError = z.object({ error: z.object({ code: z.string() }) });
type TestStatus = z.infer<typeof agentSettingsTestResult>["status"];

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
      let status: TestStatus = "test_failed";
      const result = await agentCompletion(
        model,
        tools,
        [
          {
            role: "user",
            content: "Call connection_check to verify this connection.",
          },
        ],
        agentEgress(deps.config, model),
        context.req.raw.signal,
        10_000,
        async (url, init) => {
          let response: Response;
          try {
            response = await fetch(url, init);
          } catch (error) {
            status = "unreachable";
            throw error;
          }
          if (response.status === 401 || response.status === 403)
            status = "bad_key";
          if (response.status === 400 || response.status === 404) {
            const body = providerError.safeParse(
              await readVendorJson(response, init?.signal ?? undefined).catch(
                () => null,
              ),
            );
            if (body.data?.error.code === "model_not_found")
              status = "unknown_model";
          }
          return response;
        },
      );
      return context.json({
        status:
          result.status === "ok" &&
          result.calls.some(({ kind }) => kind === "valid")
            ? "ok"
            : status,
      });
    },
  );
}
