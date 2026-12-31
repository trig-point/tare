import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  agentSettingsPath,
  agentSettingsTestPath,
  agentSettingsTestResult,
  agentSettingsView,
} from "../../../packages/engine/src/agent/settings-contract.ts";
import { ApiError, api } from "./api.ts";
import { foodChatProbeQuery, rememberFoodChatProbe } from "./food-chat-api.ts";
import { heading, hint, press, quietDanger } from "./settings-shared.ts";
import { Button, cn } from "./shared/ui/index.ts";

const enterKey = "Enter a key";
const cannotSaveKeys = "This server can’t save keys";
const methods = { save: "PUT", clear: "DELETE", test: "POST" } as const;
const testMessages = {
  ok: "Connection works",
  bad_key: "Check the key",
  unknown_model: "Model not found",
  unreachable: "Can’t reach the address",
  test_failed: "Connection test failed",
  definition_mismatch: "Connection test failed",
} as const;

type ChatSettingsEdits = Partial<
  Record<"address" | "model" | "key" | "clientId" | "secret", string>
>;

function addressIdentity(value: string) {
  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : null;
  if (!url || url.username || url.password || /[?#\\]/.test(value))
    return value.trim();
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function editChatSettings(
  previous: ChatSettingsEdits,
  field: keyof ChatSettingsEdits,
  value: string,
  savedAddress: string,
): ChatSettingsEdits {
  const address = previous.address ?? savedAddress;
  if (
    field === "address" &&
    savedAddress &&
    addressIdentity(address) === addressIdentity(savedAddress) &&
    addressIdentity(value) !== addressIdentity(savedAddress)
  )
    return { address: value, model: previous.model };
  return field === "model"
    ? { ...previous, model: value }
    : { ...previous, address, [field]: value };
}

export function ChatSettings({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const client = useQueryClient();
  const queryKey = ["agent_settings", person];
  const headers = { "X-Tare-Person": String(person) };
  const { data, isError } = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      agentSettingsView.parse(
        await api(agentSettingsPath, { signal, headers }),
      ),
    enabled: online,
  });
  const [selected, setDriver] = useState<"own_key" | "harborwall">();
  const [edits, setEdits] = useState<ChatSettingsEdits>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const savedDriver = data?.driver ?? "own_key";
  const driver = selected ?? savedDriver;
  const harborwall = driver === "harborwall";
  const usingSaved = driver === savedDriver;
  const savedAddress = (usingSaved ? data?.address : null) ?? "";
  const address = edits.address ?? savedAddress;
  const model = edits.model ?? (usingSaved ? data?.model : null) ?? "";
  const fields = [
    [
      "address",
      harborwall ? "Harborwall address" : "Model address",
      address,
      "url",
    ],
    ["key", harborwall ? "App key" : "API key", edits.key ?? "", "password"],
    ...(harborwall
      ? [
          [
            "clientId",
            "Access client ID",
            edits.clientId ?? "",
            "password",
          ] as const,
          [
            "secret",
            "Access client secret",
            edits.secret ?? "",
            "password",
          ] as const,
        ]
      : [["model", "Model name", model, "text"] as const]),
  ] as const;
  const disabled = !online || busy;

  async function send(action: "save" | "clear" | "test") {
    setBusy(true);
    setNotice("");
    try {
      const body =
        action === "clear"
          ? undefined
          : JSON.stringify({
              driver,
              address,
              ...(harborwall
                ? {
                    access:
                      edits.clientId || edits.secret
                        ? {
                            clientId: edits.clientId ?? "",
                            secret: edits.secret ?? "",
                          }
                        : undefined,
                  }
                : { model }),
              api_key: edits.key?.trim() || undefined,
            });
      const target =
        action === "test" ? agentSettingsTestPath : agentSettingsPath;
      const result = await api(target, {
        method: methods[action],
        body,
        headers,
      });
      if (action === "test") {
        const tested = agentSettingsTestResult.parse(result);
        setNotice(tested.issues?.[0] ?? testMessages[tested.status]);
        return;
      }
      const saved = agentSettingsView.parse(result);
      const probeKey = foodChatProbeQuery(person).queryKey;
      await Promise.all([
        client.cancelQueries({ queryKey }),
        client.cancelQueries({ queryKey: probeKey }),
      ]);
      client.setQueryData(queryKey, saved);
      const available =
        saved.key_status === "set" &&
        saved.access_status !== "reenter" &&
        (!saved.driver || Boolean(saved.harborwall_available));
      rememberFoodChatProbe(person, available);
      client.setQueryData(probeKey, available);
      setEdits({});
      setDriver(undefined);
      setNotice(action === "save" ? "Saved" : "Cleared");
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      switch (code) {
        case "agent_key_required":
          setNotice(enterKey);
          break;
        case "secrets_key_required":
          setNotice(cannotSaveKeys);
          break;
        case "turn_active":
          setNotice("Wait for the chat to finish");
          break;
        case "invalid_request":
          setNotice(
            harborwall
              ? "Check the address and keys"
              : "Check the address, model and key",
          );
          break;
        default:
          setNotice("Couldn’t update chat settings");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label="Chat agent"
      autoComplete="off"
      className="grid max-w-none gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          !disabled &&
          data?.can_save &&
          (!harborwall || data.harborwall_available)
        )
          void send("save");
      }}
    >
      <h2 className={heading}>Chat agent</h2>
      {!data ? (
        <p className={hint}>
          {isError
            ? "Couldn’t load chat settings"
            : online
              ? "Loading…"
              : "Unavailable offline"}
        </p>
      ) : (
        <>
          <label className="grid gap-1.5">
            Provider
            <select
              className="m-0 min-h-11"
              value={driver}
              disabled={busy}
              onChange={(event) => {
                setDriver(
                  event.target.value === "harborwall"
                    ? "harborwall"
                    : "own_key",
                );
                setEdits({});
                setNotice("");
              }}
            >
              <option value="own_key">Your own model key</option>
              <option value="harborwall">Harborwall</option>
            </select>
          </label>
          {harborwall && !data.harborwall_available ? (
            <p className={hint}>Not available yet</p>
          ) : (
            <>
              <fieldset
                disabled={disabled}
                className="m-0 grid gap-3 border-0 p-0"
              >
                {fields.map(([field, label, value, type]) => (
                  <label className="grid gap-1.5" key={field}>
                    {label}
                    <input
                      className="m-0 min-h-11"
                      type={type}
                      value={value}
                      required={field === "address" || field === "model"}
                      autoComplete={
                        type === "password" ? "new-password" : "off"
                      }
                      onChange={(event) => {
                        const value = event.target.value;
                        setEdits((previous) =>
                          editChatSettings(
                            previous,
                            field,
                            value,
                            savedAddress,
                          ),
                        );
                        setNotice("");
                      }}
                    />
                  </label>
                ))}
              </fieldset>
              {usingSaved && data.source === "environment" && (
                <p className={hint}>Using server settings</p>
              )}
              {usingSaved &&
                data.source === "saved" &&
                data.key_status === "set" &&
                address === data.address && <p className={hint}>Key set</p>}
              {usingSaved &&
                data.source === "saved" &&
                data.key_status === "missing" && (
                  <p className={hint}>{enterKey}</p>
                )}
              {usingSaved && data.key_status === "reenter" && (
                <p className={hint}>Enter the key again</p>
              )}
              {usingSaved &&
                address === data.address &&
                data.access_status === "set" && (
                  <p className={hint}>Access set</p>
                )}
              {usingSaved &&
                address === data.address &&
                data.access_status === "reenter" && (
                  <p className={hint}>Enter the Access ID and secret again</p>
                )}
              {!data.can_save && <p className={hint}>{cannotSaveKeys}</p>}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  className={cn(press, "min-h-11")}
                  disabled={disabled || !data.can_save}
                >
                  Save
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={
                    disabled ||
                    !address.trim() ||
                    (!harborwall && !model.trim())
                  }
                  onClick={() => void send("test")}
                >
                  Test
                </Button>
              </div>
            </>
          )}
          {data.pending_deletions && (
            <p className={hint}>
              Remote chat deletions pending: {data.pending_deletions}
            </p>
          )}
          {data.source === "saved" && (
            <Button
              type="button"
              variant="ghost"
              className={cn(quietDanger, "justify-self-start")}
              disabled={disabled}
              onClick={() => void send("clear")}
            >
              Clear saved settings
            </Button>
          )}
        </>
      )}
      <output className={hint}>{busy ? "Working…" : notice}</output>
    </form>
  );
}
