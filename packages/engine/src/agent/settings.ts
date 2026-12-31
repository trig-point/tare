import { z } from "zod";
import {
  envelopeSchema,
  openSecret,
  sealSecret,
} from "../auth/secret-envelope.ts";
import type { AgentModel, Config } from "../config.ts";
import { isPrivateServiceHost } from "../grocy/config.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { readAgentSettings } from "../queries/agent-settings/read-agent-settings.ts";
import { saveAgentSettings } from "../queries/agent-settings/save-agent-settings.ts";
import { unsafeVendorUrl } from "../sources/vendor-request.ts";
import type { agentSettingsView } from "./settings-contract.ts";

type SettingsDeps = Pick<OperationDependencies, "config" | "database">;
type View = z.infer<typeof agentSettingsView>;

const keyField = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
export const settingsDraft = z
  .strictObject({
    address: z.string().trim().min(1).max(2048),
    model: z.string().trim().min(1).max(256),
    api_key: keyField.optional(),
  })
  .transform((draft, context) => {
    const url = URL.canParse(draft.address) ? new URL(draft.address) : null;
    if (url) {
      const privateHost = isPrivateServiceHost(url.hostname);
      if (
        /^https?:\/\/[^/]+/i.test(draft.address) &&
        !/[?#\\\s]/.test(draft.address) &&
        !/^https?:\/\/[^/]*@/i.test(draft.address) &&
        !/^(169\.254\.|\[::ffff:a9fe:)/i.test(url.hostname) &&
        (url.protocol === "https:" || privateHost) &&
        (privateHost ||
          draft.api_key === undefined ||
          draft.api_key.length >= 8)
      )
        return {
          ...draft,
          address: url.origin + url.pathname.replace(/\/+$/, ""),
        };
    }
    context.addIssue({ code: "custom" });
    return z.NEVER;
  });

type Draft = z.output<typeof settingsDraft>;
type Saved = ReturnType<typeof readAgentSettings>;

const aad = (person: number, address: string) => (version: number) =>
  Buffer.from(JSON.stringify([person, "own_key", "api_key", version, address]));

function savedKey(
  row: NonNullable<Saved>,
  person: number,
  key: Buffer | undefined,
) {
  if (!key || row.api_key_envelope === null) return null;
  try {
    const envelope = envelopeSchema.parse(JSON.parse(row.api_key_envelope));
    const result = keyField.safeParse(
      openSecret(envelope, key, aad(person, row.address)),
    );
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function resolveAgentSettings(
  deps: SettingsDeps,
  person: number,
): {
  view: View;
  model: AgentModel | null;
} {
  const { database, config } = deps;
  const row = readAgentSettings(database, { user_id: person });
  const apiKey = row ? savedKey(row, person, config.secretsKey) : null;
  const model = !row
    ? config.agentModel
    : apiKey
      ? { baseURL: row.address, model: row.model, apiKey }
      : null;
  return {
    model,
    view: {
      source: row ? "saved" : model ? "environment" : "none",
      key_status: model
        ? "set"
        : row?.api_key_envelope != null
          ? "reenter"
          : "missing",
      can_save: Boolean(config.secretsKey),
      address: row?.address ?? null,
      model: row?.model ?? null,
    },
  };
}

export function agentUnavailable(view: View) {
  return view.source === "saved" ? "agent_key_required" : "no_agent_configured";
}

export function agentEgress(config: Config, agentModel: AgentModel | null) {
  const startup = configuredEgressPredicate(config);
  if (!agentModel || config.agentModel === agentModel) return startup;
  const effective = configuredEgressPredicate({ ...config, agentModel });
  return (text: string) => startup(text) || effective(text);
}

export function draftModel(
  deps: SettingsDeps,
  person: number,
  draft: Draft,
): AgentModel | null {
  const row = readAgentSettings(deps.database, { user_id: person });
  const apiKey =
    draft.api_key ??
    (row?.address === draft.address
      ? savedKey(row, person, deps.config.secretsKey)
      : null);
  const model = {
    baseURL: draft.address,
    model: draft.model,
    apiKey: apiKey ?? "",
  };
  const unsafe = agentEgress(deps.config, model);
  if (unsafe(draft.model) || unsafeVendorUrl(new URL(draft.address), unsafe))
    throw new OperationError(400, "invalid_request");
  return apiKey ? model : null;
}

export function putAgentSettings(
  deps: SettingsDeps,
  person: number,
  draft: Draft,
) {
  const {
    database,
    config: { secretsKey },
  } = deps;
  if (!secretsKey) throw new OperationError(409, "secrets_key_required");
  return database
    .transaction(() => {
      draftModel(deps, person, draft);
      saveAgentSettings(database, {
        user_id: person,
        address: draft.address,
        model: draft.model,
        api_key_envelope:
          draft.api_key === undefined
            ? null
            : JSON.stringify(
                sealSecret(
                  draft.api_key,
                  secretsKey,
                  aad(person, draft.address),
                ),
              ),
      });
      return resolveAgentSettings(deps, person).view;
    })
    .immediate();
}
