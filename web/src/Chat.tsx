import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { rupees, streamChat, type Order, type Profile, type Usual } from "./api";
import { VegMark } from "./ui";
import { useVoice } from "./useVoice";

interface Tool { id: string; name: string; args: unknown; ok?: boolean; summary?: string; ms?: number }
interface Reply { from: "genie"; key: number; text: string; tools: Tool[]; preview?: any; options?: any[]; note?: string; done: boolean }
type Entry = Reply | { from: "user"; key: number; text: string } | { from: "status"; key: number; text: string };

const DOING: Record<string, string> = {
  search_restaurants: "Searching dishes", get_menu: "Reading the menu", add_to_cart: "Updating the cart", view_cart: "Checking the cart",
  preview_order: "Preparing the preview", place_order: "Placing the order", track_order: "Checking the order", cancel_order: "Cancelling the order",
};
const STATUS: Record<string, string> = {
  ACCEPTED: "accepted your order", PREPARING: "is cooking your order", OUT_FOR_DELIVERY: "has handed your food to the rider", DELIVERED: "delivered your order. Enjoy!", CANCELLED: "won't prepare your order. It's cancelled",
};

function suggestions(hour: number, profile: Profile, usuals: Usual[]): string[] {
  const seasonal = hour < 11 ? ["Idli or dosa in 30 minutes", "A light breakfast under 200"] : hour < 16 ? ["Something spicy under 300 in 30 minutes", "A light lunch"] : hour < 19 ? ["Chaat and snacks under 200", "Something sweet"] : ["Biryani for two", "Dinner under 350, not too spicy"];
  return [...(usuals[0] ? [`My usual from ${usuals[0].restaurant_name}`] : []), ...seasonal, profile.diet === "nonveg" ? "Kuch teekha mangwa do, 300 se kam" : "Kuch accha veg khana, 250 se kam"].slice(0, 4);
}

