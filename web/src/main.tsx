import "@fontsource/baloo-2/500.css";
import "@fontsource/baloo-2/700.css";
import "@fontsource/mukta/400.css";
import "@fontsource/mukta/600.css";
import "./style.css";
import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Cart, type Meta, type Order, type Profile, type Usual } from "./api";
import { Auth } from "./Auth";
import { Bill } from "./Bill";
import { Chat } from "./Chat";
import { Group } from "./Group";
import { ConnectPage, ProfilePage } from "./Settings";
import { Problem } from "./ui";

function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [profile, setProfile] = useState<Profile | null | undefined>(undefined);
  const [usuals, setUsuals] = useState<Usual[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    api<Meta>("/meta").then(setMeta, (e) => setError(e.message));
    api("/me").then((r) => (setUsuals(r.usuals), setProfile(r.profile)), () => setProfile(null));
  }, []);
  if (!meta || profile === undefined) return <Problem>{error}</Problem>;
  if (!profile) return <Auth meta={meta} onDone={setProfile} />;
  return <Home meta={meta} profile={profile} usuals={usuals} onProfile={setProfile} />;
}

type Page = "chat" | "bill" | "profile" | "connect";
function Home({ meta, profile, usuals, onProfile }: { meta: Meta; profile: Profile; usuals: Usual[]; onProfile: (p: Profile | null) => void }) {
  const [page, setPage] = useState<Page>("chat");
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [event, setEvent] = useState<Order | null>(null);
  const upsert = useCallback((o: Order) => setOrders((all) => (all.some((x) => x.order_id === o.order_id) ? all.map((x) => (x.order_id === o.order_id ? o : x)) : [o, ...all])), []);

  useEffect(() => {
    const refresh = () => {
      void api<Cart>("/cart").then(setCart, () => {});
      void api<{ orders: Order[] }>("/orders").then((r) => setOrders(r.orders), () => {});
    };
    const es = new EventSource("/api/events");
    es.onopen = refresh; // also after a reconnect, to catch up on what was missed
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === "cart") void api<Cart>("/cart").then(setCart, () => {});
      if (e.type === "order") upsert(e.order), setEvent(e.order);
    };
    return () => es.close();
  }, [upsert]);

  const logout = () => void api("/auth/logout", { method: "POST" }).finally(() => onProfile(null));
  const tab = (p: Page, label: string, cls = "") => <button className={`tab ${cls}`} aria-current={page === p ? "page" : undefined} onClick={() => setPage(p)}>{label}</button>;
  return (
    <div className={`home on-${page}`}>
      <nav aria-label="Main">
        <p className="wordmark">Genie <span>by Twiggy</span></p>
        {tab("chat", "Chat")}
        {tab("bill", cart?.item_count ? `Cart (${cart.item_count})` : "Cart", "narrow-only")}
        {tab("profile", "Profile")}
        {tab("connect", "Connect")}
      </nav>
      <Chat profile={profile} usuals={usuals} orderEvent={event} hidden={page !== "chat"} />
      {page === "profile" && <ProfilePage meta={meta} profile={profile} onSaved={onProfile} onLogout={logout} />}
      {page === "connect" && <ConnectPage />}
      <Bill cart={cart} orders={orders} onCart={setCart} onOrder={upsert} />
    </div>
  );
}

const guest = /^\/g\/([\w-]+)$/.exec(location.pathname);
createRoot(document.getElementById("root")!).render(<StrictMode>{guest ? <Group code={guest[1]!} /> : <App />}</StrictMode>);
