import { z } from "zod";

export const agentSettingsPath = "/api/settings/agent";
export const agentSettingsTestPath = `${agentSettingsPath}/test`;

export const agentSettingsView = z.strictObject({
  source: z.enum(["none", "environment", "saved"]),
  key_status: z.enum(["missing", "set", "reenter"]),
  can_save: z.boolean(),
  address: z.string().nullable(),
  model: z.string().nullable(),
});
export const agentSettingsTestResult = z.strictObject({
  status: z.enum([
    "ok",
    "bad_key",
    "unknown_model",
    "unreachable",
    "test_failed",
  ]),
});
