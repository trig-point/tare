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
} as const;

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
  const [driver, setDriver] = useState<"own_key" | "harborwall">("own_key");
  const [edits, setEdits] = useState<{
    address?: string;
    model?: string;
    key?: string;
  }>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const address = edits.address ?? data?.address ?? "";
  const model = edits.model ?? data?.model ?? "";
  const fields = [
    ["address", "Model address", address, "url"],
    ["model", "Model name", model, "text"],
    ["key", "API key", edits.key ?? "", "password"],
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
              address,
              model,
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
        setNotice(testMessages[agentSettingsTestResult.parse(result).status]);
        return;
      }
      const saved = agentSettingsView.parse(result);
      const probeKey = foodChatProbeQuery(person).queryKey;
      await Promise.all([
        client.cancelQueries({ queryKey }),
        client.cancelQueries({ queryKey: probeKey }),
      ]);
      client.setQueryData(queryKey, saved);
      const available = saved.key_status === "set";
      rememberFoodChatProbe(person, available);
      client.setQueryData(probeKey, available);
      setEdits({});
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
        case "invalid_request":
          setNotice("Check the address, model and key");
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
        if (!disabled && data?.can_save && driver === "own_key")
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
          {driver === "harborwall" ? (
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
                      required={field !== "key"}
                      autoComplete={field === "key" ? "new-password" : "off"}
                      onChange={(event) => {
                        const value = event.target.value;
                        setEdits((previous) => ({
                          ...previous,
                          ...(field === "key" && { address }),
                          [field]: value,
                          ...(field === "address" && { key: "" }),
                        }));
                        setNotice("");
                      }}
                    />
                  </label>
                ))}
              </fieldset>
              {data.source === "environment" && (
                <p className={hint}>Using server settings</p>
              )}
              {data.source === "saved" &&
                data.key_status === "set" &&
                address === data.address && <p className={hint}>Key set</p>}
              {data.source === "saved" && data.key_status === "missing" && (
                <p className={hint}>{enterKey}</p>
              )}
              {data.key_status === "reenter" && (
                <p className={hint}>Enter the key again</p>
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
                  disabled={disabled || !address.trim() || !model.trim()}
                  onClick={() => void send("test")}
                >
                  Test
                </Button>
              </div>
            </>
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
