import { z } from "zod";

export const agentSettingsPath = "/api/settings/agent";
export const agentSettingsTestPath = `${agentSettingsPath}/test`;

export const agentSettingsView = z.strictObject({
  driver: z.literal("harborwall").optional(),
  harborwall_available: z.literal(true).optional(),
  pending_deletions: z.int().positive().optional(),
  source: z.enum(["none", "environment", "saved"]),
  access_status: z.enum(["set", "reenter"]).optional(),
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
    "definition_mismatch",
  ]),
  issues: z.array(z.string()).optional(),
});
