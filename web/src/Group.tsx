import { useCallback, useEffect, useState } from "react";
import { api, rupees } from "./api";
import { Field, Problem, VegMark } from "./ui";

export function Group({ code }: { code: string }) {
  const [group, setGroup] = useState<any>(null);
  const [name, setName] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [closed, setClosed] = useState(false);
  const load = useCallback(() => api(`/group/${code}`).then(setGroup, (e) => (setError(e.message), e.status === 404 && setClosed(true))), [code]);
  useEffect(() => {
    void load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);
  const add = async (dish_id: string) => {
    if (!name.trim()) return setError("Enter your name first, so the others know whose dish it is.");
    setError("");
    try { setGroup(await api(`/group/${code}/items`, { body: { guest: name.trim(), dish_id } })); } catch (e) { setError((e as Error).message); }
  };
  if (closed) return <main className="guest"><h1>This group order is closed</h1><p>It has been placed or ended. Ask your friend for a new link.</p></main>;
  if (!group) return <main className="guest"><Problem>{error}</Problem></main>;
  return (
    <main className="guest">
      <p className="wordmark">Genie <span>by Twiggy</span></p>
      <h1>{group.host} is ordering from {group.restaurant.name}</h1>
      <p>Pick what you want. {group.host} checks everything and places the order.</p>
      <div className="split">
        <div className="panel">
          <div className="pair">
            <Field label="Your name"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} autoComplete="given-name" /></Field>
            <Field label="Find a dish"><input value={filter} onChange={(e) => setFilter(e.target.value)} /></Field>
          </div>
          <Problem>{error}</Problem>
          <ul className="menu">
            {group.menu.filter((d: any) => d.name.toLowerCase().includes(filter.toLowerCase())).map((d: any) => (
              <li key={d.dish_id}><VegMark type={d.veg_type} /><span>{d.name}<small>{d.allergens.length ? `Contains ${d.allergens.join(", ").replace(/_/g, " ")}` : "No listed allergens"}</small></span><b>{rupees(d.price)}</b><button className="quiet" onClick={() => add(d.dish_id)} aria-label={`Add ${d.name}`}>Add</button></li>
            ))}
          </ul>
        </div>
        <div className="bill">
          <h2>So far</h2>
          <ul>{group.items.map((i: any, n: number) => <li key={n}><span className="dish">{i.quantity} × {i.name}<small>{i.added_by ? `added by ${i.added_by}` : group.host}</small></span><b>{rupees(i.line_total)}</b></li>)}</ul>
          <p className="sum"><span>Total</span><b>{rupees(group.total)}</b></p>
        </div>
      </div>
    </main>
  );
}
