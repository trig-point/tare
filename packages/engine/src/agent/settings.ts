import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  envelopeSchema,
  openSecret,
  sealSecret,
} from "../auth/secret-envelope.ts";
import type { AgentModel, Config } from "../config.ts";
import { writeTransaction } from "../db.ts";
import { isPrivateServiceHost } from "../grocy/config.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import {
  configuredEgressPredicate,
  createEgressPredicate,
} from "../pantry/egress.ts";
import { completeChatDeletion } from "../queries/agent-chat/complete-chat-deletion.ts";
import { listDeletionOwners } from "../queries/agent-chat/list-deletion-owners.ts";
import { pendingChatDeletions } from "../queries/agent-chat/pending-chat-deletions.ts";
import { selectChat } from "../queries/agent-chat/select-chat.ts";
import { clearAgentSettings } from "../queries/agent-settings/clear-agent-settings.ts";
import { insertHarborwallUser } from "../queries/agent-settings/insert-harborwall-user.ts";
import { readAgentSettings } from "../queries/agent-settings/read-agent-settings.ts";
import { readHarborwallUser } from "../queries/agent-settings/read-harborwall-user.ts";
import { saveAgentSettings } from "../queries/agent-settings/save-agent-settings.ts";
import { unsafeVendorUrl } from "../sources/vendor-request.ts";
import { requireIdleChat, resetHistory } from "./chat-store.ts";
import {
  createHarborwallDriver,
  type HarborwallOptions,
  isHarborwallLoopback,
} from "./harborwall-driver.ts";
import type { agentSettingsView } from "./settings-contract.ts";

const harborwallEnabled = false;
const deletionBudgetMs = 2_000;
const draining = new WeakMap<
  SettingsDeps["database"],
  Map<string, Promise<Set<string>>>
>();
type SettingsDeps = Pick<
  OperationDependencies,
  "config" | "database" | "harborwallAvailable"
>;
type View = z.infer<typeof agentSettingsView>;
export const harborwallAvailable = (deps: SettingsDeps) =>
  deps.harborwallAvailable ?? harborwallEnabled;

const keyField = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
const baseDraft = z.strictObject({
  address: z.string().trim().min(1).max(2048),
  api_key: keyField.optional(),
});
const normalizeAddress = (url: URL) =>
  url.origin + url.pathname.replace(/\/+$/, "");

