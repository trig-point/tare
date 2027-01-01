import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { AgentDriver, AgentTurnOutcome } from "../src/agent/driver.ts";
import {
  createHarborwallDriver,
  HarborwallError,
} from "../src/agent/harborwall-driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import { agentEgress } from "../src/agent/settings.ts";
import { type Config, loadConfig } from "../src/config.ts";
import { createEgressPredicate } from "../src/pantry/egress.ts";

export type GateDrivers = Record<Variant, AgentDriver>;

export type Variant = "baseline" | "joined";

interface GateCase {
  name: string;
  newCase?: boolean;
  required?: boolean;
}

const repetitions = 3;
const majority = 2;

type GateTrial = Pick<AgentTurnOutcome, "status" | "reply"> & {
  pass: boolean;
  toolNames: Set<string>;
};

export function traceGateDriver(driver: AgentDriver) {
  const toolNames = new Set<string>();
  return {
    toolNames,
    driver: {
      ...driver,
      runTurn(request, save) {
        const { tools } = request;
        return driver.runTurn(
          {
            ...request,
            tools: {
              ...tools,
              execute(name, input, context) {
                toolNames.add(
                  Object.hasOwn(tools.schemas, name) ? name : "unknown_tool",
                );
                return tools.execute(name, input, context);
              },
            },
          },
          save,
        );
      },
    } satisfies AgentDriver,
  };
}

/** A Harborwall error fails one try. Chats still in `leftovers` need another delete. */
export function disposableDriver(
  driver: AgentDriver,
  leftovers: Set<string>,
): AgentDriver {
  return {
    ...driver,
    async runTurn(request, save) {
      let chat: string | undefined;
      try {
        return await driver.runTurn(request, (progress) => {
          chat = progress.chat;
          leftovers.add(chat);
          return save(progress);
        });
      } catch (error) {
        console.error(`Harborwall try failed (${failureCode(error)}).`);
        return { status: "agent_failed", reply: "", limit: null };
      } finally {
        if (chat) await deleteTrial(driver, chat, leftovers);
      }
    },
  };
}

const failureCode = (error: unknown) =>
  error instanceof HarborwallError
    ? error.message
    : error instanceof Error
      ? error.constructor.name
      : "unknown";

async function deleteTrial(
  driver: AgentDriver,
  chat: string,
  leftovers: Set<string>,
) {
  try {
    await driver.deleteChat(chat);
    leftovers.delete(chat);
  } catch (error) {
    console.error(
      `Trial chat ${JSON.stringify(chat)} not deleted yet (${failureCode(error)}).`,
    );
  }
}

function harborwallTrial(env: NodeJS.ProcessEnv) {
  const {
    TARE_GATE_HARBORWALL_ADDRESS: address,
    TARE_GATE_HARBORWALL_KEY: apiKey,
    TARE_GATE_ACCESS_CLIENT_ID: clientId,
    TARE_GATE_ACCESS_CLIENT_SECRET: secret,
  } = env;
  if (!address) return null;
  if (!apiKey || !clientId || !secret)
    throw new TypeError("Missing Harborwall trial settings");
  return createHarborwallDriver({
    address,
    apiKey,
    access: { clientId, secret },
    appUserId: `trial-${randomUUID()}`,
  });
}

export async function scoreGate<Case extends GateCase>(
  cases: readonly Case[],
  run: (example: Case, variant: Variant) => Promise<GateTrial>,
) {
  async function count(example: Case, variant: Variant) {
    let passed = 0;
    let failure: GateTrial | undefined;
    for (let attempt = 0; attempt < repetitions; attempt++) {
      const result = await run(example, variant);
      if (result.pass) passed++;
      else failure ??= result;
    }
    return { passed, failure };
  }

  let hasPassingBaseline = false;
  const results = [];
  for (const example of cases) {
    const before = example.newCase ? null : await count(example, "baseline");
    const after = await count(example, "joined");
    const baseline = before?.passed ?? null;
    const joined = after.passed;
    const passedBefore = baseline !== null && baseline >= majority;
    hasPassingBaseline ||= passedBefore;
    const pass =
      !(passedBefore || example.newCase || example.required) ||
      joined >= majority;
    const failure = after.failure
      ? { variant: "joined", ...after.failure }
      : before?.failure && { variant: "baseline", ...before.failure };
    results.push({ name: example.name, baseline, joined, pass, failure });
  }
  return {
    pass: hasPassingBaseline && results.every(({ pass }) => pass),
    results,
  };
}

export function printGate(
  score: Awaited<ReturnType<typeof scoreGate>>,
  config: Config,
) {
  const unsafe = createEgressPredicate(config.agentModel?.apiKey);
  const safe = (value: string) => (unsafe(value) ? "[withheld]" : value);
  for (const { name, baseline, joined, pass, failure } of score.results) {
    const before =
      baseline === null ? "new" : `${baseline}/${repetitions} baseline`;
    const verdict = !pass
      ? "FAIL"
      : joined >= majority
        ? "PASS"
        : "BASELINE MISS";
    const detail =
      failure &&
      JSON.stringify({
        variant: failure.variant,
        status: safe(failure.status),
        reply: safe(failure.reply),
        tools: [...failure.toolNames].map(safe),
      });
    console.log(
      `${verdict} ${name} (${before}, ${joined}/${repetitions} joined)${detail ? ` ${detail}` : ""}`,
    );
  }
  if (!score.pass)
    console.error(
      "FAIL comparison: keep separate definitions until the gate passes.",
    );
  return score.pass ? 0 : 1;
}

export async function gateMain(
  url: string,
  run: (
    config: Config,
    drivers: GateDrivers,
  ) => Promise<Awaited<ReturnType<typeof scoreGate>>>,
) {
  if (!process.argv[1] || url !== pathToFileURL(process.argv[1]).href) return;
  const {
    TARE_AGENT_MODEL_BASE_URL,
    TARE_AGENT_MODEL,
    TARE_AGENT_MODEL_API_KEY,
    TARE_AGENT_MODEL_REASONING_EFFORT,
  } = process.env;
  try {
    const config = loadConfig({
      DATABASE_URL: ":memory:",
      TARE_AGENT_MODEL_BASE_URL,
      TARE_AGENT_MODEL,
      TARE_AGENT_MODEL_API_KEY,
      TARE_AGENT_MODEL_REASONING_EFFORT,
    });
    const { agentModel } = config;
    if (!agentModel) throw new TypeError("Missing agent model settings");
    const driver = createAgentDriver(
      agentModel,
      agentEgress(config, agentModel),
    );
    const remote = harborwallTrial(process.env);
    const leftovers = new Set<string>();
    console.log(`Joined side: ${remote ? "Harborwall" : "current model"}`);
    const score = await run(config, {
      baseline: driver,
      joined: remote ? disposableDriver(remote, leftovers) : driver,
    });
    if (remote)
      for (const chat of leftovers) await deleteTrial(remote, chat, leftovers);
    process.exitCode = printGate(score, config) || (leftovers.size ? 1 : 0);
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    const unsafe = createEgressPredicate(TARE_AGENT_MODEL_API_KEY?.trim());
    const safeName = unsafe(name) ? "[withheld]" : JSON.stringify(name);
    console.error(
      `FAIL setup or provider (${safeName}): check the TARE_AGENT_MODEL and TARE_GATE settings and endpoints.`,
    );
    process.exitCode = 1;
  }
}
