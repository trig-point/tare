import { Hono } from "hono";
import { createRemoteJWKSet } from "jose";
import { agentChatPath } from "./agent/chat-contract.ts";
import { mountAgentChat } from "./agent/chat-route.ts";
import {
  createAgentTurnRunner,
  type ResolveChatDriver,
} from "./agent/chat-runner.ts";
import {
  foodRowsPath,
  foodTurnPath,
  mountFoodTurn,
} from "./agent/food-route.ts";
import { agentTurnPath, mountAgentTurn } from "./agent/route.ts";
import {
  agentSettingsPath,
  agentSettingsTestPath,
} from "./agent/settings-contract.ts";
import { mountAgentSettings } from "./agent/settings-route.ts";
import { createAccessVerifier } from "./auth/access.ts";
import { type AuthEnv, accessAuth } from "./auth/middleware.ts";
import type { AppOptions } from "./auth/routes.ts";
import { createCalendarRefresher } from "./calendar/refresh.ts";
import { createCalendarTransport } from "./calendar/transport.ts";
import { safeGrocyText } from "./grocy/config.ts";
import { type InboundOptions, mountInboundEmail } from "./inbound/endpoint.ts";
import { createOrderQuestionKinds } from "./inbound/questions.ts";
import { mountMcp } from "./mcp/server.ts";
import { mountOperations, operationGuards } from "./operations/http.ts";
import { operations } from "./operations/index.ts";
import { OperationError } from "./operations/registry.ts";
import { mountOuraCallback } from "./oura/callback.ts";
import { createOura } from "./oura/service.ts";
import { configuredEgressPredicate, pantryEgress } from "./pantry/egress.ts";
import { createPantryStock } from "./pantry/requests.ts";
import {
  mountPhotoEstimate,
  type PhotoOptions,
  photoEstimatePath,
} from "./photo/endpoint.ts";
import {
  type ExtractionOptions,
  labelPhotoPath,
  mountPhotoExtraction,
  receiptPhotoPath,
} from "./photo/extract-route.ts";
import { mountScanReport, scanReportPath } from "./photo/scan-route.ts";
import { createOffAdapter } from "./sources/off.ts";
import { createUsdaAdapter } from "./sources/usda.ts";
import { mountWeb } from "./web.ts";

export function createApp(
  options: AppOptions &
    InboundOptions &
    PhotoOptions &
    ExtractionOptions & {
      webRoot?: string;
      resolveChatDriver?: ResolveChatDriver;
    },
) {
  if (options.config.grocy && !options.pantry)
    throw new Error("Pantry service required");
  if (options.config.grocy && !options.stock)
    throw new Error("Pantry stock required");
  const dependencies = {
    ...options,
    stock:
      options.stock ??
      createPantryStock({
        config: null,
        ownerId: null,
        clock: options.clock,
        report: () => {},
      }),
    calendar:
      options.calendar ??
      createCalendarRefresher({
        ...options,
        transport: createCalendarTransport(),
      }),
    oura: options.oura ?? createOura(options),
    questionKinds:
      options.questionKinds ??
      createOrderQuestionKinds({
        clock: options.clock,
        services: options.config.orderEmailServices,
      }),
    lookup: options.lookup ?? {
      usda: createUsdaAdapter(options.config, {
        now: () => options.clock.now(),
      }),
      off: createOffAdapter({ userAgent: options.config.offUserAgent }),
    },
    signInLimiter: { waiting: 0 },
  };
  const chat = createAgentTurnRunner(dependencies, options.resolveChatDriver);
  const app = new Hono<AuthEnv>();
  const guards = operationGuards(
    operations,
    options.config.identity.mode,
    options.config.identity.mode === "access"
      ? ["GET", "POST", "DELETE"].map((method) => ({ method, path: "/mcp" }))
      : [],
  );
  // Set before the app-wide Access check so its 401 carries no-store too.
  for (const path of [
    photoEstimatePath,
    receiptPhotoPath,
    labelPhotoPath,
    scanReportPath,
    agentTurnPath,
    agentSettingsPath,
    agentSettingsTestPath,
    foodTurnPath,
    foodRowsPath,
    agentChatPath,
    `${agentChatPath}/*`,
  ])
    app.use(path, async (context, next) => {
      context.header("Cache-Control", "no-store");
      await next();
    });
  app.use("*", pantryEgress(options.config.grocy));
  app.use("*", guards.noStore);
  app.onError((error, context) => {
    if (error instanceof OperationError) {
      for (const [name, value] of Object.entries(error.headers))
        context.header(name, value);
      const body = {
        error: {
          code: error.code,
          ...(error.issues ? { issues: error.issues } : {}),
          ...(error.part !== undefined ? { part: error.part } : {}),
        },
      };
      if (
        error.code === "pantry_response_withheld" &&
        configuredEgressPredicate(options.config)(JSON.stringify(body))
      )
        return context.body(null, 503);
      return context.json(body, error.status);
    }
    // Name only: messages can carry request data, which stays out of logs.
    const message = safeGrocyText(
      `request_failed ${error.name}`,
      options.config.grocy?.apiKey,
    );
    if (message === `request_failed ${error.name}`)
      console.error("request_failed", error.name);
    else if (message !== undefined) console.error(message);
    return context.json({ error: { code: "internal" } }, 500);
  });
  app.notFound((context) =>
    context.json({ error: { code: "not_found" } }, 404),
  );
  app.get("/health", (context) => context.json({ status: "ok" }));
  mountInboundEmail(app, dependencies);
  if (options.config.identity.mode === "access") {
    const { teamDomain, audience } = options.config.identity;
    app.use(
      "*",
      accessAuth(
        options.database,
        createAccessVerifier({
          teamDomain,
          audience,
          keySet:
            options.accessKeySet ??
            createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain)),
          now: () => options.clock.now(),
        }),
        options.clock,
      ),
    );
    app.use("*", guards.serviceRoutes);
  }
  mountOuraCallback(app, dependencies);
  mountPhotoEstimate(app, dependencies);
  mountPhotoExtraction(app, dependencies);
  mountScanReport(app, dependencies);
  mountAgentTurn(app, dependencies);
  mountAgentSettings(app, dependencies);
  mountFoodTurn(app, dependencies);
  mountAgentChat(app, dependencies, chat);
  mountOperations(app, operations, dependencies);
  if (options.config.identity.mode === "access") mountMcp(app, dependencies);
  mountWeb(app, options.webRoot);
  return Object.assign(app, {
    startAgentChat: chat.recover,
    stopAgentChat: chat.shutdown,
    cleanAgentChats: chat.cleanup,
  });
}
