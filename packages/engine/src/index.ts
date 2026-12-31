import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { ensureFirstUser, ensureSignInCapableUsers } from "./auth/bootstrap.ts";
import { hashPassword, verifyPassword } from "./auth/password.ts";
import { createBackupJob } from "./backup.ts";
import { createCalendarRefresher } from "./calendar/refresh.ts";
import { createCalendarTransport } from "./calendar/transport.ts";
import { loadStartupConfig, reportStartupError } from "./config.ts";
import { openDatabase } from "./db.ts";
import { createGroceryService } from "./grocery/flow.ts";
import { createGrocyClient } from "./grocy/client.ts";
import { resolveGrocyOwner, safeGrocyText } from "./grocy/config.ts";
import { createGroceryClient } from "./grocy/grocery.ts";
import { activityEventProvider } from "./home-assistant/activity-event.ts";
import { createMealButtons } from "./home-assistant/meal-buttons.ts";
import { medicationProvider } from "./home-assistant/medications.ts";
import { nextSlotProvider } from "./home-assistant/next-slot.ts";
import { createHomeAssistantPublisher } from "./home-assistant/publisher.ts";
import { sensorProvider } from "./home-assistant/snapshot.ts";
import { targetEventProvider } from "./home-assistant/target-event.ts";
import { workoutProvider } from "./home-assistant/workout.ts";
import { createOrderEmailParseJob } from "./inbound/job.ts";
import { createOrderQuestionKinds } from "./inbound/questions.ts";
import { createJobRunner } from "./jobs.ts";
import { resolveTopicUsers } from "./logging/topic-users.ts";
import { generateAll } from "./medications/store.ts";
import { createOrderMaintenanceJob } from "./orders/maintenance.ts";
import { createOura } from "./oura/service.ts";
import { createOuraSyncJob } from "./oura/sync.ts";
import { createPantryDispatcher } from "./pantry/dispatch.ts";
import { createPantryStock, recoverRequests } from "./pantry/requests.ts";
import { createPantryService } from "./pantry/service.ts";
import { createShoppingService } from "./pantry/shopping.ts";
import { createLunchQuestionJob } from "./plan/lunch-question.ts";
import { createOrderWindowCloseJob } from "./plan/order-window-close.ts";
import { createContainerSweepJob } from "./prep/sweep.ts";
import { deleteExpiredSessions } from "./queries/delete-expired-sessions.ts";
import { createScaleSubscriber, resolveScaleUsers } from "./scale/ingest.ts";
import { createTargetRecomputeJob } from "./target/job.ts";
import { createWaterSubscriber } from "./water/ingest.ts";

const config = loadStartupConfig(process.env) ?? process.exit(1);
const connection = openDatabase(config.databaseUrl);
await ensureFirstUser(
  connection.database,
  config.firstUser,
  config.timezone,
  { now: () => new Date() },
  hashPassword,
  config.identity,
)
  .then(() => ensureSignInCapableUsers(connection.database, config.identity))
  .then(() =>
    startEngine(
      config.scale
        ? resolveScaleUsers(connection.database, config.scale)
        : null,
      config.water
        ? resolveTopicUsers(
            connection.database,
            config.water.users,
            "TARE_WATER_USERS",
          )
        : null,
    ),
  )
  .catch((error: unknown) => {
    reportStartupError(error, config.grocy?.apiKey);
    connection.close();
    process.exitCode = 1;
  });

