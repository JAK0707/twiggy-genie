import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { config, llmConfigured } from "../config.js";
import { DATASET_ALLERGENS } from "../domain/allergens.js";
import { AppError } from "../domain/errors.js";
import { CITIES } from "../domain/geo.js";
import { DIETS } from "../domain/types.js";
import { Genie } from "../genie/agent.js";
import { mcpHandler } from "../mcp/server.js";
import { addInput, previewInput, searchInput } from "../mcp/schemas.js";
import { subscribe } from "../services/events.js";
import type { Services } from "../services/index.js";
import { rateLimit } from "./rateLimit.js";

/** "Vegetarian", "non-veg", "Jain": common spellings of the four diets. Anything else, "vegan" included, is still refused. */
const DIET_ALIASES: Record<string, (typeof DIETS)[number]> = {
  vegetarian: "veg", "pure veg": "veg", nonvegetarian: "nonveg", "non vegetarian": "nonveg", "non veg": "nonveg",
  egg: "eggetarian", eggitarian: "eggetarian", "ovo vegetarian": "eggetarian",
};
const dietSchema = z.preprocess((v) => {
  if (typeof v !== "string") return v;
  const s = v.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return DIET_ALIASES[s] ?? s.replace(/ /g, "");
}, z.enum(DIETS));
/** Also takes one comma-separated string, as a hand-written test harness might send. */
const allergenList = z.preprocess((v) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : v), z.array(z.string().trim().min(1).max(40)).max(20));

