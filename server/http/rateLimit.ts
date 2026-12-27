import type { NextFunction, Request, Response } from "express";

/** Fixed one-minute window per caller, in memory. Enough for one instance; use Redis for several. */
export function rateLimit(perMinute: number) {
  const seen = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (seen.size > 10_000) for (const [k, v] of seen) if (v.reset < now) seen.delete(k);
    const key = req.headers.authorization?.slice(-24) ?? res.locals.userId ?? req.ip ?? "?";
    const hit = seen.get(key);
    const entry = hit && hit.reset > now ? hit : { n: 0, reset: now + 60_000 };
    entry.n++;
    seen.set(key, entry);
    if (entry.n <= perMinute) return next();
    res.set("retry-after", String(Math.ceil((entry.reset - now) / 1000))).status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests. Wait a minute." } });
  };
}