async function startEngine(
  scaleUsers: Map<string, number> | null,
  waterUsers: Map<string, number> | null,
) {
  const clock = { now: () => new Date() };
  recoverRequests(connection.database, clock);
  const grocyOwner = resolveGrocyOwner(connection.database, config.grocy);
  const reportPantry = (code: string) => {
    const message = safeGrocyText(code, config.grocy?.apiKey);
    if (message !== undefined) console.error(message);
  };
  const pantry = createPantryService({
    database: connection.database,
    config: config.grocy,
    ownerId: grocyOwner,
    clock,
    groceryInFlight: () => grocery.executeInFlight(),
    // The dispatcher needs the service's refresh, so the service reaches it lazily.
    dispatch: {
      kick: () => dispatcher?.kick(),
      holds: (requestId, number) =>
        dispatcher?.holds(requestId, number) ?? false,
    },
    report: reportPantry,
  });
  const dispatcher =
    config.grocy && grocyOwner !== null
      ? createPantryDispatcher({
          database: connection.database,
          config: config.grocy,
          ownerId: grocyOwner,
          clock,
          client: createGrocyClient({
            config: config.grocy,
            ownerId: grocyOwner,
          }),
          refresh: pantry.refreshAfterDelivery,
          report: reportPantry,
        })
      : undefined;
  const grocery = createGroceryService({
    database: connection.database,
    config: config.grocy,
    ownerId: grocyOwner,
    clock,
    client: createGroceryClient({ config: config.grocy, ownerId: grocyOwner }),
    refresh: pantry.refreshAfterDelivery,
    report: reportPantry,
  });
  const shopping = createShoppingService({
    database: connection.database,
    config: config.grocy,
    ownerId: grocyOwner,
    client: createGroceryClient({ config: config.grocy, ownerId: grocyOwner }),
  });
  const stock = createPantryStock({
    config: config.grocy,
    ownerId: grocyOwner,
    clock,
    kick: dispatcher?.kick,
    report: () => reportPantry("pantry_dispatch_failed"),
  });
  const oura = createOura({ database: connection.database, config, clock });
  oura.cleanup();
  const questionKinds = createOrderQuestionKinds({
    clock,
    services: config.orderEmailServices,
  });
  deleteExpiredSessions(connection.database, {
    now: clock.now().toISOString(),
  });
  const dummyHash = await hashPassword(randomBytes(32).toString("base64url"));
  generateAll(connection.database, clock.now());
  const homeAssistant = config.mqtt
    ? createHomeAssistantPublisher({
        database: connection.database,
        config: config.mqtt,
      })
    : undefined;
  homeAssistant?.addProvider(
    sensorProvider(connection.database, clock, config),
  );
  homeAssistant?.addProvider(targetEventProvider(connection.database));
  homeAssistant?.addProvider(activityEventProvider(connection.database));
  if (homeAssistant)
    homeAssistant.addProvider(
      createMealButtons({
        database: connection.database,
        publisher: homeAssistant,
        stock,
      }).provider,
    );
  homeAssistant?.addProvider(
    nextSlotProvider(connection.database, clock, config),
  );
  homeAssistant?.addProvider(workoutProvider(connection.database, clock));
  if (homeAssistant)
    homeAssistant.addProvider(
      medicationProvider({
        database: connection.database,
        publisher: homeAssistant,
        clock,
      }),
    );
  const calendar = createCalendarRefresher({
    database: connection.database,
    clock,
    transport: createCalendarTransport(),
    onChanged: () => homeAssistant?.refreshAll(),
  });
  if (homeAssistant && config.scale && scaleUsers) {
    const handleReading = createScaleSubscriber({
      database: connection.database,
      topic: config.scale.topic,
      users: scaleUsers,
      questionKinds,
      clock,
      onLogged: () => homeAssistant.refreshAll(),
    });
    homeAssistant.subscribe(`${config.scale.topic}/+`, handleReading);
    homeAssistant.subscribe(config.scale.topic, handleReading);
  }
  if (homeAssistant && config.water && waterUsers) {
    const handleDrinks = createWaterSubscriber({
      database: connection.database,
      topic: config.water.topic,
      users: waterUsers,
      clock,
      onStored: () => homeAssistant.refreshAll(),
    });
    homeAssistant.subscribe(`${config.water.topic}/+`, handleDrinks);
    homeAssistant.subscribe(config.water.topic, handleDrinks);
  }
  const runner = createJobRunner({
    database: connection.database,
    timezone: config.timezone,
    clock,
    report: (code, jobName) => {
      if (
        !jobName.startsWith("pantry-") ||
        !config.grocy ||
        !`${code} ${jobName}`.includes(config.grocy.apiKey)
      )
        console.error(code, jobName);
    },
  });
  if (config.backupDir !== undefined) {
    runner.register(
      createBackupJob({
        database: connection.database,
        directory: config.backupDir,
        keep: config.backupKeep,
        clock,
      }),
    );
  } else console.info("Backups disabled");
  runner.register(
    createOrderMaintenanceJob({ database: connection.database, clock }),
  );
  runner.register(
    createTargetRecomputeJob({
      database: connection.database,
      clock,
      settings: config.tdee,
      weekday: config.targetWeekday,
      onFinished: () => homeAssistant?.refreshAll(),
    }),
  );
  runner.register(
    createOrderEmailParseJob({
      database: connection.database,
      clock,
      model: config.orderModel,
      questionKinds,
      services: config.orderEmailServices,
    }),
  );
  runner.register(
    createLunchQuestionJob({
      database: connection.database,
      clock,
      questionKinds,
    }),
  );
  runner.register(
    createContainerSweepJob({
      database: connection.database,
      clock,
      config,
      questionKinds,
      homeAssistant,
    }),
  );
  runner.register(
    createOrderWindowCloseJob({
      database: connection.database,
      clock,
      questionKinds,
    }),
  );
  runner.register(oura.job);
  runner.register(
    createOuraSyncJob({
      database: connection.database,
      oura,
      clock,
      creditMode: config.activityCredit,
      onFinished: () => homeAssistant?.refreshAll(),
    }),
  );
  runner.register({
    name: "medication-dose-generation",
    schedule: "0 * * * *",
    run() {
      if (generateAll(connection.database, clock.now()))
        homeAssistant?.refreshAll();
      return "medication_doses_generated";
    },
  });
  runner.register(calendar.job);
  calendar.start();
  if (config.grocy) runner.register(pantry.job);
  if (dispatcher) runner.register(dispatcher.job);
  const app = createApp({
    database: connection.database,
    config,
    clock,
    dummyHash,
    pantry,
    grocery,
    shopping,
    stock,
    questionKinds,
    verifyPassword,
    oura,
    calendar,
    homeAssistant,
    onEmailQueued: () => runner.runNow("order-email-parse"),
    webRoot: fileURLToPath(new URL("../../../apps/web/dist/", import.meta.url)),
  });
  runner.register({
    name: "agent-chat-cleanup",
    schedule: "0 4 * * *",
    run: app.cleanAgentChats,
  });
  runner.start();
  if (config.grocy) {
    const reportFailure = () => reportPantry("pantry_startup_failed");
    for (const job of [pantry.job, dispatcher?.job])
      if (job)
        void runner.runNow(job.name).then((result) => {
          if (result.status === "failed") reportFailure();
        }, reportFailure);
  }
  const server = serve({ port: config.port, fetch: app.fetch }, (address) => {
    app.startAgentChat();
    console.info(`Engine listening on port ${address.port}`);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    // Stop new claims before anything else; in-flight sends still finalize.
    const dispatchStopped = dispatcher?.stop();
    const pantryStopped = pantry.stop();
    const groceryStopped = grocery.stop();
    try {
      const results = await Promise.allSettled([
        runner.stop(),
        app.stopAgentChat(),
        dispatchStopped,
        pantryStopped,
        groceryStopped,
        oura.stop(),
        calendar.stop(),
        homeAssistant?.stop(),
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
      ]);
      if (results.some((result) => result.status === "rejected")) {
        console.error("shutdown_failed");
        process.exitCode = 1;
      }
    } finally {
      connection.close();
    }
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
