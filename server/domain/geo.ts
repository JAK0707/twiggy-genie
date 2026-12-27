import { config } from "../config.js";
import { AppError } from "./errors.js";

/** Default delivery point per city, used until the user gives a more exact location. */
export const CITIES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.059, lng: 72.8782 },
  Delhi: { lat: 28.6225, lng: 77.2146 },
  Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Chennai: { lat: 13.0689, lng: 80.2747 },
  Pune: { lat: 18.5116, lng: 73.8745 },
};
const ALIASES: Record<string, string> = { bangalore: "Bengaluru", blr: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };

export function resolveCity(raw: string): string {
  const s = raw.trim().toLowerCase();
  const hit = Object.keys(CITIES).find((c) => c.toLowerCase() === s) ?? ALIASES[s];
  if (!hit) throw new AppError("UNKNOWN_CITY", `Twiggy doesn't deliver in "${raw}". Cities: ${Object.keys(CITIES).join(", ")}.`);
  return hit;
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export const travelMinutes = (km: number) => Math.ceil((km / config.travelKmPerHour) * 60);
/** Delivery ETA = prep time + travel time. For a cart, prep is the slowest dish. */
export const etaMinutes = (prep: number, km: number) => prep + travelMinutes(km);

export function resolveLocation(city: string, lat?: number | null, lng?: number | null) {
  const centre = CITIES[city]!;
  if (lat == null || lng == null) return centre;
  if (distanceKm(centre, { lat, lng }) > 60) throw new AppError("LOCATION_OUTSIDE_CITY", `That location is not in ${city}.`);
  return { lat, lng };
}
