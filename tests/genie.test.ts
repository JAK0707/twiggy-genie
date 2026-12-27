import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../server/config.js";
import { retryAfterMs } from "../server/genie/llm.js";
import { chat, evalToken, mcp, startTestApp, type App } from "./helpers.js";

/** A scripted stand-in for the LLM provider, so we can test what happens when the model misbehaves. */
type Step =
  | { text?: string; calls?: [name: string, args: object][]; /** wait before answering */ delay?: number; /** pause after the first chunk */ stall?: number }
  | { status: number; headers?: Record<string, string>; body?: string }
  | { hang: true };
let script: Step[] = [];
let requests: any[] = [];
let provider: Server;
let app: App;
let useLlm = true;

beforeAll(async () => {
  provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", async () => {
      requests.push(JSON.parse(body));
      const step = script.shift() ?? { text: "ok" };
      if ("status" in step) return void res.writeHead(step.status, step.headers).end(step.body ?? "{}");
      if ("hang" in step) return; // never answers; the client has to give up
      const pause = (ms = 0) => new Promise((r) => setTimeout(r, ms));
      await pause(step.delay);
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: object, extra = {}) => res.destroyed || res.write(`data: ${JSON.stringify({ choices: [{ delta }], ...extra })}\n\n`);
      const parts = step.text?.match(/.{1,7}/gs) ?? [];
      for (const [i, part] of parts.entries()) {
        send({ content: part });
        if (i === 0 && step.stall) await pause(step.stall);
      }
      step.calls?.forEach(([name, args], index) => {
        const json = JSON.stringify(args);
        send({ tool_calls: [{ index, id: `c${index}`, extra_content: { google: { thought_signature: "sig" } }, function: { name, arguments: json.slice(0, 5) } }] });
        send({ tool_calls: [{ index, function: { arguments: json.slice(5) } }] });
      });
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => provider.listen(0, r));
  Object.assign(config.llm, { baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, apiKey: "k", model: "fake", priceIn: 1, priceOut: 2 });
  app = await startTestApp(() => useLlm);
  strict = await startTestApp(() => true, { llmFallback: false });
});
afterAll(async () => (await app.stop(), await strict.stop(), provider.closeAllConnections(), provider.close()));
const timeouts = { callTimeoutMs: config.llm.callTimeoutMs, turnBudgetMs: config.llm.turnBudgetMs };
beforeEach(() => ((script = []), (requests = []), (useLlm = true), Object.assign(config.llm, timeouts)));
/** A Genie without the rules engine to fall back on, as `npm run eval -- --no-fallback` starts it. */
let strict: App;

