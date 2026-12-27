import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config, llmConfigured } from "../config.js";
import { AppError } from "../domain/errors.js";
import type { Services } from "../services/index.js";
import { isYes } from "./nlu.js";
import { chat, deadline, nullableOptionals, simplifySchema, type Message } from "./llm.js";
import { systemPrompt } from "./prompt.js";
import { confirmOrder, describePreview, runRules } from "./rules.js";
import { newState, type ConversationState, type GenieEvent, type ToolResult, type Turn, type Usage } from "./state.js";

const MAX_STEPS = 8;
/** What this turn did. `preview` is the latest successful preview, until a later cart change. */
type Did = { cartChanged: boolean; previewed: boolean; ordered: boolean; preview: any };
const blocked = (code: string, message: string): ToolResult => ({ ok: false, error: { code, message } });

export class Genie {
  private tokens = new Map<string, { token: string; expires: number }>();
  private busy = new Set<string>();

  /** `fallback: false` is for measuring the model alone: a turn it can't answer then ends with an error instead of the rules engine. */
  constructor(private s: Services, private mcpUrl: () => string, private useLlm: () => boolean = llmConfigured, private fallback = true) {}

  /** Genie is an ordinary MCP client of /mcp with a token of its own. It has no private route to the database. */
  private async connect(userId: string): Promise<Client> {
    let t = this.tokens.get(userId);
    if (!t || t.expires < Date.now()) {
      t = { token: await this.s.auth.issueToken(userId, "genie"), expires: Date.now() + 12 * 3_600_000 };
      this.tokens.set(userId, t);
    }
    const client = new Client({ name: "genie", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.mcpUrl()), { requestInit: { headers: { authorization: `Bearer ${t.token}` } } }) as any);
    return client;
  }

  async loadConversation(userId: string, id: string | undefined): Promise<{ id: string; state: ConversationState }> {
    if (id) {
      const [row] = await this.s.db.query<{ state: ConversationState }>("SELECT state FROM conversations WHERE id=$1 AND user_id=$2", [id, userId]);
      if (row) return { id, state: { ...newState(), ...row.state } };
    }
    return { id: randomUUID(), state: newState() };
  }

  async run(userId: string, input: { text: string; conversation_id?: string; hour?: number }, emit: (e: GenieEvent) => void): Promise<string> {
    if (this.busy.has(userId)) throw new AppError("BUSY", "Genie is still answering your last message.", 409);
    this.busy.add(userId);
    let client: Client | undefined;
    try {
      const started = Date.now();
      const { id, state } = await this.loadConversation(userId, input.conversation_id);
      const [profile, usuals] = await Promise.all([this.s.auth.profile(userId), this.s.orders.usuals(userId)]);
      client = await this.connect(userId);
      state.turn++;

      const usage: Usage = { engine: this.useLlm() ? "llm" : "rules", llm_calls: 0, input_tokens: 0, output_tokens: 0, tool_calls: 0, ms: 0, cost_usd: 0, provider_error: false };
      let reply = "";
      const did: Did = { cartChanged: false, previewed: false, ordered: false, preview: null };
      const optionsBefore = state.options;
      let offered = false;
      const turn: Turn = {
        text: input.text, state, usuals, profile,
        hour: input.hour ?? Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date())),
        say: (delta) => {
          reply += delta;
          emit({ type: "text", delta });
        },
        offer: (options) => {
          offered = true;
          state.options = options;
          if (options.length) emit({ type: "options", options });
        },
        call: (name, args = {}) => this.gatedCall(client!, input.text, state, name, args, did, usage, emit),
      };

      emit({ type: "engine", engine: usage.engine });
      if (usage.engine === "llm") {
        try {
          if (state.pending && isYes(input.text)) await confirmOrder(turn);
          else await this.runLlm(client, turn, usage);
        } catch (e) {
          console.error("llm engine failed:", (e as Error).message);
          usage.provider_error = true;
          // Continue with patterns, but only if nothing was changed or said yet; otherwise a dish could be added twice.
          if (did.cartChanged) {
            // No apology and no retry: the cart is right, only the model is gone. The turn ends with the preview below.
          } else if (did.ordered || reply) turn.say(" I lost my connection partway. Please check your cart before you go on.");
          else if (!this.fallback) turn.say("The language model didn't answer, so I haven't done anything. Please try again.");
          else {
            usage.engine = "rules";
            emit({ type: "engine", engine: "rules", note: "The language model is unavailable, so Genie is answering in basic mode." });
            await runRules(turn);
          }
        }
      } else await runRules(turn);

      // In code, not in the prompt: a turn that changed the cart always ends with a preview and a question.
      // With the model, the text of the preview is written here too: the loop stops at a successful preview_order,
      // which saves a model call per order, and a provider that fails after a cart change gets the same ending.
      const showPreview = (p: any) => {
        const text = describePreview(p);
        if (!reply.includes(text)) turn.say(`${reply && !/\s$/.test(reply) ? " " : ""}${text}`);
      };
      if (!did.ordered) {
        if (did.preview && usage.engine === "llm") showPreview(did.preview); // reuse; never add again
        else if (did.cartChanged && !did.previewed) {
          const p = await turn.call("preview_order");
          if (p.ok) showPreview(p.data);
          else if (usage.provider_error) turn.say(`${reply ? " " : ""}I've updated your cart, but I can't show the order yet: ${p.error.message}`);
        } else if (did.cartChanged && usage.provider_error && usage.engine === "llm") turn.say(`${reply ? " " : ""}Your cart is empty now.`);
      }
      if (!did.ordered && /\b(order (has been|is|was)( now)? (placed|confirmed)|placed your order|order placed)\b/i.test(reply)) turn.say(" To be clear, nothing has been ordered in this step.");
      if (!reply) turn.say("I didn't get that. What would you like to eat?");
      // A yes answers the last question Genie asked. If this turn ended on another question ("Would you like
      // one of these?"), an older preview must not be what that yes places. The cart stays; it is shown again.
      if (state.pending && state.pending.turn !== state.turn) state.pending = null;
      // The same goes for "the second one": it refers to what this turn offered, not to an older list.
      if (!offered && state.options === optionsBefore) state.options = [];

      state.history = [...state.history, { role: "user" as const, content: input.text }, { role: "assistant" as const, content: reply }].slice(-20);
      await this.s.db.query(
        "INSERT INTO conversations (id,user_id,state) VALUES ($1,$2,$3::jsonb) ON CONFLICT (id) DO UPDATE SET state=excluded.state, updated_at=now()", [id, userId, JSON.stringify(state)]);
      usage.ms = Date.now() - started;
      usage.cost_usd = (usage.input_tokens * config.llm.priceIn + usage.output_tokens * config.llm.priceOut) / 1e6;
      emit({ type: "done", usage, conversation_id: id });
      return id;
    } finally {
      this.busy.delete(userId);
      await client?.close().catch(() => {});
    }
  }

  /**
   * Every tool call of either engine passes here. place_order runs only when a preview from an earlier
   * turn is waiting and the user's own message is a plain yes. The model can't satisfy that by itself:
   * it neither writes the user's message nor chooses the confirmation id.
   */
  private async gatedCall(client: Client, userText: string, state: ConversationState, name: string, args: Record<string, unknown>,
    did: Did, usage: Usage, emit: (e: GenieEvent) => void): Promise<ToolResult> {
    const id = randomUUID();
    const started = Date.now();
    usage.tool_calls++;
    emit({ type: "tool_start", id, name, args });

    let result: ToolResult;
    const p = state.pending;
    if (name === "place_order" && !p) result = blocked("NEEDS_PREVIEW", "Nothing is waiting for confirmation. Call preview_order, show it to the user and end your turn.");
    else if (name === "place_order" && p!.turn === state.turn) result = blocked("WAIT_FOR_USER", "The user hasn't seen this preview yet. End your turn and wait for their yes.");
    else if (name === "place_order" && !isYes(userText)) result = blocked("NOT_CONFIRMED", "The user's message is not a plain yes. Ask them to reply yes to order.");
    else result = await this.callTool(client, name, name === "place_order" ? { confirmation_id: p!.confirmation_id } : args);

    if (name === "place_order") {
      if (result.ok) {
        state.pending = null;
        did.ordered = true;
        emit({ type: "order", order: result.data });
      } else if (result.error.code === "SECOND_CONFIRMATION_REQUIRED") {
        state.pending = { confirmation_id: String(result.error.confirmation_id), total: Number(result.error.total), stage: 2, turn: state.turn };
      } else if (/^CONFIRMATION_/.test(result.error.code)) state.pending = null;
    } else if (name === "preview_order" && result.ok) {
      state.pending = { confirmation_id: result.data.confirmation_id, total: result.data.total, stage: 1, turn: state.turn };
      did.previewed = true;
      did.preview = result.data;
      emit({ type: "preview", preview: result.data });
    } else if (name === "add_to_cart" && result.ok) {
      state.pending = null;
      did.cartChanged = true;
      did.previewed = result.data.items.length === 0;
      did.preview = null;
    }
    emit({ type: "tool_end", id, ok: result.ok, summary: summarize(name, result), ms: Date.now() - started });
    return result;
  }

  private async callTool(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      const r: any = await client.callTool({ name, arguments: args });
      if (!r.isError) return { ok: true, data: r.structuredContent };
      const text = r.content?.[0]?.text ?? "";
      try {
        return { ok: false, error: JSON.parse(text).error };
      } catch {
        return blocked("INVALID_ARGUMENTS", text.slice(0, 500));
      }
    } catch (e) {
      return blocked("TOOL_FAILED", (e as Error).message);
    }
  }

  private async runLlm(client: Client, t: Turn, usage: Usage): Promise<void> {
    const [{ tools }, cart] = await Promise.all([client.listTools(), this.callTool(client, "view_cart", {})]);
    const defs = tools.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: nullableOptionals(simplifySchema(x.inputSchema)) } }));
    const messages: Message[] = [{ role: "system", content: systemPrompt(t, cart.ok ? cart.data : null) }, ...t.state.history.slice(-12), { role: "user", content: t.text }];

    // One budget for every model call of this turn, so a slow provider costs the user seconds, not minutes.
    const budget = deadline(config.llm.turnBudgetMs, "LLM turn budget");
    try {
      await this.llmLoop(t, usage, messages, defs, budget.signal);
    } finally {
      budget.clear();
    }
  }

  private async llmLoop(t: Turn, usage: Usage, messages: Message[], defs: unknown[], turnSignal: AbortSignal): Promise<void> {
    for (let step = 0; step < MAX_STEPS; step++) {
      const r = await chat(messages, defs, t.say, turnSignal);
      usage.llm_calls++;
      usage.input_tokens += r.inputTokens;
      usage.output_tokens += r.outputTokens;
      if (!r.toolCalls.length) return;
      if (r.text && !/\s$/.test(r.text)) t.say(" ");
      messages.push({ role: "assistant", content: r.text || null, tool_calls: r.toolCalls });
      // One at a time: parallel cart writes would make the trace and the preview hard to follow.
      let previewed = false;
      for (const c of r.toolCalls) {
        let args: Record<string, unknown> = {};
        let out: ToolResult;
        try {
          args = JSON.parse(c.function.arguments || "{}");
          out = await t.call(c.function.name, args);
        } catch {
          out = blocked("INVALID_ARGUMENTS", "The arguments were not valid JSON.");
        }
        if (out.ok && c.function.name === "search_restaurants") t.state.options = offeredBySearch(out.data);
        if (out.ok && c.function.name === "preview_order") previewed = true;
        messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(out.ok ? compact(c.function.name, out.data) : { error: out.error }) });
      }
      // A successful preview ends the turn: run() describes it and asks for a yes. No model call is needed for that.
      if (previewed) return;
    }
    t.say("That took more steps than I expected. Could you put it another way?");
  }
}

