export interface CartItem { dish_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; spice_level: number; allergens: string[]; quantity: number; unit_price: number; line_total: number; added_by: string | null }
export interface Cart { restaurant: { restaurant_id: string; name: string } | null; items: CartItem[]; item_count: number; total: number; eta_minutes: number | null; budget: number | null; over_budget: boolean; avoid_allergens: string[]; delivery_address: string; group_code: string | null }
export interface Order { order_id: string; status: string; restaurant: { name: string }; items: { dish_id: string; name: string; quantity: number; unit_price: number }[]; total: number; eta_minutes: number; can_cancel: boolean; delivery_address: string; placed_at: string; timeline: { status: string; at: string }[] }
export interface Profile { name: string; email: string | null; diet: string; allergens: string[]; city: string; address: string; budget: number | null }
export interface Usual { dish_id: string; name: string; restaurant_name: string; times: number }
export interface Meta { cities: string[]; diets: string[]; allergens: string[] }

export class ApiError extends Error { constructor(message: string, public status: number, public code: string) { super(message); } }

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await fetch(`/api${path}`, { method: opts.method ?? (opts.body ? "POST" : "GET"), headers: opts.body ? { "content-type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(data.error?.message ?? "Twiggy can't be reached. Check your connection.", r.status, data.error?.code ?? "");
  return data;
}

/** Reads the chat stream event by event. */
export async function streamChat(body: object, onEvent: (e: any) => void): Promise<void> {
  const r = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok || !r.body) throw new ApiError((await r.json().catch(() => ({}))).error?.message ?? "Genie can't be reached.", r.status, "");
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split("\n\n");
    buffer = parts.pop()!;
    for (const p of parts) if (p.startsWith("data: ")) onEvent(JSON.parse(p.slice(6)));
  }
}
export const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
