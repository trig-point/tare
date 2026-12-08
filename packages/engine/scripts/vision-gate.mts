#!/usr/bin/env node
import { pathToFileURL } from "node:url";
// Merge gate for photo extraction: runs synthetic images through the configured real provider.
// Usage: TARE_VISION_PROVIDER=google TARE_VISION_MODEL=<id> TARE_VISION_API_KEY=<key> node packages/engine/scripts/vision-gate.mts
import { crc32, deflateSync } from "node:zlib";
import { loadConfig, type VisionConfig } from "../src/config.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { createPhotoExtractor, receiptCall } from "../src/photo/extract.ts";
import { createVisionTransport } from "../src/photo/vision.ts";

// 5x7 glyphs, one 5-bit row per entry; unknown characters render as blanks.
const font: Record<string, number[]> = {
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ".": [0, 0, 0, 0, 0, 0x0c, 0x0c],
  "-": [0, 0, 0, 0x1f, 0, 0, 0],
  ":": [0, 0x0c, 0x0c, 0, 0x0c, 0x0c, 0],
};
const scale = 4;
const cell = 6 * scale;
const rowHeight = 12 * scale;
const margin = 2 * cell;

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const frame = Buffer.alloc(4);
  frame.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([frame, body, check]);
}

/** Draws text lines as black 5x7 letters on white and returns a grayscale PNG. */
export function renderPng(lines: string[]) {
  const width =
    margin * 2 + Math.max(...lines.map(({ length }) => length)) * cell;
  const height = margin * 2 + lines.length * rowHeight;
  const pixels = Buffer.alloc((width + 1) * height, 0xff);
  for (let row = 0; row < height; row++) pixels[row * (width + 1)] = 0;
  lines.forEach((text, lineIndex) => {
    [...text.toUpperCase()].forEach((letter, column) => {
      (font[letter] ?? []).forEach((bits, glyphRow) => {
        for (let bit = 0; bit < 5; bit++) {
          if (!(bits & (0x10 >> bit))) continue;
          for (let dy = 0; dy < scale; dy++)
            for (let dx = 0; dx < scale; dx++) {
              const y = margin + lineIndex * rowHeight + glyphRow * scale + dy;
              const x = margin + column * cell + bit * scale + dx;
              pixels[y * (width + 1) + 1 + x] = 0;
            }
        }
      });
    });
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const receiptItems = [
  ["OATS 500G", 1, "4.29"],
  ["RICE 1KG", 2, "3.10"],
  ["PASTA 400G", 3, "1.25"],
  ["BEANS 400G", 4, "0.95"],
  ["LENTILS 500G", 1, "2.40"],
  ["FLOUR 1KG", 2, "1.80"],
  ["SUGAR 1KG", 1, "2.05"],
  ["SALT 750G", 1, "0.85"],
  ["HONEY 350G", 1, "5.60"],
  ["JAM 340G", 2, "2.75"],
  ["TEA 80G", 1, "3.30"],
  ["COFFEE 250G", 1, "6.90"],
  ["CEREAL 450G", 2, "3.75"],
  ["CRACKERS 200G", 3, "1.60"],
  ["ALMONDS 200G", 1, "4.95"],
  ["RAISINS 300G", 1, "2.20"],
  ["CHICKPEAS 400G", 2, "1.10"],
  ["YOGURT 500G", 4, "1.45"],
] as const;
const receiptImage = renderPng([
  "SAMPLE MARKET",
  "2026-03-14",
  "",
  ...receiptItems.map(
    ([name, quantity, price]) => `${name}  QTY ${quantity}  ${price}`,
  ),
  "",
  "THANK YOU",
]);
const labelImage = renderPng([
  "NUTRITION FACTS",
  "SAMPLE CRISPS",
  "SERVING SIZE 30 G",
  "PACKAGE SIZE 150 G",
  "SERVINGS PER PACKAGE 5",
  "",
  "PER 100 G",
  "CALORIES 500",
  "PROTEIN 6 G",
  "CARBS 60 G",
  "FAT 25 G",
  "FIBER 3 G",
]);

type Outcome = { name: string; pass: boolean; detail: string };
const near = (value: unknown, expected: number, tolerance: number) =>
  typeof value === "number" && Math.abs(value - expected) <= tolerance;

export async function runGate(
  config: VisionConfig,
  request: typeof fetch,
  unsafeEgress: (payload: string) => boolean,
): Promise<Outcome[]> {
  const extractor = createPhotoExtractor(config, request, unsafeEgress);
  const transport = createVisionTransport(config, request, unsafeEgress);
  const signal = () => AbortSignal.timeout(60_000);
  const outcomes: Outcome[] = [];

  const receipt = await extractor.receipt(receiptImage, "image/png", signal());
  if (receipt.status !== "ok")
    outcomes.push({
      name: "receipt_18_lines",
      pass: false,
      detail: receipt.status,
    });
  else {
    const { lines } = receipt.receipt;
    const wrong = receiptItems.filter(
      ([name, quantity]) =>
        !lines.some(
          (line) =>
            line.name_suggestion
              .toUpperCase()
              .includes(name.split(" ")[0] ?? name) &&
            line.quantity_suggestion === quantity,
        ),
    );
    outcomes.push({
      name: "receipt_18_lines",
      pass: lines.length === 18 && wrong.length === 0,
      detail: `${lines.length} lines, ${wrong.length} not matched${wrong.length ? `: ${wrong.map(([name]) => name).join(", ")}` : ""}`,
    });
  }

  const label = await extractor.label(labelImage, "image/png", signal());
  if (label.status !== "ok")
    outcomes.push({
      name: "label_per_100_g",
      pass: false,
      detail: label.status,
    });
  else {
    const { food } = label.label;
    // 30 g of a 100 g column: 500 kcal becomes 150 kcal per serving.
    outcomes.push({
      name: "label_per_100_g",
      pass:
        near(food.kcal, 150, 1.5) &&
        near(food.protein_g, 1.8, 0.2) &&
        near(food.fat_g, 7.5, 0.2) &&
        food.serving_size === 30,
      detail: `kcal ${food.kcal}, protein ${food.protein_g}, fat ${food.fat_g}, serving ${food.serving_size} ${food.serving_unit}`,
    });
  }

  const truncated = await transport(receiptImage, "image/png", signal(), {
    ...receiptCall,
    outputCap: 16,
  });
  outcomes.push({
    name: "receipt_truncated",
    pass: truncated.status === "vision_incomplete",
    detail: truncated.status,
  });
  return outcomes;
}

async function main() {
  const { TARE_VISION_PROVIDER, TARE_VISION_MODEL, TARE_VISION_API_KEY } =
    process.env;
  if (!TARE_VISION_PROVIDER || !TARE_VISION_MODEL || !TARE_VISION_API_KEY) {
    console.log(
      "FAIL gate: set TARE_VISION_PROVIDER, TARE_VISION_MODEL and TARE_VISION_API_KEY",
    );
    process.exitCode = 1;
    return;
  }
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    TARE_VISION_PROVIDER,
    TARE_VISION_MODEL,
    TARE_VISION_API_KEY,
  });
  if (!config.vision) throw new Error("Vision configuration is incomplete");
  const outcomes = await runGate(
    config.vision,
    fetch,
    configuredEgressPredicate(config),
  );
  for (const { name, pass, detail } of outcomes)
    console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (outcomes.some(({ pass }) => !pass)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
