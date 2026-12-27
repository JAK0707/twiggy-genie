import type { Db } from "../db.js";
import { canonicalAllergens, unverifiable } from "../domain/allergens.js";
import { AppError } from "../domain/errors.js";
import { distanceKm, etaMinutes, resolveCity, travelMinutes } from "../domain/geo.js";
import { checkDish, type Violation } from "../domain/guardrails.js";
import { sanitizeText } from "../domain/sanitize.js";
import type { Dish, Profile, Restaurant, VegType } from "../domain/types.js";

export interface SearchInput {
  query?: string;
  cuisine?: string;
  veg?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  avoid_allergens?: string[];
  sort_by?: "relevance" | "rating" | "price" | "eta";
  include_closed?: boolean;
  limit?: number;
}

export interface DishView {
  dish_id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  eta_minutes: number;
  rating: number;
}
export interface MenuDish extends DishView {
  allowed: boolean;
  blocked_reasons: string[];
}
export interface RestaurantView {
  restaurant_id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  open_hours: string;
  distance_km: number;
  travel_minutes: number;
}
export type RestaurantHit = RestaurantView & { eta_minutes: number; matching_dishes: number; dishes: DishView[] };

const STOP = new Set(
  "a an the some any me my i we us for of in on at to and or with from please food foods dish dishes meal meals restaurant restaurants place places order get want something anything near nearby good best nice".split(" "),
);
const SYNONYMS: Record<string, string> = {
  prawns: "prawn", shrimp: "prawn", shrimps: "prawn", sweet: "dessert", sweets: "dessert", mithai: "dessert", light: "healthy",
  noodle: "noodles", biriyani: "biryani", briyani: "biryani", panneer: "paneer", chaap: "chaat", golgappa: "puri", momos: "momo",
};
const stem = (t: string) => (t.length > 3 && t !== "noodles" ? t.replace(/ies$/, "y").replace(/(?<=[^s])s$/, "") : t);
export const tokenize = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean).map((t) => SYNONYMS[t] ?? t).map((t) => (t === "noodles" ? t : stem(t)));

const wordsMatch = (hay: string[], needle: string) => hay.some((h) => h === needle || (needle.length >= 4 && h.startsWith(needle)));

/** Edit distance where swapping two neighbouring letters counts as one edit ("biryain"). */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

/**
 * "chiken biryanni" → "chicken biryani". Only for words of five letters or more, and only when one food word
 * is clearly closest, so short everyday words ("take", "fine") are never turned into dishes.
 */
export function correctTypo(word: string, vocabulary: Iterable<string>): string | null {
  if (word.length < 5 || /\d/.test(word)) return null;
  const limit = word.length >= 8 ? 2 : 1;
  let best: string | null = null, bestDistance = limit + 1, tie = false;
  for (const v of vocabulary) {
    if (Math.abs(v.length - word.length) > limit) continue;
    const dist = editDistance(word, v);
    if (dist < bestDistance) (best = v), (bestDistance = dist), (tie = false);
    else if (dist === bestDistance && v !== best) tie = true;
  }
  return best && !tie ? best : null;
}

export function restaurantView(r: Restaurant, who: Pick<Profile, "lat" | "lng">): RestaurantView {
  const km = distanceKm(r, who);
  return {
    restaurant_id: r.id,
    name: sanitizeText(r.name, 80).text,
    city: r.city,
    cuisine: r.cuisine,
    description: sanitizeText(r.description).text,
    rating: r.rating,
    price_band: r.price_band,
    is_open: r.is_open,
    open_hours: r.open_hours,
    distance_km: Math.round(km * 10) / 10,
    travel_minutes: travelMinutes(km),
  };
}

export const dishView = (d: Dish, km: number): DishView => ({
  dish_id: d.id,
  restaurant_id: d.restaurant_id,
  name: sanitizeText(d.name, 80).text,
  veg_type: d.veg_type,
  jain_friendly: d.jain_friendly,
  spice_level: d.spice_level,
  allergens: d.allergens,
  price: d.price,
  prep_minutes: d.prep_minutes,
  eta_minutes: etaMinutes(d.prep_minutes, km),
  rating: d.rating,
});

const score = (d: DishView, r: RestaurantView) => d.rating * 2 + r.rating - d.eta_minutes / 20;

export class CatalogService {
  private vocabulary?: Set<string>;
  constructor(private db: Db) {}

  /** Every word that occurs in a dish name or cuisine anywhere, so stray words in a query can be told from food. */
  private async foodWords(): Promise<Set<string>> {
    if (!this.vocabulary) {
      const rows = await this.db.query<{ w: string }>("SELECT DISTINCT name AS w FROM dishes UNION SELECT DISTINCT cuisine FROM restaurants");
      this.vocabulary = new Set(rows.flatMap((r) => tokenize(r.w)));
    }
    return this.vocabulary;
  }

  async restaurant(id: string): Promise<Restaurant> {
    const [r] = await this.db.query<Restaurant>("SELECT * FROM restaurants WHERE id=$1", [id.trim().toUpperCase()]);
    if (!r) throw new AppError("RESTAURANT_NOT_FOUND", `There is no restaurant with id "${id}".`, 404);
    return r;
  }

