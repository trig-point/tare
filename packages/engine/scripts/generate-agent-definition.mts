#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definitionFile, renderDefinition } from "../src/agent/definition.ts";

writeFileSync(definitionFile, renderDefinition());
execFileSync(
  "pnpm",
  ["exec", "biome", "format", "--write", fileURLToPath(definitionFile)],
  {
    cwd: new URL("../../../", import.meta.url),
    stdio: "inherit",
  },
);
