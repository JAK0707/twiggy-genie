import { useState, type FormEvent } from "react";
import { api, type Meta, type Profile } from "./api";
import { ProfileForm, toPayload, type ProfileDraft } from "./ProfileForm";
import { Problem } from "./ui";

export function ProfilePage({ meta, profile, onSaved, onLogout }: { meta: Meta; profile: Profile; onSaved: (p: Profile) => void; onLogout: () => void }) {
  const toDraft = (p: Profile): ProfileDraft => ({ diet: p.diet, city: p.city, address: p.address, budget: p.budget ? String(p.budget) : "", allergens: p.allergens.filter((a) => meta.allergens.includes(a)), other: p.allergens.filter((a) => !meta.allergens.includes(a)).join(", ") });
  const [draft, setDraft] = useState(toDraft(profile));
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(""), setMessage("");
    try {
      const r = await api<{ profile: Profile }>("/me", { method: "PATCH", body: toPayload(draft) });
      setDraft(toDraft(r.profile));
      onSaved(r.profile);
      setMessage("Saved. Genie and connected assistants use this from now on.");
    } catch (x) { setError((x as Error).message); }
  };
  return (
    <section className="page">
      <form className="panel" onSubmit={save}>
        <h1>Your profile</h1>
        <ProfileForm meta={meta} draft={draft} onChange={setDraft} />
        <Problem>{error}</Problem>
        {message && <p role="status">{message}</p>}
        <button className="main">Save profile</button>
        <button type="button" className="quiet" onClick={onLogout}>Log out</button>
      </form>
    </section>
  );
}

export function ConnectPage() {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const url = `${location.origin}/mcp`;
  const shown = token || "YOUR_TOKEN";
  const desktop = JSON.stringify({ mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", url, "--header", "Authorization:${AUTH}"], env: { AUTH: `Bearer ${shown}` } } } }, null, 2);
  const cursor = JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${shown}` } } } }, null, 2);
  return (
    <section className="page">
      <div className="panel">
        <h1>Order from another assistant</h1>
        <p>Twiggy is an MCP server. Connect it, and your assistant orders with your profile, cart and safety checks. Anything it adds shows up in your cart here straight away.</p>
        <p><button className="main" onClick={() => api<{ token: string }>("/me/mcp-token", { method: "POST" }).then((r) => setToken(r.token), (e) => setError(e.message))}>Create a token</button></p>
        <Problem>{error}</Problem>
        {token && <p role="status">Copy it now, it's shown only once. Creating another one turns this one off.<Snippet text={token} /></p>}
        <h2>Claude Desktop</h2>
        <p>Add this to claude_desktop_config.json and restart the app. It needs Node.js.</p>
        <Snippet text={desktop} />
        <h2>Cursor</h2>
        <p>Add this to .cursor/mcp.json.</p>
        <Snippet text={cursor} />
        <h2>MCP Inspector</h2>
        <Snippet text={`npx @modelcontextprotocol/inspector --cli ${url} --transport http --header "Authorization: Bearer ${shown}" --method tools/list`} />
      </div>
    </section>
  );
}
function Snippet({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <span className="snippet"><code>{text}</code><button className="quiet" onClick={() => navigator.clipboard.writeText(text).then(() => (setDone(true), setTimeout(() => setDone(false), 1500)))}>{done ? "Copied" : "Copy"}</button></span>;
}