  /**
   * Dish-level search in the user's city, grouped by restaurant. The profile's diet and allergens
   * always apply and cannot be relaxed by an argument; arguments can only narrow the result.
   */
  async search(who: Profile, input: SearchInput) {
    const avoid = canonicalAllergens(input.avoid_allergens ?? []);
    const restaurants = await this.db.query<Restaurant>("SELECT * FROM restaurants WHERE city=$1", [who.city]);
    const dishes = await this.db.query<Dish>("SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1", [who.city]);
    const byId = new Map(restaurants.map((r) => [r.id, { raw: r, view: restaurantView(r, who), km: distanceKm(r, who) }]));

    const named = this.matchNames(input.query ?? "", restaurants);
    let tokens = named.rest.filter((t) => !STOP.has(t));
    let { min_spice, max_spice, veg } = input;
    // Words that are really filters.
    if (tokens.includes("spicy")) min_spice ??= 4;
    if (tokens.includes("mild")) max_spice ??= 1;
    if (tokens.includes("nonveg") || tokens.includes("non")) veg = false;
    else if (tokens.some((t) => ["veg", "vegetarian", "jain"].includes(t))) veg = true;
    tokens = tokens.filter((t) => !["spicy", "mild", "veg", "vegetarian", "jain", "nonveg", "non"].includes(t));
    // "prawn curry developer": search for the food, and say which words were left out.
    const food = [...(await this.foodWords())];
    const isId = (t: string) => /^[rd]\d{3,4}$/.test(t);
    const corrected: string[] = [];
    tokens = tokens.map((t) => {
      if (isId(t) || wordsMatch(food, t)) return t;
      const fix = correctTypo(t, food);
      if (fix && !STOP.has(fix)) corrected.push(`"${t}" as "${fix}"`);
      return fix && !STOP.has(fix) ? fix : t;
    });
    const known = tokens.filter((t) => isId(t) || wordsMatch(food, t));
    const ignored = known.length ? tokens.filter((t) => !known.includes(t)) : [];
    if (known.length) tokens = known;

    const cuisineTokens = input.cuisine ? tokenize(input.cuisine) : [];
    const maxPrice = input.max_price ?? who.budget ?? undefined;
    const excluded = { closed: 0, allergen: 0, diet: 0, price: 0, eta: 0, rating: 0, spice: 0 };
    const hits: { d: DishView; r: RestaurantView }[] = [];
    let matchedText = 0;

    const evaluate = (needTokens: string[], needCuisine: string[], count: boolean, anyRestaurant = false) => {
      const found: typeof hits = [];
      for (const dish of dishes) {
        const { raw, view, km } = byId.get(dish.restaurant_id)!;
        if (!anyRestaurant && named.exact.length && !named.exact.includes(raw)) continue;
        const cuisineWords = tokenize(raw.cuisine);
        // Restaurant names are left out on purpose: "Biryani Express 31" sells desserts.
        const words = [...tokenize(dish.name), ...cuisineWords, raw.id.toLowerCase(), dish.id.toLowerCase()];
        if (!needTokens.every((t) => wordsMatch(words, t)) || !needCuisine.every((t) => wordsMatch(cuisineWords, t))) continue;
        const v = checkDish(dish, who, avoid);
        const dv = dishView(dish, km);
        const why = !raw.is_open && !input.include_closed ? "closed"
          : v.some((x) => x.code === "ALLERGEN_BLOCKED") ? "allergen"
          : v.length || (veg === true && dish.veg_type !== "veg") || (veg === false && dish.veg_type === "veg") ? "diet"
          : maxPrice != null && dish.price > maxPrice ? "price"
          : input.max_eta_minutes != null && dv.eta_minutes > input.max_eta_minutes ? "eta"
          : input.min_rating != null && raw.rating < input.min_rating ? "rating"
          : (min_spice != null && dish.spice_level < min_spice) || (max_spice != null && dish.spice_level > max_spice) ? "spice"
          : null;
        if (count) matchedText++;
        if (why) {
          if (count) excluded[why]++;
        } else found.push({ d: dv, r: view });
      }
      return found;
    };
    hits.push(...evaluate(tokens, cuisineTokens, true));

    const order = (a: (typeof hits)[number], b: (typeof hits)[number]) => {
      const byScore = score(b.d, b.r) - score(a.d, a.r);
      const primary = input.sort_by === "price" ? a.d.price - b.d.price
        : input.sort_by === "eta" ? a.d.eta_minutes - b.d.eta_minutes
        : input.sort_by === "rating" ? b.r.rating - a.r.rating || b.d.rating - a.d.rating
        : byScore;
      return primary || byScore || a.d.dish_id.localeCompare(b.d.dish_id);
    };
    hits.sort(order);

    const grouped = new Map<string, RestaurantHit>();
    for (const { d, r } of hits) {
      const g = grouped.get(r.restaurant_id) ?? { ...r, eta_minutes: d.eta_minutes, matching_dishes: 0, dishes: [] };
      g.matching_dishes++;
      g.eta_minutes = Math.min(g.eta_minutes, d.eta_minutes);
      if (g.dishes.length < 5) g.dishes.push(d);
      grouped.set(r.restaurant_id, g);
    }

    // Nothing safe matched: offer the nearest safe dishes instead of leaving the agent to guess.
    let alternatives: (DishView & { restaurant_name: string })[] = [];
    if (!hits.length) {
      const attempts: [string[], string[]][] = [
        ...tokens.map((_, i): [string[], string[]] => [tokens.filter((_, j) => j !== i), cuisineTokens]).filter(([t]) => t.length > 0),
        [[], cuisineTokens.length ? cuisineTokens : this.cuisineOf(tokens, dishes, byId)],
        [[], []],
      ];
      if (named.exact.length) attempts.unshift([tokens, cuisineTokens]);
      for (const [t, c] of attempts) {
        const found = evaluate(t, c, false, true).sort(order);
        if (!found.length) continue;
        const seen = new Set<string>();
        for (const { d, r } of found) {
          const base = baseName(d.name);
          if (seen.has(base)) continue;
          seen.add(base);
          alternatives.push({ ...d, restaurant_name: r.name });
          if (alternatives.length === 5) break;
        }
        break;
      }
    }

    const notes: string[] = [];
    if (input.max_price == null && who.budget != null) notes.push(`Dish prices capped at the profile budget of ₹${who.budget}. Pass max_price to change that.`);
    if (corrected.length) notes.push(`Read ${corrected.join(", ")}, probably a typo.`);
    if (ignored.length) notes.push(`Not food words, so left out of the search: ${ignored.join(", ")}.`);
    for (const r of named.exact) if (!r.is_open) notes.push(`${r.name} is closed and cannot take orders.`);
    const blind = unverifiable([...who.allergens, ...avoid]);
    if (blind.length) notes.push(`Restaurants don't declare ${blind.join(", ")}. Dishes were checked by name only, so ask the restaurant before eating.`);

    return {
      city: who.city,
      restaurants: [...grouped.values()].slice(0, input.limit ?? 5),
      total_restaurants: grouped.size,
      total_dishes: hits.length,
      text_matches_before_filters: matchedText,
      searched_for: known.filter((t) => !isId(t)),
      excluded,
      alternatives,
      did_you_mean: named.exact.length ? [] : named.close.map((r) => ({ restaurant_id: r.id, name: r.name, is_open: r.is_open })),
      filters_applied: {
        diet: who.diet, avoid_allergens: [...new Set([...who.allergens, ...avoid])], max_price: maxPrice ?? null,
        max_eta_minutes: input.max_eta_minutes ?? null, min_spice: min_spice ?? null, max_spice: max_spice ?? null,
      },
      notes,
    };
  }

