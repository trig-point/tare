import { pathToFileURL } from "node:url";
import type { AgentDriver } from "../src/agent/driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import { agentEgress } from "../src/agent/settings.ts";
import { type Config, loadConfig } from "../src/config.ts";

export type GateDrivers = Record<Variant, AgentDriver>;

export type Variant = "baseline" | "joined";

interface GateCase {
  name: string;
  newCase?: boolean;
  required?: boolean;
}

const repetitions = 3;
const majority = 2;

export async function scoreGate<Case extends GateCase>(
  cases: readonly Case[],
  run: (example: Case, variant: Variant) => Promise<boolean>,
) {
  async function count(example: Case, variant: Variant) {
    let passed = 0;
    for (let attempt = 0; attempt < repetitions; attempt++) {
      if (await run(example, variant)) passed++;
    }
    return passed;
  }

  let hasPassingBaseline = false;
  const results = [];
  for (const example of cases) {
    const baseline = example.newCase ? null : await count(example, "baseline");
    const joined = await count(example, "joined");
    const passedBefore = baseline !== null && baseline >= majority;
    hasPassingBaseline ||= passedBefore;
    const pass =
      !(passedBefore || example.newCase || example.required) ||
      joined >= majority;
    results.push({ name: example.name, baseline, joined, pass });
  }
  return {
    pass: hasPassingBaseline && results.every(({ pass }) => pass),
    results,
  };
}

export function printGate(score: Awaited<ReturnType<typeof scoreGate>>) {
  for (const { name, baseline, joined, pass } of score.results) {
    const before =
      baseline === null ? "new" : `${baseline}/${repetitions} baseline`;
    const verdict = !pass
      ? "FAIL"
      : joined >= majority
        ? "PASS"
        : "BASELINE MISS";
    console.log(
      `${verdict} ${name} (${before}, ${joined}/${repetitions} joined)`,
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
    if (!agentModel) throw new Error();
    const driver = createAgentDriver(
      agentModel,
      agentEgress(config, agentModel),
    );
    process.exitCode = printGate(
      await run(config, { baseline: driver, joined: driver }),
    );
  } catch {
    console.error(
      "FAIL setup or provider: check the three TARE_AGENT_MODEL settings and endpoint.",
    );
    process.exitCode = 1;
  }
}