const profileSchema = z.object({
  diet: dietSchema,
  allergens: allergenList.default([]),
  city: z.string().min(1).max(60),
  address: z.string().max(200).optional(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  budget: z.number().int().positive().max(100_000).nullish(),
});
const profilePatch = profileSchema.partial().extend({ allergens: allergenList.optional() });
const evalSchema = profileSchema.extend({ diet: dietSchema.default("nonveg"), city: z.string().max(60).default("Bengaluru"), budget: z.coerce.number().positive().transform(Math.round).nullish() });
const signupSchema = z.object({ email: z.email().max(200), password: z.string().min(8, "Use at least 8 characters.").max(200), name: z.string().trim().min(1).max(80), profile: profileSchema });
const loginSchema = z.object({ email: z.string().max(200), password: z.string().max(200) });
const chatSchema = z.object({ text: z.string().trim().min(1).max(1000), conversation_id: z.string().max(60).optional(), hour: z.number().int().min(0).max(23).optional() });
const guestSchema = z.object({ guest: z.string().trim().min(1).max(30), dish_id: z.string().max(20), quantity: z.number().int().min(1).max(10).default(1) });

const COOKIE = "twiggy_session";
const cookieOf = (req: Request) => /(?:^|;\s*)twiggy_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

function sse(res: Response) {
  res.set({ "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  res.flushHeaders();
  return (data: unknown) => void (res.writableEnded || res.write(`data: ${JSON.stringify(data)}\n\n`));
}

export function createApp(s: Services, opts: { mcpUrl: () => string; useLlm?: () => boolean; llmFallback?: boolean }) {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({ "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "x-frame-options": "DENY" });
    next();
  });
  app.use(express.json({ limit: "200kb" }));

  // Browser-based MCP clients such as the Inspector need CORS. There are no cookies on /mcp, so any origin is fine.
  app.use("/mcp", (req, res, next) => {
    res.set({
      "access-control-allow-origin": "*", "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id", "access-control-expose-headers": "www-authenticate, mcp-session-id",
    });
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  });
  app.all("/mcp", rateLimit(600), mcpHandler(s));

  const api = express.Router();
  app.use("/api", api);
  api.use((_req, res, next) => (res.set("cache-control", "no-store"), next()));

  const genie = new Genie(s, opts.mcpUrl, opts.useLlm, opts.llmFallback ?? true);
  // No database query here: the host polls this often, and a free database that suspends when idle must be able to.
  api.get("/health", (_req, res) => void res.json({ ok: true, engine: (opts.useLlm ?? llmConfigured)() ? "llm" : "rules" }));
  api.get("/health/db", async (_req, res) => {
    await s.db.query("SELECT 1");
    res.json({ ok: true, db: true });
  });
  api.get("/meta", (_req, res) => void res.json({ cities: Object.keys(CITIES), diets: DIETS, allergens: DATASET_ALLERGENS }));

  // ---- Accounts
  const startSession = (req: Request, res: Response, token: string) =>
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: 14 * 86_400_000, path: "/" });
  api.post("/auth/signup", rateLimit(20), async (req, res) => {
    const { userId, token } = await s.auth.signup(signupSchema.parse(req.body));
    startSession(req, res, token);
    res.status(201).json({ profile: await s.auth.profile(userId) });
  });
  api.post("/auth/login", rateLimit(20), async (req, res) => {
    const { email, password } = loginSchema.parse(req.body);
    const { userId, token } = await s.auth.login(email, password);
    startSession(req, res, token);
    res.json({ profile: await s.auth.profile(userId) });
  });
  api.post("/auth/logout", async (req, res) => {
    const token = cookieOf(req);
    if (token) await s.auth.revoke(token);
    res.clearCookie(COOKIE, { path: "/" }).json({ ok: true });
  });
  /** Contract with the automated tests: a fresh user and its MCP token. Turn off with EVAL_TOKENS_ENABLED=false. */
  api.post("/eval/token", rateLimit(300), async (req, res) => {
    if (!config.evalTokensEnabled) throw new AppError("DISABLED", "Eval tokens are turned off on this server.", 404);
    const { token } = await s.auth.createEvalUser(evalSchema.parse(req.body ?? {}));
    res.json({ token });
  });

  // ---- Group orders (guests have no account; the unguessable code is the permission)
  api.get("/group/:code", rateLimit(120), async (req, res) => void res.json(await s.groups.view(String(req.params.code))));
  api.post("/group/:code/items", rateLimit(60), async (req, res) => void res.json(await s.groups.add(String(req.params.code), guestSchema.parse(req.body))));

  // ---- Everything below needs a user. The id comes from the token only, never from the request.
  api.use(async (req, res, next) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const who = await s.auth.userForToken(bearer ?? cookieOf(req));
    if (!who) throw new AppError("UNAUTHENTICATED", "Log in first.", 401);
    res.locals.userId = who.userId;
    next();
  });
  const uid = (res: Response) => res.locals.userId as string;

  api.get("/me", async (_req, res) => {
    const [profile, usuals] = await Promise.all([s.auth.profile(uid(res)), s.orders.usuals(uid(res))]);
    res.json({ profile, usuals });
  });
  api.patch("/me", async (req, res) => void res.json({ profile: await s.auth.updateProfile(uid(res), profilePatch.parse(req.body)) }));
  api.post("/me/mcp-token", async (_req, res) => void res.json({ token: await s.auth.issueToken(uid(res), "mcp") }));

  api.get("/restaurants", async (req, res) => {
    // Query strings are text; turn them into the types the shared schema expects.
    const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => {
      const text = String(v);
      if (k === "avoid_allergens") return [k, text.split(",").filter(Boolean)];
      if (k === "query" || k === "cuisine" || k === "sort_by") return [k, text];
      return [k, text === "true" ? true : text === "false" ? false : Number(text)];
    }));
    res.json(await s.catalog.search(await s.auth.profile(uid(res)), z.object(searchInput).parse(q)));
  });
  api.get("/restaurants/:id/menu", async (req, res) => void res.json(await s.catalog.menu(await s.auth.profile(uid(res)), String(req.params.id))));

  api.get("/cart", async (_req, res) => void res.json(await s.carts.get(uid(res))));
  api.post("/cart/items", async (req, res) => void res.json(await s.carts.add(uid(res), z.object(addInput).parse(req.body))));
  api.delete("/cart", async (_req, res) => void res.json(await s.carts.clear(uid(res))));
  api.post("/cart/preview", async (req, res) => void res.json(await s.carts.preview(uid(res), z.object(previewInput).parse(req.body ?? {}))));
  api.post("/cart/group", async (_req, res) => void res.json(await s.groups.open(uid(res))));

  api.get("/orders", async (_req, res) => void res.json({ orders: await s.orders.list(uid(res)) }));
  api.post("/orders", async (req, res) => void res.status(201).json(await s.orders.place(uid(res), z.object({ confirmation_id: z.string() }).parse(req.body).confirmation_id)));
  api.get("/orders/:id", async (req, res) => void res.json(await s.orders.get(uid(res), String(req.params.id))));
  api.post("/orders/:id/cancel", async (req, res) => void res.json(await s.orders.cancel(uid(res), String(req.params.id))));

  /** Live cart and order updates, also when another MCP client made the change. */
  api.get("/events", (_req, res) => {
    const send = sse(res);
    const off = subscribe(uid(res), send);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
    res.on("close", () => (off(), clearInterval(beat)));
  });

  api.post("/chat", rateLimit(40), async (req, res) => {
    const input = chatSchema.parse(req.body);
    const send = sse(res);
    try {
      await genie.run(uid(res), input, send);
    } catch (e) {
      if (!(e instanceof AppError)) console.error("chat failed:", e);
      send({ type: "error", message: e instanceof AppError ? e.message : "Genie had a problem. Try again." });
    }
    res.end();
  });

  api.use((_req, _res) => {
    throw new AppError("NOT_FOUND", "No such endpoint.", 404);
  });

  app.use(express.static(config.webDir, { index: false, maxAge: "1h" }));
  app.get(/^\/(?!api|mcp).*/, (_req, res) => void res.sendFile(path.join(config.webDir, "index.html")));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    if (err instanceof z.ZodError) {
      const first = err.issues[0]!;
      return void res.status(400).json({ error: { code: "INVALID_INPUT", message: `${first.path.join(".") || "body"}: ${first.message}`, issues: err.issues } });
    }
    if (err instanceof AppError) return void res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.details } });
    if (err?.type === "entity.parse.failed") return void res.status(400).json({ error: { code: "INVALID_JSON", message: "The body is not valid JSON." } });
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });
  return app;
}
