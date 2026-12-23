import { z as zod } from "zod";

export const bodyUnits = zod.enum(["metric", "imperial"]);
export const workoutColor = zod
  .string()
  .regex(/^#[0-9a-f]{6}$/)
  .nullable();

export const profileInput = zod.strictObject({
  height_cm: zod.number().min(100).max(250),
  birth_date: zod.iso.date(),
  sex: zod.enum(["male", "female"]),
  activity_level: zod.enum([
    "sedentary",
    "light",
    "moderate",
    "active",
    "very_active",
  ]),
  goal_rate_kg_week: zod.number().min(-1.5).max(1),
  protein_factor: zod.number().min(0.8).max(3),
});
export const profilePatch = profileInput.partial();
export const profileSchema = profileInput.extend({
  user_id: zod.number().int(),
  updated_at: zod.iso.datetime(),
});