export const settingsDraft = z
  .union([
    baseDraft.extend({
      driver: z.literal("own_key").default("own_key"),
      model: z.string().trim().min(1).max(256),
    }),
    baseDraft.extend({
      driver: z.literal("harborwall"),
      access: z
        .strictObject({ clientId: keyField, secret: keyField })
        .nullish(),
    }),
  ])
  .transform((draft, context) => {
    const url = URL.canParse(draft.address) ? new URL(draft.address) : null;
    if (
      url &&
      /^https?:\/\/[^/]+/i.test(draft.address) &&
      !/[?#\\\s]/.test(draft.address) &&
      !/^https?:\/\/[^/]*@/i.test(draft.address) &&
      !/^(169\.254\.|\[::ffff:a9fe:|\[fe[89ab][0-9a-f]:)/i.test(url.hostname)
    ) {
      const privateHost =
        draft.driver === "own_key"
          ? isPrivateServiceHost(url.hostname)
          : isHarborwallLoopback(url.hostname);
      if (
        (url.protocol === "https:" || privateHost) &&
        (privateHost ||
          draft.api_key === undefined ||
          draft.api_key.length >= 8)
      )
        return {
          ...draft,
          address: normalizeAddress(url),
        };
    }
    context.addIssue({ code: "custom" });
    return z.NEVER;
  });

type Draft = z.output<typeof settingsDraft>;
type Saved = NonNullable<ReturnType<typeof readAgentSettings>>;
type SecretField = "api_key" | "access_id" | "access_secret";
const aad =
  (
    person: number,
    row: Pick<Saved, "address" | "driver">,
    field: SecretField,
  ) =>
  (version: number) =>
    Buffer.from(
      JSON.stringify([person, row.driver, field, version, row.address]),
    );

function savedSecret(
  deps: SettingsDeps,
  person: number,
  row: Saved,
  field: SecretField,
) {
  const raw = row[`${field}_envelope`];
  if (raw === null || !deps.config.secretsKey) return null;
  try {
    const secret = openSecret(
      envelopeSchema.parse(JSON.parse(raw)),
      deps.config.secretsKey,
      aad(person, row, field),
    );
    return keyField.safeParse(secret).data ?? null;
  } catch {
    return null;
  }
}

function credentials(deps: SettingsDeps, person: number, row: Saved) {
  const apiKey = savedSecret(deps, person, row, "api_key");
  const clientId = savedSecret(deps, person, row, "access_id");
  const secret = savedSecret(deps, person, row, "access_secret");
  return {
    apiKey,
    access: clientId && secret ? { clientId, secret } : undefined,
  };
}

function environmentAddress(config: Config, model: AgentModel | null) {
  if (!model) return null;
  const url = new URL(model.baseURL);
  const startup = configuredEgressPredicate(config);
  const key = createEgressPredicate(model.apiKey);
  return unsafeVendorUrl(url, (value) => startup(value) || key(value))
    ? null
    : normalizeAddress(url);
}

export function resolveAgentSettings(deps: SettingsDeps, person: number) {
  const { database, config } = deps;
  const row = readAgentSettings(database, { user_id: person });
  const saved = row && credentials(deps, person, row);
  const model = !row
    ? config.agentModel
    : row.driver === "own_key" && saved?.apiKey
      ? { baseURL: row.address, model: row.model, apiKey: saved.apiKey }
      : null;
  const hasAccess =
    row?.access_id_envelope != null || row?.access_secret_envelope != null;
  const key_status =
    row?.api_key_envelope != null && !saved?.apiKey
      ? "reenter"
      : saved?.apiKey || model
        ? "set"
        : "missing";
  const pending = pendingChatDeletions(database, { user_id: person }).length;
  const view: View = {
    source: row ? "saved" : model ? "environment" : "none",
    key_status,
    ...(hasAccess && { access_status: saved?.access ? "set" : "reenter" }),
    can_save: Boolean(config.secretsKey),
    address: row?.address ?? environmentAddress(config, model),
    model: row?.driver === "own_key" ? row.model : null,
    ...(row?.driver === "harborwall" && { driver: "harborwall" }),
    ...(harborwallAvailable(deps) && { harborwall_available: true }),
    ...(pending > 0 && { pending_deletions: pending }),
  };
  return { view, model };
}

export function agentUnavailable(view: View) {
  if (view.driver === "harborwall" && !view.harborwall_available)
    return "no_agent_configured";
  return view.source === "saved" ? "agent_key_required" : "no_agent_configured";
}

export function agentEgress(config: Config, agentModel: AgentModel | null) {
  const startup = configuredEgressPredicate(config);
  if (!agentModel || config.agentModel === agentModel) return startup;
  const effective = configuredEgressPredicate({ ...config, agentModel });
  return (text: string) => startup(text) || effective(text);
}

function harborwallId(deps: SettingsDeps, user_id: number) {
  const { database } = deps;
  const existing = readHarborwallUser(database, { user_id });
  if (existing) return existing.app_user_id;
  insertHarborwallUser(database, { user_id, app_user_id: randomUUID() });
  const created = readHarborwallUser(database, { user_id });
  if (!created) throw new Error("Missing Harborwall user");
  return created.app_user_id;
}

export function savedHarborwall(
  deps: SettingsDeps,
  person: number,
): HarborwallOptions | null {
  if (!harborwallAvailable(deps)) return null;
  const row = readAgentSettings(deps.database, { user_id: person });
  if (row?.driver !== "harborwall") return null;
  const appUserId = readHarborwallUser(deps.database, {
    user_id: person,
  })?.app_user_id;
  const { apiKey, access } = credentials(deps, person, row);
  const hadAccess =
    row.access_id_envelope !== null || row.access_secret_envelope !== null;
  if (!appUserId || !apiKey || (hadAccess && !access)) return null;
  return {
    address: row.address,
    appUserId,
    apiKey,
    access,
    unsafe: configuredEgressPredicate(deps.config),
  };
}

function draftCredentials(deps: SettingsDeps, person: number, draft: Draft) {
  const saved = readAgentSettings(deps.database, { user_id: person });
  const row =
    saved?.address === draft.address && saved.driver === draft.driver
      ? saved
      : null;
  const apiKey =
    draft.api_key ?? (row && savedSecret(deps, person, row, "api_key"));
  const model = {
    baseURL: draft.address,
    model: draft.driver === "own_key" ? draft.model : "",
    apiKey: apiKey ?? "",
  };
  const unsafe = agentEgress(deps.config, model);
  if (unsafe(model.model) || unsafeVendorUrl(new URL(draft.address), unsafe))
    throw new OperationError(400, "invalid_request");
  return { row, model, apiKey, unsafe };
}

function validateAccess(
  address: string,
  access?: HarborwallOptions["access"] | null,
  apiKey?: string | null,
) {
  for (const secret of [apiKey, access?.clientId, access?.secret]) {
    if (
      secret &&
      unsafeVendorUrl(new URL(address), createEgressPredicate(secret))
    )
      throw new OperationError(400, "invalid_request");
  }
}

export function draftDriver(deps: SettingsDeps, person: number, draft: Draft) {
  const { row, model, apiKey, unsafe } = draftCredentials(deps, person, draft);
  if (draft.driver === "own_key")
    return { kind: "own_key" as const, model: apiKey ? model : null };
  if (!harborwallAvailable(deps))
    throw new OperationError(409, "harborwall_unavailable");
  const existing = row && credentials(deps, person, row);
  const access =
    draft.access === undefined ? existing?.access : (draft.access ?? undefined);
  if (
    !apiKey ||
    (draft.access === undefined &&
      row &&
      !access &&
      (row.access_id_envelope || row.access_secret_envelope))
  )
    throw new OperationError(409, "agent_key_required");
  validateAccess(draft.address, access, apiKey);
  return {
    kind: "harborwall" as const,
    driver: createHarborwallDriver({
      address: draft.address,
      apiKey,
      access,
      appUserId: harborwallId(deps, person),
      unsafe,
    }),
  };
}

export async function saveSettings(
  deps: SettingsDeps,
  person: number,
  now: string,
  draft?: Draft,
) {
  const {
    database,
    config: { secretsKey },
  } = deps;
  if (draft && !secretsKey)
    throw new OperationError(409, "secrets_key_required");
  if (draft?.driver === "harborwall" && !harborwallAvailable(deps))
    throw new OperationError(409, "harborwall_unavailable");
  const previous = writeTransaction(database, () => {
    const current = readAgentSettings(database, { user_id: person });
    const changed =
      current &&
      (draft?.address !== current.address || draft.driver !== current.driver);
    const chat = selectChat(database, { user_id: person });
    if (chat) requireIdleChat(database, chat.id);
    const old = changed ? savedHarborwall(deps, person) : null;
    if (
      changed &&
      chat &&
      (current.driver === "harborwall" || draft?.driver === "harborwall")
    )
      resetHistory(database, chat, now, {
        local_day: chat.local_day,
        definition: null,
        history: draft?.driver === "harborwall" ? "remote" : "local",
      });
    if (!draft || !secretsKey) {
      clearAgentSettings(database, { user_id: person });
      return old;
    }
    const { row, model, apiKey } = draftCredentials(deps, person, draft);
    const seal = (field: SecretField, value?: string) =>
      value === undefined
        ? (row?.[`${field}_envelope`] ?? null)
        : JSON.stringify(
            sealSecret(value, secretsKey, aad(person, draft, field)),
          );
    const access = draft.driver === "harborwall" ? draft.access : null;
    if (draft.driver === "harborwall") {
      validateAccess(draft.address, access, apiKey);
      harborwallId(deps, person);
    }
    saveAgentSettings(database, {
      user_id: person,
      driver: draft.driver,
      address: draft.address,
      model: model.model,
      api_key_envelope: seal("api_key", draft.api_key),
      access_id_envelope:
        access === null ? null : seal("access_id", access?.clientId),
      access_secret_envelope:
        access === null ? null : seal("access_secret", access?.secret),
    });
    return old;
  });
  if (previous) await drainChatDeletions(deps, person, previous);
  else if (draft?.driver === "harborwall")
    await drainChatDeletions(deps, person);
  return resolveAgentSettings(deps, person).view;
}

function reportDeletionFailure() {
  console.error("agent_chat_deletion_failed");
}

export async function drainChatDeletions(
  deps: SettingsDeps,
  user_id: number,
  previous?: HarborwallOptions,
) {
  const { database } = deps;

  try {
    const connection = previous ?? savedHarborwall(deps, user_id);
    if (!connection) return;
    let active = draining.get(database);
    if (!active) {
      active = new Map();
      draining.set(database, active);
    }
    const destination = JSON.stringify([user_id, connection.address]);
    const existing = active.get(destination);
    if (existing && !previous) {
      await existing;
      return;
    }
    const delivery = existing
      ? existing.then((attempted) => deliver(connection, attempted))
      : deliver(connection);
    active.set(destination, delivery);
    try {
      await delivery;
    } finally {
      if (active.get(destination) === delivery) active.delete(destination);
    }
  } catch {
    reportDeletionFailure();
  }

  async function deliver(
    target: HarborwallOptions,
    attemptedPreviously?: Set<string>,
  ) {
    const attempted = new Set<string>();
    try {
      const pending = pendingChatDeletions(database, { user_id }).filter(
        (row) =>
          row.address === target.address &&
          !attemptedPreviously?.has(row.conversation_id),
      );
      const signal = AbortSignal.timeout(deletionBudgetMs);
      const driver = createHarborwallDriver(target);
      for (const row of pending) {
        if (signal.aborted) break;
        attempted.add(row.conversation_id);
        try {
          await driver.deleteChat(row.conversation_id, signal);
          completeChatDeletion(database, { user_id, ...row });
        } catch {
          reportDeletionFailure();
        }
      }
    } catch {
      reportDeletionFailure();
    }
    return attempted;
  }
}

export async function retryChatDeletions(deps: SettingsDeps) {
  try {
    for (const { user_id } of listDeletionOwners(deps.database))
      await drainChatDeletions(deps, user_id);
  } catch {
    reportDeletionFailure();
  }
}
