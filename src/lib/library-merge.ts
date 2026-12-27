import type { MealDoc } from "@/models/Meal";

/**
 * A content fingerprint for de-duplication: meals that match on it are
 * treated as the same dish. Identity is by content, not by id, because the
 * same meal can exist in several workspaces (personal and group) with
 * different ids. Name, cuisine and ingredients are compared case- and
 * whitespace-insensitively; ingredient order is ignored.
 */
export function mealFingerprint(meal: MealDoc): string {
  return JSON.stringify([
    (meal.name ?? "").trim().toLowerCase(),
    meal.diet ?? "",
    [...(meal.mealTypes ?? [])].sort(),
    (meal.cuisine ?? "").trim().toLowerCase(),
    (meal.recipe ?? "").trim(),
    [...(meal.ingredients ?? [])].map((i) => i.trim().toLowerCase()).sort(),
    (meal.recipeUrl ?? "").trim(),
  ]);
}

/** The meals from `incoming` whose content the `existing` library lacks. */
export function findUnsharedMeals(
  incoming: MealDoc[],
  existing: MealDoc[]
): MealDoc[] {
  const known = new Set(existing.map(mealFingerprint));
  return incoming.filter((m) => !known.has(mealFingerprint(m)));
}