const offeredBySearch = (d: any) =>
  (d.restaurants.length ? d.restaurants.flatMap((r: any) => r.dishes.map((x: any) => ({ ...x, restaurant_name: r.name }))) : d.alternatives)
    .slice(0, 12).map((x: any) => ({ dish_id: x.dish_id, name: x.name, restaurant_id: x.restaurant_id, restaurant_name: x.restaurant_name, price: x.price }));

/** Drop fields the model doesn't need, to save tokens. */
function compact(name: string, d: any): unknown {
  const dish = (x: any) => ({ dish_id: x.dish_id, name: x.name, price: x.price, spice: x.spice_level, eta: x.eta_minutes, rating: x.rating, allergens: x.allergens, ...(x.restaurant_name && { restaurant: x.restaurant_name }) });
  if (name === "search_restaurants")
    return { ...d, restaurants: d.restaurants.map((r: any) => ({ id: r.restaurant_id, name: r.name, cuisine: r.cuisine, rating: r.rating, dishes: r.dishes.map(dish) })), alternatives: d.alternatives.map(dish) };
  if (name === "get_menu") return { ...d, dishes: d.dishes.filter((x: any) => x.allowed).map(dish) };
  return d;
}

function summarize(name: string, r: ToolResult): string {
  if (!r.ok) return r.error.message.slice(0, 160);
  const d = r.data;
  switch (name) {
    case "search_restaurants":
      return d.total_dishes ? `${d.total_dishes} dishes at ${d.total_restaurants} restaurants` : `No match, ${d.alternatives.length} alternatives`;
    case "get_menu":
      return `${d.dishes.length} dishes at ${d.restaurant.name}`;
    case "add_to_cart":
    case "view_cart":
      return d.items.length ? `${d.item_count} in cart, ₹${d.total}` : "Cart is empty";
    case "preview_order":
      return `₹${d.total}, about ${d.cart.eta_minutes} min, waiting for a yes`;
    default:
      return `Order is ${String(d.status).toLowerCase().replace(/_/g, " ")}`;
  }
}
