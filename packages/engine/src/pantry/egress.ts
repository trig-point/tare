import { isIP } from "node:net";
import type { MiddlewareHandler } from "hono";
import { agentChatPath } from "../agent/chat-contract.ts";
import type { AuthEnv } from "../auth/middleware.ts";
import type { Config } from "../config.ts";
import type { GrocyConfig } from "../grocy/config.ts";

const groceryOperations = [
  "propose_grocery",
  "read_grocery",
  "execute_grocery",
  "adopt_grocery_step",
  "abandon_grocery",
  "record_grocery_order",
  "amend_grocery_order",
  "ignore_grocery_order_line",
  "unignore_grocery_order_line",
  "read_grocery_batch",
  "confirm_grocery_batch",
  "run_grocery_batch_line",
  "draft_grocery_batch",
  "discard_grocery_batch",
  "cancel_grocery_batch",
  "close_grocery_batch",
  "remove_grocery_line",
  "reconcile_grocery_line",
  "recover_grocery_batch_line",
  "save_grocery_mapping",
  "ignore_grocery_key",
  "unignore_grocery_key",
  "stage_grocery_setup",
  "attach_grocery_setup",
  "detach_grocery_setup",
  "scan_grocery_order_line",
  "scan_grocery_line",
  "pick_grocery_line",
  "list_grocery_order",
  "list_grocery_orders",
  "search_grocery_line",
  "rename_grocery_line",
  "edit_grocery_line_food_kcal",
  "preview_grocery_order",
  "attach_grocery_line_label",
  "set_grocery_line_nutrients",
  "confirm_grocery_line_stock_unit",
  "confirm_grocery_order",
  "read_reserved_grocery",
  "read_reserved_grocery_request",
  "adopt_reserved_grocery_step",
  "abandon_reserved_grocery",
  "reconcile_grocery_order_line",
];
export const isGroceryOperation = (name: string) =>
  groceryOperations.includes(name);
export const isPantryOperation = (name: string) =>
  [
    ...groceryOperations,
    "list_pantry",
    "refresh_pantry",
    "reset_pantry_connection",
    "propose_pantry_binding",
    "save_pantry_binding",
    "delete_pantry_binding",
    "list_pantry_recipes",
    "save_recipe_nutrition_link",
    "delete_recipe_nutrition_link",
    "pantry_suggestion_context",
    "read_week_context",
    "list_pantry_requests",
    "read_pantry_link",
    "list_pantry_products",
    "list_pantry_stock_targets",
    "reconcile_pantry_request",
    "save_shopping_minimum",
    "refresh_shopping_list",
  ].includes(name);
export const isPantryPath = (path: string) =>
  path === "/api/pantry" || path.startsWith("/api/pantry/");
// The week context carries the pantry snapshot and Grocy's shopping list.
const isWeekContextPath = (path: string) =>
  path === "/api/plan/week-context" ||
  path.startsWith("/api/plan/week-context/");
// Logging and planning responses can carry stock details, so they get the same outgoing checks as pantry reads.
const stockOperations = [
  "log_food",
  "log_meal_parts",
  "log_regular_meal",
  "edit_intake",
  "delete_intake",
  "eat_meal",
  "link_meal_entry",
  "planned_item_action",
  "plan_slot",
  "mark_batch_prepped",
];
export const isGuardedOperation = (name: string) =>
  isPantryOperation(name) || stockOperations.includes(name);
const isAgentChatPath = (path: string) =>
  path === agentChatPath || path.startsWith(`${agentChatPath}/`);
const isGuardedPath = (path: string) =>
  isPantryPath(path) ||
  isWeekContextPath(path) ||
  isAgentChatPath(path) ||
  path === "/api/intake" ||
  path.startsWith("/api/intake/") ||
  [
    "/api/regular-meals/log",
    "/api/meals/eat",
    "/api/meals/link",
    "/api/plan/items/action",
    "/api/plan/slot",
    "/api/plan/batch/prepped",
  ].includes(path);

/** Text forms of the private Grocy address; a single-label host only counts inside URL syntax. */
export function grocyLocators(url: string) {
  const parsed = new URL(url);
  const bare = parsed.hostname.replace(/^\[|\]$/g, "");
  const single = isIP(bare) === 0 && !bare.includes(".");
  return [
    parsed.origin,
    `//${parsed.host}`,
    ...(single
      ? [`//${bare}`, ...(parsed.port ? [`${bare}:${parsed.port}`] : [])]
      : [parsed.host, bare]),
  ].map((locator) => locator.toLowerCase());
}

