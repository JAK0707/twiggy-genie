import { allergenConflicts } from "./allergens.js";
import type { Diet, Dish } from "./types.js";

export interface Violation {
  code: "ALLERGEN_BLOCKED" | "DIET_BLOCKED";
  reason: string;
}

export function dietAllows(diet: Diet, dish: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type !== "nonveg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly;
  }
}

/**
 * The single rule for "may this user eat this dish". Search, menus, cart writes, preview and
 * order placement all call it; no caller (human, Genie or a third-party agent) can switch it off.
 */
export function checkDish(
  dish: Pick<Dish, "name" | "veg_type" | "jain_friendly" | "allergens">,
  who: { diet: Diet; allergens: string[] },
  alsoAvoid: string[] = [],
): Violation[] {
  const out: Violation[] = [];
  const hits = allergenConflicts(dish, [...new Set([...who.allergens, ...alsoAvoid])]);
  if (hits.length) out.push({ code: "ALLERGEN_BLOCKED", reason: `contains ${hits.map((h) => h.replace(/_/g, " ")).join(", ")}` });
  if (!dietAllows(who.diet, dish)) {
    const what = dish.veg_type === "veg" ? "not Jain-friendly" : dish.veg_type === "egg" ? "an egg dish" : "non-vegetarian";
    out.push({ code: "DIET_BLOCKED", reason: `${what}, and the profile diet is ${who.diet}` });
  }
  return out;
}