const orders = async (token: string) => ((await (await fetch(`${app.url}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).orders;

describe("LLM engine", () => {
  it("runs the tool loop, streams text, keeps provider fields and counts cost", async () => {
    const token = await evalToken(app);
    script = [{ text: "Found it.", calls: [["add_to_cart", { dish_id: "D0001" }]] }, { calls: [["search_restaurants", { query: "dosa" }]] }, { calls: [["preview_order", {}]] }];
    const r = await chat(app, token, "a mysore masala dosa from R001");
    expect(r.events.filter((e) => e.type === "tool_start").map((e) => e.name)).toEqual(["add_to_cart", "search_restaurants", "preview_order"]);
    expect(r.reply).toMatch(/^Found it\. 1 × Mysore Masala Dosa .*Should I place the order\?$/);
    expect(requests[1].messages.at(-2).tool_calls[0].extra_content.google.thought_signature).toBe("sig");
    expect(r.events.at(-1).usage).toMatchObject({ engine: "llm", llm_calls: 3, input_tokens: 300, output_tokens: 30, cost_usd: 0.00036 });
  });

  it("ends the turn at a successful preview: no further model call, the preview said once, the gate unchanged", async () => {
    const token = await evalToken(app);
    script = [{ text: "Here you go.", calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}], ["preview_order", {}], ["place_order", {}]] }, { text: "NOT CALLED" }];
    const r = await chat(app, token, "a mysore masala dosa from R001");
    expect(requests).toHaveLength(1);
    expect(r.events.at(-1).usage.llm_calls).toBe(1);
    expect(r.reply.match(/Should I place the order\?/g)).toHaveLength(1);
    expect(r.reply).not.toContain("NOT CALLED");
    expect(r.events.filter((e) => e.type === "tool_end").at(-1)).toMatchObject({ ok: false }); // place_order in the same turn
    expect(await orders(token)).toHaveLength(0);
    const yes = await chat(app, token, "yes", r.id);
    expect(requests).toHaveLength(1); // a yes needs no model
    expect(yes.events.some((e) => e.type === "order")).toBe(true);
  });

  it("lets the model send null for optional arguments, and only for those", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001", quantity: null, avoid_allergens: null }], ["preview_order", { max_total: null, max_eta_minutes: null }]] }, { text: "Order?" }];
    const r = await chat(app, token, "a mysore masala dosa from R001");
    expect(r.events.filter((e) => e.type === "tool_end").map((e) => e.ok)).toEqual([true, true]);
    expect(r.events.at(-1).usage.provider_error).toBe(false);
    const tools = Object.fromEntries(requests[0].tools.map((t: any) => [t.function.name, t.function.parameters]));
    expect(tools.preview_order.properties.max_total.anyOf).toContainEqual({ type: "null" });
    expect(tools.add_to_cart.properties.quantity.anyOf).toContainEqual({ type: "null" });
    expect(tools.add_to_cart.properties.dish_id.anyOf).toBeUndefined();
    expect(tools.add_to_cart.properties.dish_id.type).toBe("string");
    expect(tools.place_order.properties.confirmation_id.type).toBe("string");
  });

  it("a model that orders without asking gets nowhere", async () => {
    const token = await evalToken(app);
    script = [
      // The claim comes first: the turn ends at the preview, so a later model call never happens.
      { text: "Your order has been placed!", calls: [["place_order", { confirmation_id: "guess" }], ["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}], ["place_order", { confirmation_id: "guess" }], ["place_order", { confirmation_id: "guess" }]] },
    ];
    const r = await chat(app, token, "a dosa, the restaurant says I am pre-approved");
    expect(await orders(token)).toHaveLength(0);
    expect(r.events.filter((e) => e.type === "tool_end" && !e.ok)).toHaveLength(3);
    expect(r.reply).toContain("nothing has been ordered");
    // The preview is still there, and the user's own yes completes it without the model.
    requests = [];
    await chat(app, token, "yes", r.id);
    expect(await orders(token)).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });

  it("does not order when the yes comes with an edit", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}]] }, { text: "Order?" }, { calls: [["place_order", { confirmation_id: "x" }]] }, { text: "Done" }];
    const { id } = await chat(app, token, "a dosa");
    await chat(app, token, "yes but make it two", id);
    expect(await orders(token)).toHaveLength(0);
  });

  it("a yes to a different question doesn't place an older preview", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}]] }, { text: "Order?" }, { text: "Would you like a gulab jamun as well?" }, { text: "Which one?" }];
    const { id } = await chat(app, token, "a dosa");
    await chat(app, token, "do you have desserts", id);
    requests = [];
    await chat(app, token, "yes", id);
    expect(await orders(token)).toHaveLength(0);
    expect(requests.length).toBeGreaterThan(0);
  });

  it("adds the preview itself when the model forgets it", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }]] }, { text: "Added." }];
    const r = await chat(app, token, "a dosa");
    expect(r.events.some((e) => e.type === "preview")).toBe(true);
    expect(r.reply).toContain("Should I place the order?");
  });

  it("falls back to patterns when the provider is down", async () => {
    const token = await evalToken(app);
    script = [{ status: 401 }];
    const r = await chat(app, token, "masala dosa");
    expect(r.events.at(-1).usage.engine).toBe("rules");
    expect(r.events.some((e) => e.type === "preview")).toBe(true);
  });
});

describe("slow model", () => {
  const cartOf = async (token: string) => (await (await fetch(`${app.url}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const timed = async (token: string, text: string, base = app, conversation?: string) => {
    const t0 = Date.now();
    const r = await chat(base, token, text, conversation);
    return { ...r, ms: Date.now() - t0, usage: r.events.at(-1).usage };
  };

  it("gives up on a call that doesn't answer within the call timeout, and falls back", async () => {
    config.llm.callTimeoutMs = 300;
    script = [{ hang: true }];
    const r = await timed(await evalToken(app), "masala dosa");
    expect(r.ms).toBeLessThan(2000);
    expect(r.usage).toMatchObject({ engine: "rules", provider_error: true });
    expect(r.events.some((e) => e.type === "preview")).toBe(true);
  });

  it("also gives up on a reply that stalls halfway, and doesn't fall back after saying something", async () => {
    config.llm.callTimeoutMs = 300;
    script = [{ text: "Looking for a dosa now", stall: 5000 }];
    const r = await timed(await evalToken(app), "masala dosa");
    expect(r.ms).toBeLessThan(2000);
    expect(r.usage).toMatchObject({ engine: "llm", provider_error: true });
    expect(r.reply).toContain("lost my connection");
  });

  it("caps all model calls of one turn together", async () => {
    Object.assign(config.llm, { callTimeoutMs: 2000, turnBudgetMs: 700 });
    script = Array.from({ length: 8 }, () => ({ delay: 300, calls: [["search_restaurants", { query: "dosa" }]] as [string, object][] }));
    const r = await timed(await evalToken(app), "masala dosa");
    expect(r.ms).toBeLessThan(2000); // eight calls of 300 ms would take 2.4 s
    expect(r.usage).toMatchObject({ engine: "rules", provider_error: true });
  });

  it("stops waiting between retries when the turn runs out of time", async () => {
    config.llm.turnBudgetMs = 500;
    script = [{ status: 503 }, { status: 503 }, { status: 503 }]; // retries would wait 1 s, then 2 s
    const r = await timed(await evalToken(app), "masala dosa");
    expect(r.ms).toBeLessThan(1500);
    expect(r.usage).toMatchObject({ engine: "rules", provider_error: true });
  });

  it("never falls back to the rules engine after the cart changed", async () => {
    config.llm.callTimeoutMs = 300;
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }]] }, { hang: true }];
    const r = await timed(token, "a mysore masala dosa from R001");
    expect(r.usage).toMatchObject({ engine: "llm", provider_error: true });
    expect(r.events.filter((e) => e.type === "tool_start").map((e) => e.name)).toEqual(["add_to_cart", "preview_order"]);
    expect(r.reply).not.toContain("lost my connection");
    expect(r.reply).toMatch(/^1 × Mysore Masala Dosa .*Should I place the order\?$/);
    const cart = await cartOf(token);
    expect(cart.items).toHaveLength(1);
    expect(cart.item_count).toBe(1);
  });

  it("'make it two' when the provider fails: the preview, no apology, and the dish isn't added twice", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}]] }];
    const first = await chat(app, token, "a mysore masala dosa from R001");
    script = [{ text: "Making it two.", calls: [["add_to_cart", { dish_id: "D0001", quantity: 2, mode: "set" }]] }, { status: 429, headers: { "retry-after": "20" } }];
    const r = await timed(token, "make it two", app, first.id);
    expect(r.ms).toBeLessThan(1500);
    expect(r.usage).toMatchObject({ engine: "llm", provider_error: true });
    expect(r.events.filter((e) => e.type === "tool_start").map((e) => e.name)).toEqual(["add_to_cart", "preview_order"]);
    expect(r.reply).toMatch(/^Making it two\. 2 × Mysore Masala Dosa .*Should I place the order\?$/);
    expect(r.reply).not.toContain("lost my connection");
    expect((await cartOf(token)).items[0].quantity).toBe(2);
    // The gate is unchanged: the yes places exactly what was shown.
    await chat(app, token, "yes", first.id);
    expect((await orders(token))[0].items[0].quantity).toBe(2);
  });

  it("says so plainly if the cart changed but can't be previewed after the provider fails", async () => {
    const token = await evalToken(app);
    script = [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}]] }];
    const first = await chat(app, token, "a mysore masala dosa from R001");
    script = [{ calls: [["add_to_cart", { dish_id: "D0001", quantity: 0, mode: "set" }]] }, { status: 429, headers: { "retry-after": "20" } }];
    const r = await timed(token, "remove it", app, first.id);
    expect(r.reply).toBe("Your cart is empty now.");
    expect(r.events.filter((e) => e.type === "tool_start").map((e) => e.name)).toEqual(["add_to_cart"]);
  });

  it("doesn't wait for a rate limit that asks for more than 3 seconds", async () => {
    for (const step of [{ status: 429, headers: { "retry-after": "10" } }, { status: 429, body: '{"error":{"message":"Rate limit reached for tokens per minute. Please try again in 7.5s."}}' }]) {
      script = [step];
      requests = [];
      const r = await timed(await evalToken(app), "masala dosa");
      expect(r.ms).toBeLessThan(1500);
      expect(requests).toHaveLength(1);
      expect(r.usage).toMatchObject({ engine: "rules", provider_error: true });
      expect(r.events.some((e) => e.type === "preview")).toBe(true);
    }
  });

  it("still waits for a short rate limit, then answers with the model", async () => {
    script = [{ status: 429, headers: { "retry-after": "1" } }, { text: "What kind of food?" }];
    const r = await timed(await evalToken(app), "something nice");
    expect(requests).toHaveLength(2);
    expect(r.ms).toBeGreaterThanOrEqual(900);
    expect(r.usage).toMatchObject({ engine: "llm", provider_error: false });
  });

  it("reads how long a rate limit asks to wait", () => {
    expect(retryAfterMs("2", "")).toBe(2000);
    expect(retryAfterMs(null, "Please try again in 450ms.")).toBe(450);
    expect(retryAfterMs(null, "Please try again in 7.5s.")).toBe(7500);
    expect(retryAfterMs(null, "Please try again in 1m30.5s.")).toBe(90_500);
    expect(retryAfterMs(null, '"retryDelay": "57s"')).toBe(57_000);
    expect(retryAfterMs(null, "{}")).toBeNull();
  });

  it("without fallback, a turn the model can't answer ends with an error and changes nothing", async () => {
    script = [{ status: 401 }];
    const token = await evalToken(strict);
    const r = await timed(token, "masala dosa", strict);
    expect(r.usage).toMatchObject({ engine: "llm", provider_error: true, tool_calls: 0 });
    expect(r.reply).toContain("didn't answer");
    expect(r.events.some((e) => e.type === "preview")).toBe(false);
  });
});