  private cuisineOf(tokens: string[], dishes: Dish[], byId: Map<string, { raw: Restaurant }>): string[] {
    const hit = dishes.find((d) => tokens.length > 0 && tokens.every((t) => wordsMatch(tokenize(d.name), t)));
    return hit ? tokenize(byId.get(hit.restaurant_id)!.raw.cuisine) : [];
  }

  /**
   * Restaurant names only count when the whole name is there. "Spice House 7" does not exist but
   * "Dosa Junction 7" does: that comes back as did_you_mean, so the agent asks instead of guessing.
   */
  private matchNames(query: string, restaurants: Restaurant[]) {
    const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
    const q = plain(query);
    const scored = restaurants
      .map((r) => {
        const words = plain(r.name);
        const brandHits = words.slice(0, -1).filter((w) => q.includes(w)).length;
        return { r, words, exact: words.every((w) => q.includes(w)), score: brandHits + (q.includes(words.at(-1)!) ? 1.5 : 0) };
      })
      .sort((a, b) => b.score - a.score);
    const exact = scored.filter((s) => s.exact);
    const used = new Set(exact.flatMap((s) => s.words));
    return { exact: exact.map((s) => s.r), close: scored.filter((s) => s.score >= 1.5).slice(0, 3).map((s) => s.r), rest: tokenize(q.filter((w) => !used.has(w)).join(" ")) };
  }

  async menu(who: Profile, restaurantId: string, opts: { only_allowed?: boolean } = {}) {
    const r = await this.restaurant(restaurantId);
    const km = distanceKm(r, who);
    const dishes = await this.db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id", [r.id]);
    const menu: MenuDish[] = dishes.map((d) => {
      const v: Violation[] = checkDish(d, who);
      return { ...dishView(d, km), allowed: v.length === 0, blocked_reasons: v.map((x) => x.reason) };
    });
    const deliverable = r.city === who.city;
    return {
      restaurant: restaurantView(r, who),
      can_order: r.is_open && deliverable,
      cannot_order_reason: !r.is_open ? `${r.name} is closed.` : !deliverable ? `${r.name} is in ${r.city}; the delivery address is in ${who.city}.` : null,
      dishes: opts.only_allowed ? menu.filter((d) => d.allowed) : menu,
      blocked_dishes: menu.filter((d) => !d.allowed).length,
    };
  }
}

export const baseName = (n: string) => n.replace(/ \((Regular|Large|Combo|Special)\)$/, "");