export function Chat({ profile, usuals, orderEvent, hidden }: { profile: Profile; usuals: Usual[]; orderEvent: Order | null; hidden: boolean }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const conversation = useRef<string>(undefined);
  const spoken = useRef(false);
  const nextKey = useRef(1);
  const end = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());

  const send = useCallback(async (message: string, byVoice = false) => {
    const clean = message.trim();
    if (!clean) return;
    spoken.current = byVoice;
    setText("");
    setBusy(true);
    const key = nextKey.current++;
    const reply: Reply = { from: "genie", key: nextKey.current++, text: "", tools: [], done: false };
    setEntries((e) => [...e, { from: "user", key, text: clean }, reply]);
    const update = (fn: (r: Reply) => Reply) => setEntries((e) => e.map((x) => (x.key === reply.key ? fn(x as Reply) : x)));
    let full = "";
    try {
      await streamChat({ text: clean, conversation_id: conversation.current, hour: new Date().getHours() }, (ev) => {
        if (ev.type === "text") (full += ev.delta), update((r) => ({ ...r, text: r.text + ev.delta }));
        else if (ev.type === "tool_start") update((r) => ({ ...r, tools: [...r.tools, ev] }));
        else if (ev.type === "tool_end") update((r) => ({ ...r, tools: r.tools.map((t) => (t.id === ev.id ? { ...t, ...ev } : t)) }));
        else if (ev.type === "preview") update((r) => ({ ...r, preview: ev.preview }));
        else if (ev.type === "options") update((r) => ({ ...r, options: ev.options }));
        else if (ev.type === "engine" && ev.note) update((r) => ({ ...r, note: ev.note }));
        else if (ev.type === "done") conversation.current = ev.conversation_id;
        else if (ev.type === "error") update((r) => ({ ...r, text: r.text || ev.message }));
      });
    } catch (e) {
      update((r) => ({ ...r, text: (e as Error).message }));
    }
    update((r) => ({ ...r, done: true }));
    setBusy(false);
    if (spoken.current) voice.speak(full);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const heard = useCallback((t: string) => void send(t, true), [send]);
  const voice = useVoice(heard);

  // The kitchen talks back: each status change arrives over SSE and lands in the conversation.
  useEffect(() => {
    if (!orderEvent || !STATUS[orderEvent.status]) return;
    const id = orderEvent.order_id + orderEvent.status;
    if (seen.current.has(id)) return;
    seen.current.add(id);
    setEntries((e) => [...e, { from: "status", key: nextKey.current++, text: `${orderEvent.restaurant.name} ${STATUS[orderEvent.status]}` }]);
  }, [orderEvent]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [entries, hidden]);

  const lastReply = entries.findLast((e) => e.from === "genie") as Reply | undefined;
  const submit = (e: FormEvent) => (e.preventDefault(), busy || void send(text));

  return (
    <section className="chat" hidden={hidden} aria-label="Chat with Genie">
      <div className="talk" aria-live="polite">
        {!entries.length && (
          <div className="opening">
            <h1>What are you eating, {profile.name.split(" ")[0]}?</h1>
            <div className="picks">{suggestions(new Date().getHours(), profile, usuals).map((s) => <button key={s} className="idea" onClick={() => send(s)}>{s}</button>)}</div>
          </div>
        )}
        {entries.map((e) =>
          e.from === "user" ? <p key={e.key} className="said">{e.text}</p>
          : e.from === "status" ? <p key={e.key} className="status">{e.text}</p>
          : <GenieReply key={e.key} r={e} live={e === lastReply && !busy} send={send} />,
        )}
        <div ref={end} />
      </div>
      <form className="ask" onSubmit={submit}>
        {voice.problem && <p className="problem" role="alert">{voice.problem}</p>}
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={voice.listening ? "Listening…" : "Something spicy under ₹300"} aria-label="Message to Genie" maxLength={1000} autoFocus />
        {voice.supported && (
          <button type="button" className={`icon ${voice.listening ? "on" : ""}`} onClick={voice.listen} aria-label={voice.listening ? "Stop listening" : "Speak"} aria-pressed={voice.listening} disabled={busy}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
        )}
        <button className="main" disabled={busy || !text.trim()}>Send</button>
      </form>
    </section>
  );
}

function GenieReply({ r, live, send }: { r: Reply; live: boolean; send: (t: string) => void }) {
  const working = r.tools.find((t) => t.ok === undefined);
  return (
    <article className="reply">
      {r.note && <p className="note">{r.note}</p>}
      {r.tools.length > 0 && (
        <details className="trace">
          <summary>{working ? `${DOING[working.name] ?? working.name}…` : `${r.tools.length} ${r.tools.length === 1 ? "step" : "steps"}: ${r.tools.at(-1)!.summary}`}</summary>
          <ol>
            {r.tools.map((t) => (
              <li key={t.id} className={t.ok === false ? "refused" : ""}>
                <b>{DOING[t.name] ?? t.name}</b> {t.summary}{t.ms != null && <time> {t.ms} ms</time>}
                <code>{t.name} {JSON.stringify(t.args)}</code>
              </li>
            ))}
          </ol>
        </details>
      )}
      {r.text ? <p>{r.text}</p> : !r.done && !working && <p className="thinking">Thinking…</p>}
      {r.preview && <Preview p={r.preview} live={live} send={send} />}
      {live && r.options && <div className="picks">{r.options.map((o, i) => <button key={o.dish_id} className="idea" onClick={() => send(`Option ${i + 1}: ${o.name}`)}>{o.name}, {rupees(o.price)}<small>{o.restaurant_name}</small></button>)}</div>}
    </article>
  );
}

function Preview({ p, live, send }: { p: any; live: boolean; send: (t: string) => void }) {
  return (
    <div className="preview">
      <h3>{p.cart.restaurant.name}</h3>
      <ul>{p.cart.items.map((i: any) => <li key={i.dish_id + i.added_by}><VegMark type={i.veg_type} /><span>{i.quantity} × {i.name}</span><b>{rupees(i.line_total)}</b></li>)}</ul>
      <p className="sum"><span>Total, delivered in about {p.cart.eta_minutes} min</span><b>{rupees(p.total)}</b></p>
      <p className="to">To {p.cart.delivery_address}</p>
      {p.warnings.map((w: string) => <p key={w} className="note">{w.replace(/ Tell them\.$/, "").replace("so the user has to confirm twice", "so Genie asks you twice").replace("the user's usual", "your usual")}</p>)}
      {live && <div className="actions"><button className="main" onClick={() => send("Yes")}>Place order</button><button className="quiet" onClick={() => send("No")}>Not now</button></div>}
    </div>
  );
}
