import { describe, expect, it } from "vitest";
import { findUnsharedMeals } from "@/lib/library-merge";
import type { MealDoc } from "@/models/Meal";

function meal(overrides: Partial<MealDoc> = {}): MealDoc {
  return {
    name: "Chana Masala",
    diet: "veg",
    mealTypes: ["Dinner"],
    cuisine: "Indian",
    imageUrl: "",
    ingredients: ["chickpeas", "onion", "tomato"],
    recipe: "Sauté, simmer, serve.",
    recipeUrl: "",
    sourceCollection: "",
    sourceMealKey: "",
    createdByClerkId: "u1",
    ...overrides,
  } as unknown as MealDoc;
}

describe("findUnsharedMeals", () => {
  it("returns everything when the existing library is empty", () => {
    const meals = [meal(), meal({ name: "Toast" })];
    expect(findUnsharedMeals(meals, [])).toEqual(meals);
  });

  it("skips meals the library already has, whatever the id", () => {
    const shared = meal();
    const incoming = [meal(), meal({ name: "Toast" })];
    expect(findUnsharedMeals(incoming, [shared])).toEqual([
      meal({ name: "Toast" }),
    ]);
  });

  it("matches case, whitespace and ingredient order insensitively", () => {
    const shared = meal({ ingredients: ["tomato", "chickpeas", "onion"] });
    const incoming = meal({
      name: "  chana masala ",
      cuisine: " indian ",
      ingredients: ["Chickpeas", "Onion", "Tomato"],
    });
    expect(findUnsharedMeals([incoming], [shared])).toEqual([]);
  });

  it("keeps same-named meals whose content differs", () => {
    const shared = meal();
    const variant = meal({ recipe: "A completely different method." });
    expect(findUnsharedMeals([variant], [shared])).toEqual([variant]);
  });
});
