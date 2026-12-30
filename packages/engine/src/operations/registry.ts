import type { z as zod } from "zod";
import type { AuthEnv, Person } from "../auth/middleware.ts";
import type { AppOptions } from "../auth/routes.ts";
import type { FindFoodLookupDetails } from "../days/find-food.ts";
import type { BarcodeFormat } from "../grocery/barcode.ts";
import type { OnlineLookupDetails } from "../lookup/index.ts";
import {
  configuredEgressPredicate,
  isPantryOperation,
} from "../pantry/egress.ts";
import type { PantryStock } from "../pantry/requests.ts";
import { selectUser } from "../queries/select-user.ts";
import type { VendorRequest } from "../sources/vendor-request.ts";

export interface OperationIdentity {
  person?: Person;
  credential: AuthEnv["Variables"]["credential"];
  sessionToken?: string;
}

export const isPersonCredential = ({ credential }: OperationIdentity) =>
  credential === "session" || credential === "access";

export interface OperationDependencies extends AppOptions {
  signInLimiter: { waiting: number };
}

export interface OperationOptions extends VendorRequest {
  skipHomeAssistantRefresh?: boolean;
  // Supplies barcode.format on propose and execute. Omit it from execute input because the public schema rejects it.
  trustedBarcodeFormat?: BarcodeFormat;
  collectLookup?: (result: OnlineLookupDetails | FindFoodLookupDetails) => void;
}

export type OperationContext = OperationIdentity &
  OperationDependencies & {
    execution?: OperationOptions & { unsafeEgress(payload: string): boolean };
    mode: AppOptions["config"]["identity"]["mode"];
  };
export function operationPerson(identity: OperationIdentity): Person {
  if (!identity.person) throw new OperationError(401, "unauthenticated");
  return identity.person;
}
/** createApp always supplies stock; a missing one is a wiring bug, never a reason to skip consumption. */
export function operationStock(context: OperationDependencies): PantryStock {
  if (!context.stock) throw new Error("Pantry stock missing");
  return context.stock;
}
export interface OperationResult {
  status: 200 | 201 | 204 | 302;
  body?: unknown;
  effects?: { setSessionCookie?: string; clearSessionCookie?: true };
}

export class OperationError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503;
  readonly code: string;
  readonly issues?: string[];
  readonly part?: number;
  readonly headers: Record<string, string>;

  constructor(
    status: OperationError["status"],
    code: string,
    headers = {},
    issues?: string[],
    part?: number,
  ) {
    super(code);
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.issues = issues;
    this.part = part;
  }
}

export interface Operation<Input extends zod.ZodType = zod.ZodType> {
  name: string;
  description?: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  modes: ("access" | "fallback")[];
  callerClass: "public" | "browser" | "browser_and_agent";
  admin: boolean;
  bodyLimit?: number;
  // For a POST that only reads: no write happened, so Home Assistant has nothing new.
  skipHomeAssistantRefresh?: boolean;
  noStoreSubpaths?: boolean;
  input: Input;
  // A GET reads its query string only through this; without it, path parameters alone.
  fromQuery?(query: Record<string, string[]>): unknown;
  mcpInput?: zod.ZodType;
  inputError?: "not_found";
  inputIssues?: true;
  inputRejection?(error: zod.ZodError): OperationError | undefined;
  output: zod.ZodType;
  handler(
    input: zod.output<Input>,
    context: OperationContext,
  ): OperationResult | Promise<OperationResult>;
}

export function defineOperation<Input extends zod.ZodType>(
  operation: Operation<Input>,
): Operation<Input> {
  if (
    operation.callerClass === "public" &&
    !(
      (operation.name === "sign_in" &&
        operation.method === "POST" &&
        operation.path === "/api/session" &&
        operation.modes.length === 1 &&
        operation.modes[0] === "fallback") ||
      (operation.name === "open_sign_in" &&
        operation.method === "GET" &&
        operation.path === "/api/sign-in" &&
        operation.modes.length === 2 &&
        operation.modes.includes("fallback") &&
        operation.modes.includes("access"))
    )
  )
    throw new Error("Only sign-in operations may be public");
  if (operation.admin && operation.callerClass !== "browser")
    throw new Error("Administrator operations must be browser only");
  return operation;
}

export function authorizeCaller(
  operation: Operation,
  identity: OperationIdentity,
) {
  if (operation.callerClass === "public") return;
  if (!identity.person || identity.credential === undefined)
    throw new OperationError(401, "unauthenticated");
  if (
    !(
      isPersonCredential(identity) ||
      (identity.credential === "service" &&
        operation.callerClass === "browser_and_agent")
    )
  )
    throw new OperationError(403, "forbidden");
}

export function authorizeOperation(
  operation: Operation,
  identity: OperationIdentity,
  deps: OperationDependencies,
) {
  authorizeCaller(operation, identity);
  if (!operation.modes.includes(deps.config.identity.mode))
    throw new OperationError(404, "not_found");
  if (
    operation.admin &&
    (!isPersonCredential(identity) ||
      !identity.person ||
      !selectUser(deps.database, { id: identity.person.id })?.is_admin)
  )
    throw new OperationError(403, "forbidden");
}

export async function executeOperation(
  operation: Operation,
  rawInput: unknown,
  identity: OperationIdentity,
  deps: OperationDependencies,
  execution?: OperationOptions,
): Promise<OperationResult> {
  authorizeOperation(operation, identity, deps);
  const input = operation.input.safeParse(rawInput);
  if (!input.success)
    throw (
      operation.inputRejection?.(input.error) ??
      new OperationError(
        operation.inputError === "not_found" ? 404 : 400,
        operation.inputError ?? "invalid_request",
        {},
        operation.inputIssues
          ? input.error.issues.map((issue) => issue.message)
          : undefined,
      )
    );
  execution?.signal?.throwIfAborted();
  const configuredUnsafe = execution && configuredEgressPredicate(deps.config);
  const result = await operation.handler(input.data, {
    ...deps,
    ...identity,
    mode: deps.config.identity.mode,
    execution: execution && {
      ...execution,
      unsafeEgress: (payload) =>
        Boolean(
          configuredUnsafe?.(payload) || execution.unsafeEgress?.(payload),
        ),
    },
  });
  if (
    !execution?.skipHomeAssistantRefresh &&
    !operation.skipHomeAssistantRefresh &&
    operation.method !== "GET" &&
    !isPantryOperation(operation.name)
  ) {
    try {
      deps.homeAssistant?.refreshAll();
    } catch (error) {
      console.error(
        "home_assistant_refresh_failed",
        error instanceof Error ? error.name : "UnknownError",
      );
    }
  }
  if (result.status === 204 || result.status === 302)
    return { status: result.status, effects: result.effects };
  const output = operation.output.safeParse(result.body);
  if (!output.success) {
    // Name only: the rejected body can hold private fields.
    if (!isPantryOperation(operation.name))
      console.error("operation_output_rejected", operation.name);
    throw new OperationError(500, "internal");
  }
  return { ...result, body: output.data };
}
