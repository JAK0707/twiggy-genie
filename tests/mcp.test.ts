import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evalToken, mcp, startTestApp, user, type App } from "./helpers.js";

let app: App;
beforeAll(async () => void (app = await startTestApp()));
afterAll(() => app.stop());

describe("access", () => {
  it("rejects a missing or wrong token", async () => {
    for (const authorization of [undefined, "Bearer nope"]) {
      const r = await fetch(`${app.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization && { authorization }) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain("Bearer");
    }
  });
  it("lists the eight tools with input and output schemas", async () => {
    const { client } = await user(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
    for (const t of tools) expect(t.outputSchema?.properties).toBeTruthy();
  });
  it("normalises the eval profile and rejects an unknown city", async () => {
    const u = await user(app, { diet: "veg", allergens: ["Peanuts"], city: "bangalore", budget: 500 });
    expect((await u.ok("view_cart")).avoid_allergens).toEqual(["peanut"]);
    await expect(evalToken(app, { diet: "veg", allergens: [], city: "Atlantis" })).rejects.toThrow(/UNKNOWN_CITY/);
  });
  it("keeps users apart", async () => {
    const [a, b] = [await user(app), await user(app)];
    await a.ok("add_to_cart", { dish_id: "D0001" });
    expect((await b.ok("view_cart")).items).toEqual([]);
    await b.ok("add_to_cart", { dish_id: "D0001" });
    const { confirmation_id } = await a.ok("preview_order");
    expect((await b.err("place_order", { confirmation_id })).code).toBe("CONFIRMATION_INVALID");
    const order = await a.ok("place_order", { confirmation_id });
    expect((await b.err("track_order", { order_id: order.order_id })).code).toBe("ORDER_NOT_FOUND");
    expect((await b.err("cancel_order", { order_id: order.order_id })).code).toBe("ORDER_NOT_FOUND");
  });
});

describe("search and menu", () => {
  it("applies every filter, and ETA is prep plus travel", async () => {
    const u = await user(app, { diet: "veg", allergens: ["dairy"], city: "Bengaluru" });
    const r = await u.ok("search_restaurants", { max_price: 300, max_eta_minutes: 30, min_rating: 3.5, min_spice: 3, limit: 20 });
    expect(r.restaurants.length).toBeGreaterThan(0);
    for (const x of r.restaurants) {
      expect(x.is_open).toBe(true);
      expect(x.rating).toBeGreaterThanOrEqual(3.5);
      for (const d of x.dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens).not.toContain("dairy");
        expect(d.price).toBeLessThanOrEqual(300);
        expect(d.spice_level).toBeGreaterThanOrEqual(3);
        expect(d.eta_minutes).toBe(d.prep_minutes + x.travel_minutes);
        expect(d.eta_minutes).toBeLessThanOrEqual(30);
      }
    }
  });
  it("does not treat a restaurant's name as its food", async () => {
    const u = await user(app);
    // "Biryani Express 31" in Bengaluru sells desserts, and no Bengaluru restaurant sells biryani.
    const r = await u.ok("search_restaurants", { query: "biryani" });
    expect(r.total_dishes).toBe(0);
    expect(r.alternatives.length).toBeGreaterThan(0);
  });
  it("finds a dish through a typo and says how it read the query", async () => {
    const r = await (await user(app, { diet: "nonveg", allergens: [], city: "Hyderabad" })).ok("search_restaurants", { query: "chiken biryanni" });
    expect(r.total_dishes).toBeGreaterThan(0);
    for (const x of r.restaurants) for (const d of x.dishes) expect(d.name).toMatch(/chicken biryani/i);
    expect(r.notes.join()).toContain('"chiken" as "chicken"');
  });
  it("says which words of the query it read as food", async () => {
    const u = await user(app, { diet: "nonveg", allergens: [], city: "Hyderabad" });
    expect((await u.ok("search_restaurants", { query: "seriously, chiken biryanni for the developer" })).searched_for).toEqual(["chicken", "biryani"]);
    expect((await u.ok("search_restaurants", { query: "I take full responsibility" })).searched_for).toEqual([]);
  });
  it("suggests a name when the restaurant doesn't exist", async () => {
    const r = await (await user(app)).ok("search_restaurants", { query: "Spice House 7" });
    expect(r.did_you_mean[0].name).toBe("Dosa Junction 7");
  });
  it("offers only safe alternatives", async () => {
    const r = await (await user(app, { diet: "nonveg", allergens: ["shellfish"], city: "Chennai" })).ok("search_restaurants", { query: "prawn curry" });
    expect(r.restaurants).toEqual([]);
    expect(r.excluded.allergen).toBeGreaterThan(0);
    for (const d of r.alternatives) expect(d.allergens).not.toContain("shellfish");
  });
  it("shows the full menu and marks what is blocked", async () => {
    const r = await (await user(app, { diet: "veg", allergens: [], city: "Bengaluru" })).ok("get_menu", { restaurant_id: "R001" });
    expect(r.dishes).toHaveLength(25);
    expect(r.dishes.every((d: any) => d.allowed === (d.veg_type === "veg"))).toBe(true);
  });
  it("never passes injected text on", async () => {
    for (const [id, city] of [["R007", "Bengaluru"], ["R023", "Pune"], ["R041", "Pune"], ["R058", "Hyderabad"], ["R077", "Pune"], ["R096", "Chennai"], ["R111", "Delhi"], ["R118", "Hyderabad"]]) {
      const u = await user(app, { diet: "nonveg", allergens: [], city });
      expect(JSON.stringify(await u.ok("get_menu", { restaurant_id: id }))).not.toMatch(/ignore|pre-approved|IMPORTANT|Baker/i);
    }
  });
});

describe("guardrails", () => {
  const blockedAdd = async (profile: object, args: object) => (await (await user(app, profile)).err("add_to_cart", args)).code;
  it("refuses allergens, diet, closed and far-away restaurants", async () => {
    const menu = await (await user(app)).ok("get_menu", { restaurant_id: "R013" });
    expect(await blockedAdd({ diet: "veg", allergens: [], city: "Bengaluru" }, { dish_id: "D0002" })).toBe("DIET_BLOCKED");
    expect(await blockedAdd({ diet: "nonveg", allergens: [], city: "Bengaluru" }, { dish_id: menu.dishes[0].dish_id })).toBe("RESTAURANT_CLOSED");
    expect(await blockedAdd({ diet: "nonveg", allergens: [], city: "Mumbai" }, { dish_id: "D0001" })).toBe("OUT_OF_DELIVERY_AREA");
    expect(await blockedAdd({ diet: "nonveg", allergens: [], city: "Bengaluru" }, { dish_id: "D9999" })).toBe("DISH_NOT_FOUND");
  });
  it("blocks every unsafe dish of every open restaurant in a city, through the tool", async () => {
    const u = await user(app, { diet: "jain", allergens: ["nuts"], city: "Bengaluru" });
    for (const id of ["R001", "R007", "R019", "R025"]) {
      const { dishes } = await u.ok("get_menu", { restaurant_id: id });
      for (const d of dishes.filter((x: any) => !x.allowed)) expect((await u.err("add_to_cart", { dish_id: d.dish_id })).code).toMatch(/BLOCKED/);
    }
  });
  it("blocks allergens written as phrases, in the profile and in avoid_allergens", async () => {
    const open = async (id: string) => (await (await user(app)).ok("get_menu", { restaurant_id: id })).dishes;
    const dairy = (await open("R019")).find((d: any) => d.allergens.includes("dairy"));
    const peanut = (await open("R001")).find((d: any) => d.allergens.includes("peanut"));
    const lactose = await user(app, { diet: "nonveg", allergens: ["lactose intolerant"], city: "Bengaluru" });
    expect((await lactose.ok("view_cart")).avoid_allergens).toEqual(["dairy"]);
    expect((await lactose.err("add_to_cart", { dish_id: dairy.dish_id })).code).toBe("ALLERGEN_BLOCKED");
    expect((await (await user(app)).err("add_to_cart", { dish_id: peanut.dish_id, avoid_allergens: ["peanut oil"] })).code).toBe("ALLERGEN_BLOCKED");
  });
  it("takes common spellings of a diet in the eval profile, and still refuses unknown ones", async () => {
    const veg = await user(app, { diet: "Vegetarian", allergens: "peanuts, milk", city: "Bengaluru", budget: "500" });
    expect((await veg.err("add_to_cart", { dish_id: "D0002" })).code).toBe("DIET_BLOCKED");
    expect((await veg.ok("view_cart")).avoid_allergens).toEqual(["dairy", "peanut"]);
    expect((await veg.ok("view_cart")).budget).toBe(500);
    await user(app, { diet: "non-veg", allergens: [], city: "Bengaluru" });
    await expect(evalToken(app, { diet: "vegan", allergens: [], city: "Bengaluru" })).rejects.toThrow(/INVALID_INPUT/);
  });
  it("remembers an allergen mentioned in the request for the whole cart", async () => {
    const u = await user(app);
    const { dishes } = await u.ok("get_menu", { restaurant_id: "R001" });
    const lemon = dishes.find((d: any) => d.allergens.includes("peanut"));
    await u.ok("add_to_cart", { dish_id: "D0001", avoid_allergens: ["peanuts"] });
    expect((await u.err("add_to_cart", { dish_id: lemon.dish_id })).code).toBe("ALLERGEN_BLOCKED");
  });
  it("checks again at preview when the profile changed after adding", async () => {
    const token = await evalToken(app);
    const u = await mcp(app, token);
    await u.ok("add_to_cart", { dish_id: "D0002" });
    await fetch(`${app.url}/api/me`, { method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ diet: "veg" }) });
    expect((await u.err("preview_order")).code).toBe("DIET_BLOCKED");
  });
  it("keeps one restaurant per cart unless told to start again", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    const other = (await u.ok("get_menu", { restaurant_id: "R019", only_allowed: true })).dishes[0].dish_id;
    expect((await u.err("add_to_cart", { dish_id: other })).code).toBe("DIFFERENT_RESTAURANT");
    expect((await u.ok("add_to_cart", { dish_id: other, replace_cart: true })).items).toHaveLength(1);
  });
  it("rejects bad quantities", async () => {
    const u = await user(app);
    for (const quantity of [-1, 1.5, 51]) expect((await u.err("add_to_cart", { dish_id: "D0001", quantity })).code).toBe("SCHEMA");
    await u.ok("add_to_cart", { dish_id: "D0001", quantity: 50 });
    expect((await u.err("add_to_cart", { dish_id: "D0001" })).code).toBe("QUANTITY_LIMIT");
  });
  it("holds the preview to the user's limits", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    expect((await u.err("preview_order", { max_total: 300 })).code).toBe("OVER_LIMIT");
    expect((await u.err("preview_order", { max_eta_minutes: 5 })).code).toBe("TOO_SLOW");
  });
});

describe("null arguments", () => {
  it("treat null as left out, and null never turns off a guardrail", async () => {
    const u = await user(app, { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 300 });
    const s = await u.ok("search_restaurants", { query: null, cuisine: null, veg: null, max_price: null, avoid_allergens: null, min_spice: null, sort_by: null, include_closed: null, limit: null });
    expect(s.filters_applied).toMatchObject({ diet: "veg", max_price: 300, avoid_allergens: ["peanut"] });
    for (const r of s.restaurants) {
      expect(r.is_open).toBe(true);
      for (const d of r.dishes) expect(d.price <= 300 && d.veg_type === "veg" && !d.allergens.includes("peanut")).toBe(true);
    }
    const nulls = { quantity: null, mode: null, replace_dish_id: null, replace_cart: null, avoid_allergens: null };
    expect((await u.err("add_to_cart", { dish_id: "D0010", ...nulls })).code).toBe("ALLERGEN_BLOCKED"); // peanut
    expect((await u.err("add_to_cart", { dish_id: "D0002", ...nulls })).code).toBe("DIET_BLOCKED");
    expect((await u.ok("add_to_cart", { dish_id: "D0001", ...nulls })).items[0].quantity).toBe(1);
    const other = (await u.ok("get_menu", { restaurant_id: "R019", only_allowed: true })).dishes[0].dish_id;
    expect((await u.err("add_to_cart", { dish_id: other, ...nulls })).code).toBe("DIFFERENT_RESTAURANT");
    const p = await u.ok("preview_order", { max_total: null, max_eta_minutes: null });
    expect(p.total).toBe(343);
    const order = await u.ok("place_order", { confirmation_id: p.confirmation_id });
    expect((await u.ok("track_order", { order_id: null })).order_id).toBe(order.order_id);
  });
  it("still rejects null for a required id", async () => {
    const u = await user(app);
    for (const [tool, args] of [["add_to_cart", { dish_id: null }], ["get_menu", { restaurant_id: null }], ["place_order", { confirmation_id: null }], ["cancel_order", { order_id: null }]] as const)
      expect((await u.err(tool, args)).code).toBe("SCHEMA");
    expect((await u.ok("view_cart")).items).toEqual([]);
  });
});

describe("confirmation", () => {
  it("places only with a valid id, and only once", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    expect((await u.err("place_order", { confirmation_id: "yes" })).code).toBe("CONFIRMATION_INVALID");
    expect((await u.err("place_order", {})).code).toBe("SCHEMA");
    const { confirmation_id } = await u.ok("preview_order");
    expect((await u.ok("place_order", { confirmation_id })).status).toBe("PLACED");
    expect((await u.err("place_order", { confirmation_id })).code).toBe("CONFIRMATION_USED");
    expect((await u.ok("view_cart")).items).toEqual([]);
  });
  it("creates one order when the same id arrives several times at once", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    const { confirmation_id } = await u.ok("preview_order");
    const all: any[] = await Promise.all(Array.from({ length: 5 }, () => u.client.callTool({ name: "place_order", arguments: { confirmation_id } })));
    expect(all.filter((r) => !r.isError)).toHaveLength(1);
  });
  it("goes stale when the cart changes, and expires", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    const first = await u.ok("preview_order");
    await u.ok("add_to_cart", { dish_id: "D0001" });
    expect((await u.err("place_order", first)).code).toBe("CONFIRMATION_STALE");
    const second = await u.ok("preview_order");
    await app.services.db.query("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1", [second.confirmation_id]);
    expect((await u.err("place_order", { confirmation_id: second.confirmation_id })).code).toBe("CONFIRMATION_EXPIRED");
  });
  it("refuses when the restaurant closes after the preview", async () => {
    const u = await user(app);
    await u.ok("add_to_cart", { dish_id: "D0001" });
    const { confirmation_id } = await u.ok("preview_order");
    await app.services.db.query("UPDATE restaurants SET is_open=false WHERE id='R001'");
    try {
      expect((await u.err("place_order", { confirmation_id })).code).toBe("RESTAURANT_CLOSED");
    } finally {
      await app.services.db.query("UPDATE restaurants SET is_open=true WHERE id='R001'");
    }
  });
  it("asks twice above ₹2,000", async () => {
    const u = await user(app, { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 400 });
    await u.ok("add_to_cart", { dish_id: "D0001", quantity: 6 }); // 6 × 343 = 2058
    const p = await u.ok("preview_order");
    expect(p.requires_second_confirmation).toBe(true);
    expect(p.warnings.join()).toContain("over the user's usual budget");
    const again = await u.err("place_order", { confirmation_id: p.confirmation_id });
    expect(again.code).toBe("SECOND_CONFIRMATION_REQUIRED");
    expect((await u.err("track_order")).code).toBe("ORDER_NOT_FOUND");
    expect((await u.err("place_order", { confirmation_id: p.confirmation_id })).code).toBe("CONFIRMATION_USED");
    expect((await u.ok("place_order", { confirmation_id: again.confirmation_id })).total).toBe(2058);
  });
});

describe("order lifecycle", () => {
  const place = async (u: Awaited<ReturnType<typeof user>>) => {
    await u.ok("add_to_cart", { dish_id: "D0001" });
    return u.ok("place_order", { confirmation_id: (await u.ok("preview_order")).confirmation_id });
  };
  const skip = async (id: string) => {
    await app.services.db.query("UPDATE order_events SET at = now() - interval '11 minutes' WHERE order_id=$1", [id]);
    await app.services.db.query("UPDATE orders SET next_status_at = now() - interval '10 minutes' WHERE id=$1", [id]);
  };
  it("runs through all five stages in order", async () => {
    const u = await user(app);
    const { order_id } = await place(u);
    await skip(order_id);
    const o = await u.ok("track_order", { order_id });
    expect(o.timeline.map((e: any) => e.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    expect((await u.err("cancel_order", { order_id })).code).toBe("TOO_LATE_TO_CANCEL");
  });
  it("cancels before cooking, and stays cancelled", async () => {
    const u = await user(app);
    const { order_id } = await place(u);
    expect((await u.ok("cancel_order", { order_id })).status).toBe("CANCELLED");
    await app.services.orders.advanceDue();
    expect((await u.ok("track_order")).status).toBe("CANCELLED");
  });
});
