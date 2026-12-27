import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "../db.js";
import { canonicalAllergens } from "../domain/allergens.js";
import { AppError } from "../domain/errors.js";
import { resolveCity, resolveLocation } from "../domain/geo.js";
import type { Diet, Profile } from "../domain/types.js";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 86_400_000;
export type TokenKind = "session" | "mcp" | "eval" | "genie";
const TTL: Record<TokenKind, number> = { session: 14 * DAY, mcp: 90 * DAY, eval: 7 * DAY, genie: DAY };

async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scryptAsync(pw, salt, 64)).toString("hex")}`;
}
async function verifyPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await scryptAsync(pw, Buffer.from(salt!, "hex"), 64), Buffer.from(hash!, "hex"));
}
// Used when the email is unknown, so a login takes equally long either way.
const DUMMY_HASH = await hashPassword(randomUUID());

export interface ProfileInput {
  diet: Diet;
  allergens?: string[];
  city: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  budget?: number | null;
}

export class AuthService {
  constructor(private db: Db) {}

  async signup(input: { email: string; password: string; name: string; profile: ProfileInput }) {
    const id = await this.createUser({
      email: input.email.trim().toLowerCase(),
      passwordHash: await hashPassword(input.password),
      name: input.name.trim(),
      kind: "person",
      profile: input.profile,
    });
    return { userId: id, token: await this.issueToken(id, "session") };
  }

  async login(email: string, password: string) {
    const [u] = await this.db.query<{ id: string; password_hash: string | null }>("SELECT id, password_hash FROM users WHERE email = $1", [
      email.trim().toLowerCase(),
    ]);
    const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
    if (!u?.password_hash || !ok) throw new AppError("BAD_CREDENTIALS", "Email or password is wrong.", 401);
    return { userId: u.id, token: await this.issueToken(u.id, "session") };
  }

  /** The automated-test contract: a fresh user with the given profile, and a token for /mcp. */
  async createEvalUser(profile: ProfileInput) {
    const userId = await this.createUser({ email: null, passwordHash: null, name: "Eval user", kind: "eval", profile });
    return { userId, token: await this.issueToken(userId, "eval") };
  }

  private async createUser(u: { email: string | null; passwordHash: string | null; name: string; kind: string; profile: ProfileInput }) {
    const id = randomUUID();
    const city = resolveCity(u.profile.city);
    const at = resolveLocation(city, u.profile.lat, u.profile.lng);
    await this.db.tx(async (q) => {
      const made = await q.query("INSERT INTO users (id,email,password_hash,name,kind) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id", [
        id, u.email, u.passwordHash, u.name, u.kind,
      ]);
      if (!made.length) throw new AppError("EMAIL_TAKEN", "An account with this email already exists. Log in instead.", 409);
      await q.query("INSERT INTO profiles (user_id,diet,allergens,city,address,lat,lng,budget) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [
        id, u.profile.diet, canonicalAllergens(u.profile.allergens ?? []), city, u.profile.address?.trim() || "City centre", at.lat, at.lng, u.profile.budget ?? null,
      ]);
      await q.query("INSERT INTO carts (user_id) VALUES ($1)", [id]);
    });
    return id;
  }

  async issueToken(userId: string, kind: TokenKind): Promise<string> {
    const token = `tw_${kind}_${randomBytes(32).toString("base64url")}`;
    // One live MCP token per person: making a new one revokes the old one.
    if (kind === "mcp") await this.db.query("DELETE FROM tokens WHERE user_id=$1 AND kind='mcp'", [userId]);
    await this.db.query("DELETE FROM tokens WHERE user_id=$1 AND expires_at < now()", [userId]);
    await this.db.query("INSERT INTO tokens (token_hash,user_id,kind,expires_at) VALUES ($1,$2,$3,$4)", [
      sha256(token), userId, kind, new Date(Date.now() + TTL[kind]),
    ]);
    return token;
  }

  async userForToken(token: string | undefined): Promise<{ userId: string; kind: TokenKind } | null> {
    if (!token) return null;
    const [row] = await this.db.query<{ user_id: string; kind: TokenKind }>("SELECT user_id, kind FROM tokens WHERE token_hash=$1 AND expires_at > now()", [sha256(token)]);
    return row ? { userId: row.user_id, kind: row.kind } : null;
  }

  async revoke(token: string) {
    await this.db.query("DELETE FROM tokens WHERE token_hash=$1", [sha256(token)]);
  }

  async profile(userId: string): Promise<Profile & { email: string | null }> {
    const [p] = await this.db.query<Profile & { email: string | null }>(
      "SELECT p.*, u.name, u.email FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1", [userId],
    );
    if (!p) throw new AppError("NO_PROFILE", "Profile not found.", 404);
    return p;
  }

  async updateProfile(userId: string, patch: Partial<ProfileInput>): Promise<Profile> {
    const old = await this.profile(userId);
    const city = patch.city ? resolveCity(patch.city) : old.city;
    const moved = city !== old.city || patch.lat != null;
    const at = moved ? resolveLocation(city, patch.lat, patch.lng) : { lat: old.lat, lng: old.lng };
    const address = patch.address?.trim() || (city !== old.city ? "City centre" : old.address);
    await this.db.query("UPDATE profiles SET diet=$2, allergens=$3, city=$4, address=$5, lat=$6, lng=$7, budget=$8 WHERE user_id=$1", [
      userId, patch.diet ?? old.diet, patch.allergens ? canonicalAllergens(patch.allergens) : old.allergens, city, address, at.lat, at.lng,
      patch.budget === undefined ? old.budget : patch.budget,
    ]);
    return this.profile(userId);
  }
}
