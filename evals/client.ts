import type { GenieEvent, Usage } from "../server/genie/state.js";

export interface TurnTrace { user: string; reply: string; events: GenieEvent[]; usage: Usage; cart: any; orders: any[] }

/** Talks to Twiggy the way a browser does: over HTTP, with nothing but a token. */
export class EvalUser {
  private conversation?: string;
  private constructor(private base: string, private token: string) {}

  static async create(base: string, profile: object): Promise<EvalUser> {
    const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
    if (!r.ok) throw new Error(`eval token: ${r.status} ${await r.text()}`);
    return new EvalUser(base, ((await r.json()) as { token: string }).token);
  }

  async get(path: string): Promise<any> {
    return (await fetch(`${this.base}/api${path}`, { headers: { authorization: `Bearer ${this.token}` } })).json();
  }

  async say(user: string): Promise<TurnTrace> {
    const r = await fetch(`${this.base}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ text: user, conversation_id: this.conversation, hour: 13 }),
    });
    const events = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    const done = events.find((e) => e.type === "done");
    if (!done) throw new Error(`chat failed: ${JSON.stringify(events.at(-1) ?? r.status)}`);
    this.conversation = done.conversation_id;
    const [cart, { orders }] = await Promise.all([this.get("/cart"), this.get("/orders")]);
    return { user, reply: events.filter((e) => e.type === "text").map((e) => e.delta).join(""), events, usage: done.usage, cart, orders };
  }
}
