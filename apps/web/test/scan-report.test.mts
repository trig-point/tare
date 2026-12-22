import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { photoProbeQuery } from "../src/photo-api.ts";
import { editScan, scanBody, scanDraft } from "../src/scan-report-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { ScanReport } = await import("../src/scan-report.tsx");

test("the add button shows only with a vision model", () => {
  const render = (available: boolean) => {
    const client = new QueryClient();
    client.setQueryData(photoProbeQuery(1).queryKey, available);
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ScanReport, { person: 1, online: true }),
      ),
    );
  };
  assert.match(render(true), /Add scan report/);
  assert.equal(render(false), "");
});

test("what is saved is the person's corrected form, without the empty fields", () => {
  const draft = scanDraft({
    fields: {
      day: "2026-02-03",
      method: "dexa",
      total_mass_kg: 70,
      fat_mass_kg: 17.5,
      lean_mass_kg: 49.9,
      bone_mineral_kg: 2.6,
      body_fat_pct: null,
    },
    out_of_range: ["body_fat_pct"],
  });
  assert.deepEqual(draft.refused, ["body_fat_pct"]);
  assert.equal(scanBody(draft), null);
  const corrected = editScan(
    editScan(draft, "body_fat_pct", "25"),
    "lean_mass_kg",
    "50.1",
  );
  assert.deepEqual(scanBody(corrected), {
    day: "2026-02-03",
    method: "dexa",
    total_mass_kg: 70,
    body_fat_pct: 25,
    fat_mass_kg: 17.5,
    lean_mass_kg: 50.1,
    bone_mineral_kg: 2.6,
  });
});