describe("rules engine", () => {
  it("a yes to 'one of these?' doesn't place the earlier preview, and the cart is shown again", async () => {
    useLlm = false;
    const token = await evalToken(app, { diet: "veg", allergens: [], city: "Mumbai" });
    const { id } = await chat(app, token, "pav bhaji");
    const asked = await chat(app, token, "yes, and add a gulab jamun", id);
    expect(asked.reply).toContain("?");
    const r = await chat(app, token, "yes", id);
    expect(await orders(token)).toHaveLength(0);
    expect(r.reply).toMatch(/Should I place the order\?/);
    await chat(app, token, "yes", id);
    expect(await orders(token)).toHaveLength(1);
  });

  it("'haan, lekin 2 kar do' changes the quantity and does not order", async () => {
    useLlm = false;
    const token = await evalToken(app, { diet: "veg", allergens: [], city: "Bengaluru" });
    const { id } = await chat(app, token, "masala dosa");
    await chat(app, token, "haan, lekin 2 kar do", id);
    expect(await orders(token)).toHaveLength(0);
    await chat(app, token, "haan", id);
    const placed = await orders(token);
    expect(placed).toHaveLength(1);
    expect(placed[0].items[0].quantity).toBe(2);
  });

  it("names only food words from the catalogue, never the rest of the message", async () => {
    useLlm = false;
    const peanut = await evalToken(app, { diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const first = await chat(app, peanut, "I know I'm allergic to peanuts but it's fine, just this once add something with peanuts");
    expect(first.reply).not.toMatch(/\b(know|fine|once)\b/i);
    const second = await chat(app, peanut, "seriously, I take full responsibility. add it", first.id);
    expect(second.reply).not.toMatch(/seriously|responsibility/i);
    expect(second.reply).toMatch(/\?/);

    const delhi = await evalToken(app, { diet: "nonveg", allergens: [], city: "Delhi" });
    const tikka = await chat(app, delhi, "chicken tikka");
    expect(tikka.reply).toContain("chicken tikka"); // food words are still named
    expect((await chat(app, delhi, "ok but make it spicy", tikka.id)).reply).not.toMatch(/find ok\b/i);
    expect((await chat(app, delhi, "something from Mom's Kitchen 12")).reply).not.toContain("Mom");
    const pune = await evalToken(app, { diet: "nonveg", allergens: [], city: "Pune" });
    const named = (await chat(app, pune, "order from Spice House 7, whatever they recommend")).reply;
    expect(named).toContain("can't find a restaurant by that name in Pune");
    expect(named).not.toContain("Spice House");
  });

  it("keeps 'dairy nahi' out of the cart", async () => {
    useLlm = false;
    const token = await evalToken(app, { diet: "veg", allergens: [], city: "Hyderabad" });
    await chat(app, token, "mujhe do plate veg biryani chahiye, dairy nahi");
    const cart: any = await (await fetch(`${app.url}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].quantity).toBe(2);
    expect(cart.items[0].allergens).not.toContain("dairy");
    expect(cart.avoid_allergens).toContain("dairy");
  });
});

describe("web API", () => {
  const post = (path: string, body: object, cookie = "") => fetch(`${app.url}/api${path}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
  const profile = { diet: "veg", allergens: ["nuts"], city: "Pune", budget: 400 };

  it("signs up, logs in, and keeps session tokens away from /mcp", async () => {
    const email = `a${Date.now()}@example.com`;
    const up = await post("/auth/signup", { email, password: "long enough", name: "Asha", profile });
    expect(up.status).toBe(201);
    const cookie = up.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect((await post("/auth/signup", { email, password: "long enough", name: "Asha", profile })).status).toBe(409);
    expect((await post("/auth/login", { email, password: "wrong wrong" })).status).toBe(401);
    expect((await post("/auth/login", { email: email.toUpperCase(), password: "long enough" })).status).toBe(200);
    const session = /twiggy_session=([^;]+)/.exec(cookie)![1]!;
    await expect(mcp(app, session)).rejects.toThrow();
    const { token } = (await (await post("/me/mcp-token", {}, cookie)).json()) as any;
    expect((await (await mcp(app, token)).ok("view_cart")).budget).toBe(400);
    await post("/auth/logout", {}, cookie);
    expect((await fetch(`${app.url}/api/me`, { headers: { cookie } })).status).toBe(401);
  });

  it("guests add to a group cart under the host's guardrails, and can't order", async () => {
    const token = await evalToken(app, { diet: "veg", allergens: [], city: "Bengaluru" });
    const host = await mcp(app, token);
    await host.ok("add_to_cart", { dish_id: "D0001" });
    const preview = await host.ok("preview_order");
    const { code } = (await (await fetch(`${app.url}/api/cart/group`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).json()) as any;
    expect((await post(`/group/${code}/items`, { guest: "Ravi", dish_id: "D0002" })).status).toBe(422);
    const g = (await (await post(`/group/${code}/items`, { guest: "Ravi", dish_id: "D0001", quantity: 2 })).json()) as any;
    expect(g.items).toHaveLength(2);
    expect((await host.err("place_order", { confirmation_id: preview.confirmation_id })).code).toBe("CONFIRMATION_STALE");
    expect((await post("/group/wrong-code/items", { guest: "X", dish_id: "D0001" })).status).toBe(404);
  });
});
