import { Field } from "./ui";
import type { Meta } from "./api";

export interface ProfileDraft { diet: string; allergens: string[]; city: string; address: string; budget: string; other: string; lat?: number; lng?: number }
export const DIET_LABEL: Record<string, string> = { veg: "Vegetarian", jain: "Jain", eggetarian: "Veg and egg", nonveg: "Everything" };
const words = (s: string) => s.replace(/_/g, " ");

export const toPayload = (d: ProfileDraft) => ({
  diet: d.diet, city: d.city, address: d.address || undefined, budget: d.budget ? Number(d.budget) : null, ...(d.lat != null && { lat: d.lat, lng: d.lng }),
  allergens: [...d.allergens, ...d.other.split(",").map((x) => x.trim()).filter(Boolean)],
});

export function ProfileForm({ meta, draft, onChange }: { meta: Meta; draft: ProfileDraft; onChange: (d: ProfileDraft) => void }) {
  const set = (patch: Partial<ProfileDraft>) => onChange({ ...draft, ...patch });
  const locate = () => navigator.geolocation?.getCurrentPosition((p) => set({ lat: p.coords.latitude, lng: p.coords.longitude }));
  return (
    <>
      <fieldset>
        <legend>What do you eat?</legend>
        <div className="picks">
          {meta.diets.map((d) => (
            <label key={d} className="pick"><input type="radio" name="diet" checked={draft.diet === d} onChange={() => set({ diet: d })} /><span>{DIET_LABEL[d] ?? d}</span></label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>What must never be in your food?</legend>
        <div className="picks">
          {meta.allergens.map((a) => (
            <label key={a} className="pick"><input type="checkbox" checked={draft.allergens.includes(a)} onChange={(e) => set({ allergens: e.target.checked ? [...draft.allergens, a] : draft.allergens.filter((x) => x !== a) })} /><span>{words(a)}</span></label>
          ))}
        </div>
        <input value={draft.other} onChange={(e) => set({ other: e.target.value })} placeholder="Anything else, separated by commas" aria-label="Other allergens" maxLength={120} />
      </fieldset>
      <div className="pair">
        <Field label="City"><select value={draft.city} onChange={(e) => set({ city: e.target.value, lat: undefined, lng: undefined })}>{meta.cities.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label="Usual budget per order"><input inputMode="numeric" value={draft.budget} onChange={(e) => set({ budget: e.target.value.replace(/\D/g, "").slice(0, 5) })} placeholder="₹500" /></Field>
      </div>
      <Field label="Delivery address" hint={draft.lat != null ? "Using your current location for delivery times." : "Delivery times count from the city centre until you share your location."}>
        <input value={draft.address} onChange={(e) => set({ address: e.target.value })} placeholder="Flat, street, area" autoComplete="street-address" maxLength={200} />
      </Field>
      <button type="button" className="quiet" onClick={locate}>Use my location</button>
    </>
  );
}
