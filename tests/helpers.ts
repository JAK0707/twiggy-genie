import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { start } from "../server/start.js";

/** Uses TEST_DATABASE_URL when set, so the same tests also run against a real Postgres. */
export const startTestApp = (useLlm = () => false, extra: { llmFallback?: boolean } = {}) =>
  start({ port: 0, dbUrl: process.env.TEST_DATABASE_URL ?? "", pgliteDir: "memory://", useLlm, ...extra });
export type App = Awaited<ReturnType<typeof startTestApp>>;

export async function evalToken(app: App, profile: object = { diet: "nonveg", allergens: [], city: "Bengaluru" }): Promise<string> {
  const r = await fetch(`${app.url}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  if (r.status !== 200) throw new Error(await r.text());
  return ((await r.json()) as any).token;
}

export async function mcp(app: App, token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as any);
  return {
    client,
    async ok(name: string, args: object = {}): Promise<any> {
      const r: any = await client.callTool({ name, arguments: args as any });
      if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
      return r.structuredContent;
    },
    async err(name: string, args: object = {}): Promise<any> {
      const r: any = await client.callTool({ name, arguments: args as any });
      if (!r.isError) throw new Error(`${name} should have failed, returned ${JSON.stringify(r.structuredContent).slice(0, 200)}`);
      try { return JSON.parse(r.content[0].text).error; } catch { return { code: "SCHEMA", message: r.content[0].text }; }
    },
  };
}
export const user = async (app: App, profile?: object) => mcp(app, await evalToken(app, profile));

export async function chat(app: App, token: string, text: string, conversation_id?: string) {
  const r = await fetch(`${app.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ text, conversation_id, hour: 13 }) });
  const events: any[] = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  return { events, reply: events.filter((e) => e.type === "text").map((e) => e.delta).join(""), id: events.find((e) => e.type === "done")?.conversation_id as string };
}
