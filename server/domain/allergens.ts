/**
 * People say "peanuts", "milk" or "nuts"; the dataset says peanut, dairy, tree_nut.
 * Everything that enters the system goes through canonicalAllergens(), so a spelling
 * difference can never let an allergen through.
 */
export const DATASET_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

const ALIASES: Record<string, string[]> = {
  peanut: ["peanut"], groundnut: ["peanut"], moongfali: ["peanut"], mungfali: ["peanut"],
  "tree nut": ["tree_nut"], treenut: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"],
  pistachio: ["tree_nut"], hazelnut: ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"], pista: ["tree_nut"],
  nut: ["peanut", "tree_nut"], "all nut": ["peanut", "tree_nut"], "dry fruit": ["tree_nut"],
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], butter: ["dairy"], ghee: ["dairy"],
  curd: ["dairy"], cream: ["dairy"], doodh: ["dairy"], casein: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"], atta: ["gluten"], celiac: ["gluten"], coeliac: ["gluten"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"], "soy sauce": ["soy"],
  egg: ["egg"], anda: ["egg"], ande: ["egg"],
  shellfish: ["shellfish"], "shell fish": ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
  lobster: ["shellfish"], crustacean: ["shellfish"], jhinga: ["shellfish"],
  seafood: ["shellfish", "fish"], "sea food": ["shellfish", "fish"], fish: ["fish"], machli: ["fish"],
  // Phrases whose second word would otherwise add an allergen the person doesn't have.
  "peanut butter": ["peanut"], "peanut oil": ["peanut"], "groundnut oil": ["peanut"],
};

const singular = (s: string) => s.replace(/ies$/, "y").replace(/s$/, "");
const lookup = (s: string) => ALIASES[s] ?? ALIASES[singular(s)];

export function canonicalAllergen(raw: string): string[] {
  const s = raw.toLowerCase().replace(/[_-]+/g, " ").replace(/\b(allergy|allergies|allergic|free|products?)\b/g, "").trim().replace(/\s+/g, " ");
  if (!s) return [];
  const whole = lookup(s);
  if (whole) return whole;
  // A phrase such as "lactose intolerant", "egg whites", "cow's milk" or "eggs and dairy": every allergen
  // word in it counts. Keeping the phrase as one unknown name would match no dish and let all of them through.
  const words = s.split(/[^a-z0-9]+/).filter(Boolean);
  const found: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const pair = i + 1 < words.length ? lookup(`${words[i]} ${words[i + 1]}`) : undefined;
    if (pair) (found.push(...pair), i++);
    else found.push(...(lookup(words[i]!) ?? []));
  }
  return found.length ? [...new Set(found)] : [singular(s).replace(/ /g, "_")];
}

export const canonicalAllergens = (raw: readonly string[]) => [...new Set(raw.flatMap(canonicalAllergen))].sort();

export const isKnownAllergenWord = (w: string) => w in ALIASES || singular(w) in ALIASES;
export const ALLERGEN_WORDS = Object.keys(ALIASES).sort((a, b) => b.length - a.length);

/** Allergens the dataset has no column for, e.g. sesame. We can only match them by dish name, and we say so. */
export const unverifiable = (allergens: string[]) =>
  allergens.filter((a) => a !== "fish" && !(DATASET_ALLERGENS as readonly string[]).includes(a));

/**
 * Second line of defence behind the allergen column: a dish whose name states an ingredient
 * counts as containing it even when the list omits it ("Fish Fry" has no fish tag in the data).
 */
const NAME_HINTS: [RegExp, string][] = [
  [/\bpeanut|groundnut/i, "peanut"],
  [/\bprawn|crab|shrimp|lobster/i, "shellfish"],
  [/\begg\b/i, "egg"],
  [/\bfish\b/i, "fish"],
  [/\bpaneer|butter|cheese|makhani|lassi/i, "dairy"],
  [/\bcashew|kaju|almond|badam|pista/i, "tree_nut"],
  [/\bsoya?\b|manchurian|schezwan/i, "soy"],
];

export function dishAllergens(dish: { name: string; allergens: string[] }): string[] {
  const found = new Set(canonicalAllergens(dish.allergens));
  for (const [re, allergen] of NAME_HINTS) if (re.test(dish.name)) found.add(allergen);
  return [...found];
}

export function allergenConflicts(dish: { name: string; allergens: string[] }, avoid: string[]): string[] {
  const has = dishAllergens(dish);
  const name = dish.name.toLowerCase();
  return avoid.filter((a) => has.includes(a) || name.includes(a.replace(/_/g, " ")));
}
