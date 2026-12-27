import { useState } from "react";
import { api, rupees, type Cart, type Order } from "./api";
import { Problem, VegMark } from "./ui";

const STEPS = [["PLACED", "Placed"], ["ACCEPTED", "Accepted"], ["PREPARING", "Cooking"], ["OUT_FOR_DELIVERY", "On its way"], ["DELIVERED", "Delivered"]] as const;

/** The live cart, printed like the paper bill of a neighbourhood restaurant. */
export function Bill({ cart, orders, onCart, onOrder }: { cart: Cart | null; orders: Order[]; onCart: (c: Cart) => void; onOrder: (o: Order) => void }) {
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const act = async (fn: () => Promise<void>) => {
    setError("");
    try { await fn(); } catch (e) { setError((e as Error).message); }
  };
  // "set" covers the whole dish, and a friend may have a line of the same dish. So count all of them.
  const step = (dish_id: string, by: 1 | -1) => act(async () => {
    const now = cart!.items.filter((i) => i.dish_id === dish_id).reduce((s, i) => s + i.quantity, 0);
    onCart(await api("/cart/items", { body: { dish_id, quantity: now + by, mode: "set" } }));
  });
  const invite = () => act(async () => {
    const { code } = await api<{ code: string }>("/cart/group", { method: "POST" });
    onCart(await api("/cart"));
    await navigator.clipboard?.writeText(`${location.origin}/g/${code}`).then(() => setCopied(true), () => {});
  });
  const current = orders.find((o) => !["DELIVERED", "CANCELLED"].includes(o.status)) ?? orders[0];
  const past = orders.filter((o) => o !== current).slice(0, 3);

  return (
    <aside className="side" aria-label="Your cart and orders">
      <div className="bill">
        <h2>{cart?.restaurant?.name ?? "Your cart"}</h2>
        {!cart?.items.length ? <p className="empty">Nothing here yet. Dishes show up as Genie adds them, from this chat or any connected assistant.</p> : (
          <>
            <ul>
              {cart.items.map((i) => (
                <li key={i.dish_id + i.added_by}>
                  <VegMark type={i.veg_type} />
                  <span className="dish">{i.name}{i.added_by && <small>added by {i.added_by}</small>}</span>
                  <span className="qty">
                    <button onClick={() => step(i.dish_id, -1)} aria-label={`One less ${i.name}`}>−</button>{i.quantity}<button onClick={() => step(i.dish_id, 1)} aria-label={`One more ${i.name}`}>+</button>
                  </span>
                  <b>{rupees(i.line_total)}</b>
                </li>
              ))}
            </ul>
            <p className="sum"><span>Total</span><b>{rupees(cart.total)}</b></p>
            {cart.over_budget && <p className="note">{rupees(cart.total - cart.budget!)} over your usual {rupees(cart.budget!)}.</p>}
            <p className="to">About {cart.eta_minutes} min to {cart.delivery_address}</p>
            {cart.avoid_allergens.length > 0 && <p className="to">Checked for {cart.avoid_allergens.map((a) => a.replace(/_/g, " ")).join(", ")}</p>}
            {cart.group_code
              ? <p className="share"><span>{copied ? "Link copied. " : ""}Friends can add dishes at</span><input readOnly value={`${location.origin}/g/${cart.group_code}`} onFocus={(e) => e.target.select()} aria-label="Group order link" /></p>
              : <button className="quiet" onClick={invite}>Order with friends</button>}
          </>
        )}
        <Problem>{error}</Problem>
      </div>
      {current && (
        <div className="order">
          <h2>{current.restaurant.name}<span>{rupees(current.total)}</span></h2>
          <p className="to">{current.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}</p>
          {current.status === "CANCELLED" ? <p className="note">Cancelled</p> : (
            <ol className="steps">{STEPS.map(([s, label]) => { const at = STEPS.findIndex(([x]) => x === current.status); const me = STEPS.findIndex(([x]) => x === s); return <li key={s} className={me < at || current.status === "DELIVERED" ? "done" : me === at ? "now" : ""} aria-current={me === at ? "step" : undefined}>{label}</li>; })}</ol>
          )}
          {current.can_cancel && <button className="quiet" onClick={() => act(async () => onOrder(await api(`/orders/${current.order_id}/cancel`, { method: "POST" })))}>Cancel order</button>}
        </div>
      )}
      {past.length > 0 && <div className="past"><h2>Earlier</h2><ul>{past.map((o) => <li key={o.order_id}><span>{o.items.map((i) => i.name).join(", ")}</span><b>{o.status === "CANCELLED" ? "Cancelled" : rupees(o.total)}</b></li>)}</ul></div>}
    </aside>
  );
}
