import { z as zod } from "zod";

export const foodReference = zod.strictObject({
  kind: zod.enum(["food", "source_food"]),
  id: zod.number().int().positive(),
});
