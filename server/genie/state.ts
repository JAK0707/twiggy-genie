import type { Slots } from "./nlu.js";

export interface Option { dish_id: string; name: string; restaurant_id: string; restaurant_name: string; price: number }
export interface Pending { confirmation_id: string; total: number; stage: 1 | 2; turn: number }
/** A question Genie asked and is waiting on. */
export type Asked =
  | { kind: "details"; slots: Slots }
  | { kind: "restaurant"; slots: Slots; name: string }
  | { kind: "replace_cart"; args: Record<string, unknown>; slots: Slots };

export interface ConversationState {
  turn: number;
  history: { role: "user" | "assistant"; content: string }[];
  pending: Pending | null;
  options: Option[];
  asked: Asked | null;
}
export const newState = (): ConversationState => ({ turn: 0, history: [], pending: null, options: [], asked: null });

export type ToolResult = { ok: true; data: any } | { ok: false; error: { code: string; message: string; [k: string]: unknown } };

export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; ok: boolean; summary: string; ms: number }
  | { type: "options"; options: Option[] }
  | { type: "preview"; preview: any }
  | { type: "order"; order: any }
  | { type: "engine"; engine: "llm" | "rules"; note?: string }
  | { type: "done"; usage: Usage; conversation_id: string };

export interface Usage { engine: "llm" | "rules"; llm_calls: number; input_tokens: number; output_tokens: number; tool_calls: number; ms: number; cost_usd: number; /** The model failed this turn: it timed out, ran out of quota or broke off. */ provider_error: boolean }

/** What an engine gets to work with. Both engines act only through `call`, which goes to the MCP server through the gate. */
export interface Turn {
  text: string;
  state: ConversationState;
  profile: { name: string; diet: string; allergens: string[]; city: string; address: string; budget: number | null };
  usuals: { dish_id: string; name: string; restaurant_id: string; restaurant_name: string; times: number; usual_quantity: number }[];
  hour: number;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  say(delta: string): void;
  offer(options: Option[]): void;
}
