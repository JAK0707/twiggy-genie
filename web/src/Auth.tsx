import { useState, type FormEvent } from "react";
import { api, type Meta, type Profile } from "./api";
import { ProfileForm, toPayload, type ProfileDraft } from "./ProfileForm";
import { Field, Problem } from "./ui";

export function Auth({ meta, onDone }: { meta: Meta; onDone: (p: Profile) => void }) {
  const [mode, setMode] = useState<"signup" | "login">("signup");
  const [who, setWho] = useState({ name: "", email: "", password: "" });
  const [draft, setDraft] = useState<ProfileDraft>({ diet: "veg", allergens: [], city: meta.cities[0]!, address: "", budget: "500", other: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<{ profile: Profile }>(`/auth/${mode}`, { body: mode === "login" ? who : { ...who, profile: toPayload(draft) } });
      onDone(r.profile);
    } catch (x) {
      setError((x as Error).message);
      setBusy(false);
    }
  };
  return (
    <main className="auth">
      <header>
        <p className="wordmark">Genie <span>by Twiggy</span></p>
        <h1>Say what you feel like eating. Genie orders it.</h1>
        <p>It knows your diet, your allergies and your budget, and it never orders without your yes.</p>
      </header>
      <form className="panel" onSubmit={submit}>
        <h2>{mode === "signup" ? "Create your account" : "Log in"}</h2>
        {mode === "signup" && <Field label="Name"><input required value={who.name} onChange={(e) => setWho({ ...who, name: e.target.value })} autoComplete="name" maxLength={80} /></Field>}
        <Field label="Email"><input required type="email" value={who.email} onChange={(e) => setWho({ ...who, email: e.target.value })} autoComplete="email" /></Field>
        <Field label="Password" hint={mode === "signup" ? "At least 8 characters." : undefined}>
          <input required type="password" minLength={mode === "signup" ? 8 : undefined} value={who.password} onChange={(e) => setWho({ ...who, password: e.target.value })} autoComplete={mode === "signup" ? "new-password" : "current-password"} />
        </Field>
        {mode === "signup" && <ProfileForm meta={meta} draft={draft} onChange={setDraft} />}
        <Problem>{error}</Problem>
        <button className="main" disabled={busy}>{mode === "signup" ? "Create account" : "Log in"}</button>
        <button type="button" className="quiet" onClick={() => { setMode(mode === "signup" ? "login" : "signup"); setError(""); }}>{mode === "signup" ? "I have an account" : "I'm new here"}</button>
      </form>
    </main>
  );
}