export function createEgressPredicate(
  key?: string,
  locators: readonly string[] = [],
  extraSecrets: readonly (string | undefined)[] = [],
) {
  const jsonEscape = (value: string) => JSON.stringify(value).slice(1, -1);
  // Short extra keys can be placeholders for local providers.
  const extras = extraSecrets.filter((secret) => secret && secret.length >= 8);
  const forms = [key, ...extras].flatMap((secret) => {
    if (!secret) return [];
    const encoded = encodeURIComponent(secret.toWellFormed());
    return [
      secret,
      jsonEscape(secret),
      jsonEscape(jsonEscape(secret)),
      encoded,
      encoded.replace(/%[0-9A-F]{2}/g, (triplet) => triplet.toLowerCase()),
    ];
  });
  const locations = locators
    .filter(Boolean)
    .flatMap((locator) => [locator, encodeURIComponent(locator.toWellFormed())])
    .map((locator) => locator.toLowerCase());
  return (payload: string) => {
    if (forms.some((secret) => payload.includes(secret))) return true;
    if (!locations.length) return false;
    const lower = payload.toLowerCase();
    return locations.some((locator) => lower.includes(locator));
  };
}

export function configuredEgressPredicate(
  config: Pick<Config, "grocy" | "orderModel" | "vision" | "usdaApiKey"> &
    Partial<Pick<Config, "agentModel">>,
) {
  return createEgressPredicate(
    config.grocy?.apiKey,
    config.grocy ? grocyLocators(config.grocy.url) : [],
    [
      config.orderModel?.apiKey,
      config.vision?.apiKey,
      config.usdaApiKey,
      config.agentModel?.apiKey,
    ],
  );
}

export async function guardPantryResponse(
  response: Response,
  key: string,
  locators: string[] = [],
) {
  const unsafe = createEgressPredicate(key, locators);
  const headers = new Headers(response.headers);
  if (!response.body) return response;
  if (!headers.get("content-type")?.includes("text/event-stream")) {
    try {
      const payload = await response.text();
      if (!unsafe(payload))
        return new Response(payload, { status: response.status, headers });
    } catch {
      /* Refuse unreadable payloads. */
    }
    const payload = JSON.stringify({
      error: { code: "pantry_response_withheld" },
    });
    return new Response(unsafe(payload) ? null : payload, {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
      },
    });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffered = "";
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const boundary = buffered.indexOf("\n\n");
          if (boundary >= 0) {
            const frame = buffered.slice(0, boundary + 2);
            buffered = buffered.slice(boundary + 2);
            if (unsafe(frame)) {
              await reader.cancel();
              controller.close();
              return;
            }
            controller.enqueue(new TextEncoder().encode(frame));
            return;
          }
          const chunk = await reader.read();
          if (chunk.done) {
            buffered += decoder.decode();
            if (buffered && !unsafe(buffered))
              controller.enqueue(new TextEncoder().encode(buffered));
            controller.close();
            return;
          }
          buffered += decoder.decode(chunk.value, { stream: true });
          if (buffered.length > 2_000_000) {
            await reader.cancel();
            controller.close();
            return;
          }
        }
      } catch {
        const cancelled = await reader.cancel().then(
          () => true,
          () => false,
        );
        if (cancelled) controller.close();
        else controller.error();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, headers });
}

export function pantryEgress(
  config: GrocyConfig | null,
): MiddlewareHandler<AuthEnv> {
  return async (context, next) => {
    const key = config?.apiKey;
    let guarded = isGuardedPath(context.req.path);
    let protectLocators =
      isAgentChatPath(context.req.path) ||
      context.req.path.startsWith("/api/pantry/groceries") ||
      context.req.path.startsWith("/api/pantry/stock-targets/");

    if (key && context.req.path === "/mcp" && context.req.method === "POST") {
      const reader = context.req.raw.clone().body?.getReader();
      if (reader) {
        try {
          const chunks: Uint8Array[] = [];
          let size = 0;
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > 65_536) {
              guarded = protectLocators = true;
              break;
            }
            chunks.push(chunk.value);
          }
          if (!guarded) {
            const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const requests = Array.isArray(request) ? request : [request];
            const called = requests
              .filter((request) => request?.method === "tools/call")
              .map((request) => request.params?.name);
            guarded = called.some(isGuardedOperation);
            protectLocators = called.some(isGroceryOperation);
          }
        } catch {
          guarded = protectLocators = true;
        } finally {
          void reader.cancel().catch(() => {
            guarded = true;
          });
        }
      }
    }
    await next();
    if (key && guarded) {
      try {
        context.res = await guardPantryResponse(
          context.res,
          key,
          protectLocators && config ? grocyLocators(config.url) : [],
        );
      } catch {
        context.res = new Response(null, {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        });
      }
    }
  };
}
