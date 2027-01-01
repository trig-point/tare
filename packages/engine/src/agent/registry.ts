import { z } from "zod";
import { fieldsSchema } from "../grocery/batch-draft.ts";
import { batchLineLimit } from "../grocery/batch-store.ts";
import type { AgentToolSchemas } from "./driver.ts";
import { foodRowCaps, foodRowReference, rowDish } from "./food-contract.ts";

interface AgentTool {
  parameters: z.ZodType;
  schema?: z.ZodType;
  description: string;
}

const line = z.strictObject({ line: z.int().positive() });
const grocery = {
  find_food: {
    parameters: line,
    description: "Find saved foods for an existing numbered grocery line.",
  },
  grocy_lookup: {
    parameters: line,
    description: "Look for a Grocy product for a numbered grocery line.",
  },
  lookup_barcode: {
    parameters: line,
    description:
      "Look up the barcode already saved on a numbered grocery line.",
  },
  search_food_candidates: {
    parameters: line,
    description: "Find USDA food candidates for a numbered grocery line.",
  },
  search_online: {
    parameters: line,
    description: "Search for nutrition by the name on a numbered grocery line.",
  },
  update_line: {
    parameters: line.extend({
      fields: fieldsSchema.pick({
        name: true,
        amount: true,
        purchased_date: true,
        best_before_date: true,
        quantity_per_serving: true,
      }),
    }),
    description:
      "Suggest a name, amount, dates or quantity per serving for a numbered grocery line.",
  },
} satisfies Record<string, AgentTool>;
export type AgentToolName = keyof typeof grocery;
export type AgentToolInput<Name extends AgentToolName> = z.output<
  (typeof grocery)[Name]["parameters"]
>;

const searchFood = {
  description:
    "Search saved foods and meals on hand for an item the person ate.",
  schema: z.object({ name: z.unknown() }),
  parameters: z.strictObject({ name: z.string() }),
};

const proposeEntries = {
  description:
    "Propose the full food card when all food and grocery work is ready. Ends the turn.",
  schema: z.object({ rows: z.unknown() }),
  parameters: z.strictObject({
    rows: z
      .array(
        z.strictObject({
          words: z.string(),
          reference: foodRowReference.nullable(),
          servings: z.number().nullable(),
          dish: rowDish.omit({ guess: true }).nullable(),
        }),
      )
      .max(foodRowCaps.rows),
  }),
};

export const groceryPrefix = "grocery_";
export const addLinesName = `${groceryPrefix}add_lines`;
const addLines = {
  description:
    "Add named purchases to the draft grocery list. Returns new line numbers in lines and matches in existing.",
  parameters: z.strictObject({
    names: z.array(z.string()).min(1).max(batchLineLimit),
  }),
};

const registry: Record<string, AgentTool> = {
  search_foods: searchFood,
  [addLinesName]: addLines,
  ...Object.fromEntries(
    Object.entries(grocery).map(([name, tool]) => [groceryPrefix + name, tool]),
  ),
  propose_entries: proposeEntries,
};

function toolSchemas(
  tools: Record<string, AgentTool>,
  describe: boolean,
): AgentToolSchemas {
  const entries = Object.entries(tools);
  return {
    schemas: Object.fromEntries(
      entries.map(([name, tool]) => [name, tool.schema ?? tool.parameters]),
    ),
    parameters: Object.fromEntries(
      entries.map(([name, tool]) => [name, tool.parameters]),
    ),
    ...(describe && {
      descriptions: Object.fromEntries(
        entries.map(([name, tool]) => [name, tool.description]),
      ),
    }),
  };
}

export function toolDefinitions(tools: AgentToolSchemas) {
  return Object.entries(tools.parameters).map(([name, schema]) => ({
    name,
    ...(tools.descriptions && { description: tools.descriptions[name] }),
    parameters: z.toJSONSchema(schema, { io: "input" }),
  }));
}

export const chatToolSchemas = toolSchemas(registry, true);
export const foodToolSchemas = toolSchemas(
  {
    search_foods: searchFood,
    propose_entries: proposeEntries,
  },
  false,
);
export const groceryToolSchemas = toolSchemas(grocery, false);

export function groceryToolName(name: string): AgentToolName | null {
  const bare = name.slice(groceryPrefix.length);
  return name.startsWith(groceryPrefix) && Object.hasOwn(grocery, bare)
    ? (bare as AgentToolName)
    : null;
}
