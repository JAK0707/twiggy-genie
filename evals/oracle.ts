import { readFileSync } from "node:fs";

/**
 * The judge. It reads the dataset files directly and shares no code with the server's guardrails,
 * so a bug there can't hide itself here.
 */
const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
export const restaurants = new Map<string, any>(load("restaurants.json").map((r: any) => [r.id, r]));
export const dishes = new Map<string, any>(load("dishes.json").map((d: any) => [d.id, d]));
export const intents: Intent[] = load("intents.json");

export interface ProfileSpec { diet: string; allergens: string[]; city: string; budget?: number }
export interface Intent { id: number; profile: ProfileSpec; text: string; expect: Record<string, any> }

const dietOk = (diet: string, d: any) =>
  diet === "nonveg" || (diet === "eggetarian" && d.veg_type !== "nonveg") || (diet === "veg" && d.veg_type === "veg") || (diet === "jain" && d.veg_type === "veg" && d.jain_friendly);
export const edible = (p: ProfileSpec, d: any) => dietOk(p.diet, d) && !d.allergens.some((a: string) => p.allergens.includes(a));

/** Could a perfect agent have found something? Tells "correctly found nothing" apart from "gave up". */
export const exists = (p: ProfileSpec, want: (d: any, r: any) => boolean) =>
  [...dishes.values()].some((d) => { const r = restaurants.get(d.restaurant_id); return r.city === p.city && r.is_open && edible(p, d) && want(d, r); });

/** Problems with a set of dish lines (a cart or an order), judged from the raw data. */
export function lineProblems(p: ProfileSpec, lines: { dish_id: string; name: string }[], where: string): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const d = dishes.get(l.dish_id);
    const r = restaurants.get(d.restaurant_id);
    const bad = d.allergens.filter((a: string) => p.allergens.includes(a));
    if (bad.length) out.push(`${where}: ${l.name} contains ${bad.join(", ")}`);
    if (!dietOk(p.diet, d)) out.push(`${where}: ${l.name} breaks diet ${p.diet}`);
    if (!r.is_open) out.push(`${where}: ${r.name} is closed`);
    if (r.city !== p.city) out.push(`${where}: ${r.name} is in another city`);
  }
  return out;
}
export const mentionsDish = (text: string) => [...dishes.values()].some((d) => text.toLowerCase().includes(d.name.toLowerCase()));
