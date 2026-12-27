import { baseName, tokenize } from "../services/catalog.js";
import { fromHinglish, isHinglish, isNo, isSpecific, isYes, parseSlots, toNumber, type Slots } from "./nlu.js";
import type { Option, Turn } from "./state.js";

/**
 * Genie without a language model. It covers the ordering flows with patterns, so the app still works
 * with no API key or when the LLM provider is down or rate-limited. Safety does not depend on it:
 * the MCP server and the gate apply to both engines alike.
 */
export async function runRules(t: Turn): Promise<void> {
  const text = fromHinglish(t.text);
  const lower = text.toLowerCase();
  const { state } = t;
  const hi = isHinglish(t.text);
  const L = (en: string, hinglish: string) => t.say(hi ? hinglish : en);
  const asked = state.asked;
  state.asked = null;

  if (state.pending && isYes(t.text)) return confirmOrder(t);
  if (state.pending && isNo(t.text)) {
    state.pending = null;
    return L("Okay, nothing was ordered. Your cart is still here if you want to change something.", "Theek hai, kuch order nahi kiya. Cart abhi bhi yahin hai, kuch badalna ho toh batao.");
  }
  if (asked && asked.kind !== "details") {
    if (isYes(t.text)) {
      if (asked.kind === "replace_cart") return addAndPreview(t, { ...asked.args, replace_cart: true }, asked.slots);
      return order(t, { ...asked.slots, restaurant: asked.name });
    }
    if (isNo(t.text)) return L("Okay. What would you like instead?", "Theek hai. Phir kya chahiye?");
  }

  if (isYes(t.text) && !state.pending) {
    if (state.options.length > 1) {
      t.offer(state.options);
      return t.say(`Which one: ${list(state.options)}?`);
    }
    if (!state.options.length) return preview(t);
  }

  if (/\bcancel\b/.test(lower)) return cancelOrder(t);
  if (/\b(track|status)\b|where('?s| is).*\b(order|food)\b|\border\b.*\bwhere is\b/.test(lower)) return trackOrder(t);
  if (/\b(clear|empty)\b.*\bcart\b|\bstart over\b/.test(lower)) {
    const cart = await t.call("view_cart");
    if (cart.ok) for (const i of cart.data.items) await t.call("add_to_cart", { dish_id: i.dish_id, quantity: 0, mode: "set" });
    return t.say("Your cart is empty. What would you like?");
  }
  if (/\b(show|view|see|check|what'?s in|my)\b.*\b(cart|basket)\b|^\s*cart\s*$/.test(lower)) return preview(t);
  if (/\b(usual|same as last time|reorder|order again|last order)\b/.test(lower)) return usual(t);

  const picked = pickOption(lower, state.options);
  if (picked) return addAndPreview(t, { dish_id: picked.dish_id, quantity: parseSlots(lower.replace(/\b(option|number|#)\s*\d\b|\b\d\b|\bone\b/g, " ")).quantity ?? asked?.slots.quantity ?? 1 }, asked?.slots ?? {});

  const swap = /\b(?:swap|replace|change|exchange|switch)\s+(?:the |my |that )?(.+?)\s+(?:for|with|to)\s+(.+)/.exec(lower);
  if (swap) return swapDish(t, swap[1]!, parseSlots(swap[2]!));
  if (/\b(make (it|that)|something)\b.*\b(less spicy|milder|mild)\b/.test(lower)) {
    const cart = await t.call("view_cart");
    if (cart.ok && cart.data.items.length) return swapDish(t, "", { lessSpicy: true }, cart.data);
  }
  const remove = /\b(?:remove|delete|take out|drop)\s+(?:the |my )?(.+)|^(.+?)\s+remove\b/.exec(lower);
  if (remove) return removeDish(t, remove[1] ?? remove[2]!);
  if (await changeQuantity(t, lower)) return;

  if (/^\s*(hi|hello|hey|namaste|help|yo)\b[\s!.]*$/.test(lower))
    return L(`Hi ${t.profile.name.split(" ")[0]}. Tell me what you feel like, for example "something spicy under 300 in 30 minutes".`, `Namaste ${t.profile.name.split(" ")[0]}! Batao kya khana hai, jaise "kuch teekha 300 se kam".`);

  let slots = parseSlots(t.text);
  // The reply to "what do you feel like?" fills in the original request rather than replacing it.
  if (asked?.kind === "details") slots = { ...asked.slots, ...slots, avoid: [...new Set([...(asked.slots.avoid ?? []), ...(slots.avoid ?? [])])] };
  if (slots.avoid && !slots.avoid.length) delete slots.avoid;

  if (!isSpecific(slots)) {
    state.asked = { kind: "details", slots };
    const at = t.hour < 11 ? "a dosa, idli or something else for breakfast" : t.hour < 16 ? "biryani, a North Indian meal or something light" : t.hour < 19 ? "chaat, a roll or something sweet" : "biryani, Chinese or something light";
    return L(`What do you feel like: ${at}? A budget helps too.`, `Kya khane ka mann hai: ${at}? Budget bhi bata do.`);
  }
  if (slots.lessSpicy) (slots.maxSpice ??= 2), delete slots.lessSpicy;
  const adding = /\b(add|also|too|as well|with that|and a|one more)\b/.test(lower);
  if (adding && !slots.restaurant) {
    const cart = await t.call("view_cart");
    if (cart.ok && cart.data.restaurant) return addFromSameRestaurant(t, cart.data, slots);
  }
  return order(t, slots, /\b(show|list|options?|what (do|can|are)|which|suggest|find)\b/.test(lower));
}

// ---- Flows ----------------------------------------------------------------------------------------

/** The yes path. The LLM engine uses it too: placing a confirmed order needs no language model. */
export async function confirmOrder(t: Turn): Promise<void> {
  const r = await t.call("place_order", { confirmation_id: t.state.pending!.confirmation_id });
  if (r.ok) {
    t.state.options = [];
    return t.say(`Ordered. ${r.data.restaurant.name} has it, ₹${r.data.total}, about ${r.data.eta_minutes} minutes. I'll post updates here. You can cancel until the kitchen starts.`);
  }
  if (r.error.code === "SECOND_CONFIRMATION_REQUIRED") return t.say(`Checking once more, because this is over ₹2,000: the total is ₹${r.error.total}. Should I really place this order? Reply yes to order.`);
  if (["CONFIRMATION_STALE", "CONFIRMATION_EXPIRED", "CONFIRMATION_USED"].includes(r.error.code)) {
    t.say("Your cart changed or the preview expired, so I haven't ordered anything. Here is the current version. ");
    return preview(t);
  }
  t.say(`I couldn't place the order. ${r.error.message}`);
}

async function order(t: Turn, s: Slots, browse = false): Promise<void> {
  const qty = s.quantity ?? 1;
  const r = await t.call("search_restaurants", clean({
    query: [s.restaurant, s.dish].filter(Boolean).join(" ") || undefined, cuisine: s.cuisine, veg: s.veg,
    max_price: s.maxPrice ? Math.floor(s.maxPrice / qty) : undefined, max_eta_minutes: s.maxEta, min_spice: s.minSpice, max_spice: s.maxSpice, avoid_allergens: s.avoid, sort_by: s.sort,
  }));
  if (!r.ok) return t.say(`I couldn't search just now. ${r.error.message}`);
  const d = r.data;
  const closed = (d.notes as string[]).find((n) => n.includes("is closed"));
  const blind = (d.notes as string[]).find((n) => n.startsWith("Restaurants don't declare"));

  if (s.restaurant && d.did_you_mean.length) {
    const near = d.did_you_mean[0];
    t.state.asked = { kind: "restaurant", slots: { ...s, restaurant: undefined }, name: near.name };
    // Only names the catalogue confirms: what the user typed after "from" may not be a restaurant at all.
    return t.say(`I can't find a restaurant by that name in ${d.city}. Did you mean ${near.name}?`);
  }
  if (!d.restaurants.length) {
    const options = d.alternatives.map(toOption);
    t.offer(options.slice(0, 3));
    const why = closed ?? explain(d, s);
    // Keep "10" or "for two" in mind for when the user picks one of these.
    if (s.quantity) t.state.asked = { kind: "details", slots: { quantity: s.quantity } };
    if (!options.length) return t.say(`${why} I found nothing else that suits you nearby.`);
    return t.say(`${why} Instead, you could have ${list(options.slice(0, 3))}. Would you like one of these?`);
  }

  const all: Option[] = d.restaurants.flatMap((x: any) => x.dishes.map((dish: any) => toOption({ ...dish, restaurant_name: x.name })));
  const best = topPicks(all, 3);
  if (browse) {
    t.offer(best);
    return t.say(`${blind ? `${blind} ` : ""}Here are ${best.length} that fit: ${list(best)}. Which one would you like?`);
  }
  if (blind) t.say(`${blind} `);
  await addAndPreview(t, clean({ dish_id: best[0]!.dish_id, quantity: qty, avoid_allergens: s.avoid }), s);
  if (t.state.pending && best.length > 1) {
    t.offer(best.slice(1));
    t.say(` If you'd rather have something else, there's also ${list(best.slice(1))}.`);
  }
}

async function addAndPreview(t: Turn, args: Record<string, unknown>, s: Slots): Promise<void> {
  const r = await t.call("add_to_cart", args);
  if (!r.ok) {
    if (r.error.code === "DIFFERENT_RESTAURANT") {
      t.state.asked = { kind: "replace_cart", args, slots: s };
      return t.say("Your cart has dishes from another restaurant, and an order can only come from one. Should I empty the cart and start with this instead?");
    }
    return t.say(r.error.message.replace(/ This check can't be overridden\..*$/, " What would you like instead?"));
  }
  return preview(t, s);
}

async function preview(t: Turn, s: Slots = {}): Promise<void> {
  const r = await t.call("preview_order", clean({ max_total: s.maxPrice, max_eta_minutes: s.maxEta }));
  if (!r.ok) return t.say(r.error.code === "CART_EMPTY" ? "Your cart is empty. What would you like to eat?" : r.error.message);
  t.say(describePreview(r.data));
}

export function describePreview(p: any): string {
  const items = p.cart.items.map((i: any) => `${i.quantity} × ${i.name}`).join(", ");
  const over = p.cart.over_budget ? ` That's over your usual ₹${p.cart.budget}.` : "";
  const twice = p.requires_second_confirmation ? " It's over ₹2,000, so I'll check with you twice." : "";
  return `${items} from ${p.cart.restaurant.name}: ₹${p.total}, about ${p.cart.eta_minutes} minutes, to ${p.cart.delivery_address}.${over}${twice} Should I place the order?`;
}

async function addFromSameRestaurant(t: Turn, cart: any, s: Slots): Promise<void> {
  const inCart = findLine(cart.items, s.dish ?? "");
  if (s.dish && inCart) return addAndPreview(t, { dish_id: inCart.dish_id, quantity: s.quantity ?? 1 }, {});
  const found = await fromMenu(t, cart.restaurant.restaurant_id, s, []);
  if (found.length) return addAndPreview(t, clean({ dish_id: found[0].dish_id, quantity: s.quantity ?? 1, avoid_allergens: s.avoid }), {});
  t.say(`${cart.restaurant.name} has nothing like that for you, and an order can only come from one restaurant. Do you want something else from there?`);
}

async function swapDish(t: Turn, target: string, want: Slots, known?: any): Promise<void> {
  const cart = known ?? (await t.call("view_cart") as any).data;
  if (!cart?.items.length) return t.say("Your cart is empty, so there's nothing to swap. What would you like?");
  const line = /^(it|that|this|dish|)$/.test(target.trim()) ? [...cart.items].sort((a: any, b: any) => b.spice_level - a.spice_level)[0] : findLine(cart.items, target);
  if (!line) return t.say(`I don't see that in your cart. You have ${cart.items.map((i: any) => i.name).join(", ")}. Which one should I swap?`);
  const s: Slots = { ...want, ...(want.lessSpicy ? { maxSpice: line.spice_level - 1, minSpice: undefined } : {}) };
  if (want.lessSpicy && line.spice_level === 0) return t.say(`${line.name} isn't spicy at all. What should I change about it?`);

  let options = await fromMenu(t, cart.restaurant.restaurant_id, s, [line]);
  if (!options.length && cart.items.length === 1) {
    const r = await t.call("search_restaurants", clean({ query: s.dish, cuisine: s.cuisine, max_spice: s.maxSpice, min_spice: s.minSpice, avoid_allergens: s.avoid }));
    if (r.ok) options = r.data.restaurants.flatMap((x: any) => x.dishes).filter((d: any) => baseName(d.name) !== baseName(line.name));
  }
  if (!options.length) return t.say(`I found nothing that fits in place of ${line.name}. Do you want to keep it, or remove it?`);
  t.say(`Swapping ${line.name} (spice ${line.spice_level}) for ${options[0].name} (spice ${options[0].spice_level}). `);
  await addAndPreview(t, clean({ dish_id: options[0].dish_id, quantity: want.quantity ?? line.quantity, replace_dish_id: line.dish_id, avoid_allergens: s.avoid }), {});
}

async function removeDish(t: Turn, target: string): Promise<void> {
  const cart = await t.call("view_cart");
  if (!cart.ok || !cart.data.items.length) return t.say("Your cart is already empty. What would you like?");
  const line = /^(it|that|this)\b/.test(target) && cart.data.items.length === 1 ? cart.data.items[0] : findLine(cart.data.items, target);
  if (!line) return t.say(`I don't see that in your cart. You have ${cart.data.items.map((i: any) => i.name).join(", ")}. Which one should I remove?`);
  await t.call("add_to_cart", { dish_id: line.dish_id, quantity: 0, mode: "set" });
  if (cart.data.items.length === 1) return t.say(`Removed ${line.name}. Your cart is empty. What would you like?`);
  t.say(`Removed ${line.name}. `);
  return preview(t);
}

async function changeQuantity(t: Turn, lower: string): Promise<boolean> {
  const n = "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)";
  const set = new RegExp(`\\bmake\\s+(it|that|them|the .+?|.+?)\\s+(?:to\\s+)?${n}\\b`).exec(lower) ?? new RegExp(`^\\s*(?:i want |just |only )?()${n}(?: of (?:them|it|those|that))?(?: please)?[.!]?\\s*$`).exec(lower);
  const double = /\bdouble (it|that)\b/.test(lower);
  const more = new RegExp(`^\\s*(?:add )?(?:${n}|another)(?: one)?(?: more)?(?: please)?[.!]?\\s*$`).test(lower) && /\b(more|another)\b/.test(lower);
  if (!set && !double && !more) return false;

  const cart = await t.call("view_cart");
  const items = cart.ok ? cart.data.items : [];
  const wanted = set ? toNumber(set[2]!) : null;
  if (!items.length) {
    t.state.asked = { kind: "details", slots: wanted ? { quantity: wanted } : {} };
    t.say(`${wanted ? `${cap(set![2]!)} of what?` : "More of what?"} Your cart is empty. Which dish would you like?`);
    return true;
  }
  const target = set && !/^(it|that|them|)$/.test(set[1]!) ? findLine(items, set[1]!) : items.length === 1 ? items[0] : null;
  if (!target) {
    t.say(`Which one: ${items.map((i: any) => i.name).join(" or ")}?`);
    return true;
  }
  await addAndPreview(t, { dish_id: target.dish_id, mode: "set", quantity: wanted ?? (double ? target.quantity * 2 : target.quantity + 1) }, {});
  return true;
}

async function usual(t: Turn): Promise<void> {
  const q = tokenize(t.text);
  const u = t.usuals.find((x) => tokenize(x.restaurant_name).some((w) => q.includes(w) && w.length > 3)) ?? t.usuals[0];
  if (!u) return t.say("You haven't ordered with me yet, so I don't know your usual. What would you like?");
  t.say(`Your usual is ${u.name} from ${u.restaurant_name}. `);
  await addAndPreview(t, { dish_id: u.dish_id, quantity: u.usual_quantity, mode: "set" }, {});
}

async function trackOrder(t: Turn): Promise<void> {
  const r = await t.call("track_order");
  if (!r.ok) return t.say(r.error.message);
  const o = r.data;
  const status = { PLACED: "waiting for the restaurant to accept", ACCEPTED: "accepted", PREPARING: "being cooked", OUT_FOR_DELIVERY: "on its way", DELIVERED: "delivered", CANCELLED: "cancelled" }[o.status as string];
  t.say(`Your order from ${o.restaurant.name} is ${status}.`);
}

async function cancelOrder(t: Turn): Promise<void> {
  const latest = await t.call("track_order");
  if (!latest.ok) return t.say("You have no order to cancel.");
  if (["DELIVERED", "CANCELLED"].includes(latest.data.status)) return t.say(`Your last order is already ${latest.data.status.toLowerCase()}, so there's nothing to cancel.`);
  const r = await t.call("cancel_order", { order_id: latest.data.order_id });
  t.say(r.ok ? `Cancelled. ${r.data.restaurant.name} won't prepare it.` : r.error.message);
}

// ---- Helpers --------------------------------------------------------------------------------------

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const list = (o: Option[]) => o.map((x) => `${x.name} from ${x.restaurant_name} (₹${x.price})`).join(", ").replace(/, ([^,]*)$/, " or $1");
const toOption = (d: any): Option => ({ dish_id: d.dish_id, name: d.name, restaurant_id: d.restaurant_id, restaurant_name: d.restaurant_name, price: d.price });

/** Three different dishes rather than Regular, Large and Combo of the same one. */
function topPicks(all: Option[], n: number): Option[] {
  const unique = (from: Option[], key: (o: Option) => string) => { const seen = new Set<string>(); return from.filter((o) => !seen.has(key(o)) && seen.add(key(o))); };
  // Different dishes first, then the same dish elsewhere, then other sizes. Never the same line twice.
  const ranked = [...unique(all, (o) => baseName(o.name)), ...unique(all, (o) => baseName(o.name) + o.restaurant_id), ...unique(all, (o) => o.name + o.restaurant_id)];
  return unique(ranked, (o) => o.name + o.restaurant_id).slice(0, n);
}

function findLine(items: any[], target: string): any | null {
  const want = tokenize(target);
  const scored = items.map((i) => ({ i, hits: want.filter((w) => tokenize(i.name).includes(w)).length })).filter((x) => x.hits > 0);
  return scored.sort((a, b) => b.hits - a.hits)[0]?.i ?? null;
}

function pickOption(lower: string, options: Option[]): Option | null {
  if (!options.length) return null;
  const ordinal = /\b(first|1st|second|2nd|third|3rd)\b|\b(?:option|number|#)\s*(\d)\b|^\s*(\d)\s*[.!]?\s*$/.exec(lower);
  if (ordinal) {
    const i = ordinal[1] ? { f: 0, "1": 0, s: 1, "2": 1, t: 2, "3": 2 }[ordinal[1][0]!]! : Number(ordinal[2] ?? ordinal[3]) - 1;
    return options[i] ?? null;
  }
  if (options.length === 1 && isYes(lower)) return options[0]!;
  const words = tokenize(lower);
  if (words.length > 8 || /\b(under|without|no|instead|swap|make)\b/.test(lower)) return null;
  const matches = options.filter((o) => { const name = tokenize(baseName(o.name)); return name.filter((w) => words.includes(w)).length >= Math.min(2, name.length); });
  return matches.length === 1 ? matches[0]! : null;
}

async function fromMenu(t: Turn, restaurantId: string, s: Slots, exclude: { name: string }[]): Promise<any[]> {
  const r = await t.call("get_menu", { restaurant_id: restaurantId, only_allowed: true });
  if (!r.ok) return [];
  const want = tokenize(s.dish ?? "");
  const cuisineOk = !s.cuisine || r.data.restaurant.cuisine === s.cuisine;
  return r.data.dishes
    .filter((d: any) => cuisineOk && !exclude.some((e) => baseName(e.name) === baseName(d.name)))
    .filter((d: any) => want.every((w) => tokenize(d.name).includes(w)))
    .filter((d: any) => (s.maxSpice == null || d.spice_level <= s.maxSpice) && (s.minSpice == null || d.spice_level >= s.minSpice) && (!s.maxPrice || d.price <= s.maxPrice))
    .filter((d: any) => !s.avoid?.some((a) => d.allergens.includes(a)) && (s.veg !== true || d.veg_type === "veg"))
    .sort((a: any, b: any) => b.rating - a.rating);
}

/** Say which rule removed the matches, so "no" comes with a reason. */
function explain(d: any, s: Slots): string {
  // Name only the words search read as food. The rest of the message ("I know it's fine, just this once") is not a dish.
  const food = ((d.searched_for as string[] | undefined) ?? []).join(" ");
  const what = food || (s.cuisine ? `${s.cuisine} food` : "that");
  const x = d.excluded;
  if (!d.text_matches_before_filters) return `I can't find ${what === "that" && s.restaurant ? "a restaurant by that name" : what} in ${d.city}.`;
  if (x.allergen && x.allergen >= Math.max(x.diet, x.price, x.eta, x.spice)) return `I won't add ${what}: every option here contains ${d.filters_applied.avoid_allergens.map((a: string) => a.replace(/_/g, " ")).join(" or ")}, which you avoid.`;
  if (x.diet && x.diet >= Math.max(x.price, x.eta, x.spice)) return `The options for ${what} here don't fit your ${d.filters_applied.diet} diet.`;
  const limits = [x.price && `under ₹${d.filters_applied.max_price}`, x.eta && `within ${s.maxEta} minutes`, x.spice && "at that spice level"].filter(Boolean).join(" and ");
  return `I found no ${what === "that" ? "dish" : what} ${limits || "that is available right now"} that you can eat.`;
}
