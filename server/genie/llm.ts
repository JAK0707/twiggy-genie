import { config } from "../config.js";

/** A small streaming client for any OpenAI-compatible endpoint (Gemini, Groq, OpenRouter, OpenAI). */
export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string }; [extra: string]: unknown }
export type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export interface LlmReply { text: string; toolCalls: ToolCall[]; inputTokens: number; outputTokens: number }

/** A pause that ends early, with the signal's reason, when the turn runs out of time. */
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

/** The longest pause a 429 may ask for before Genie stops waiting and answers another way. */
export const MAX_RATE_LIMIT_WAIT_MS = 3000;

/**
 * How long a 429 asks to wait, in ms, or null if it doesn't say. Reads the Retry-After header (seconds or a date),
 * then the body: Groq writes "Please try again in 7.5s" or "in 450ms", Gemini a retryDelay of "57s".
 */
export function retryAfterMs(header: string | null, body: string): number | null {
  if (header?.trim()) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  const groq = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s|(\d+(?:\.\d+)?)ms)?/i.exec(body);
  if (groq && groq.slice(1).some(Boolean)) {
    const [h, m, s, ms] = groq.slice(1).map((x) => Number(x ?? 0));
    return ((h! * 60 + m!) * 60 + s!) * 1000 + ms!;
  }
  const gemini = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return gemini ? Number(gemini[1]) * 1000 : null;
}

/** A signal that fires after `ms`, with a reason that says which limit it was. */
export function deadline(ms: number, what: string): { signal: AbortSignal; clear: () => void } {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error(`${what}: no answer within ${Math.round(ms / 1000)} s`)), ms);
  return { signal: ctl.signal, clear: () => clearTimeout(timer) };
}

/**
 * Lets the model send null for an optional argument. Providers such as Groq check each tool call against these
 * definitions and reject the whole reply otherwise; /mcp then treats the null as left out. Required fields stay as they are.
 */
export function nullableOptionals(schema: any): any {
  if (schema?.type !== "object" || !schema.properties) return schema;
  const required = new Set<string>(schema.required ?? []);
  const properties = Object.fromEntries(Object.entries(schema.properties).map(([name, prop]: [string, any]) => {
    if (required.has(name)) return [name, prop];
    const { description, ...rest } = prop;
    return [name, { anyOf: [rest, { type: "null" }], ...(description && { description }) }];
  }));
  return { ...schema, properties };
}

/** Some providers reject JSON Schema keywords they don't know. */
export function simplifySchema(node: any): any {
  if (Array.isArray(node)) return node.map(simplifySchema);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([k]) => !["$schema", "additionalProperties", "exclusiveMinimum", "exclusiveMaximum"].includes(k)).map(([k, v]) => [k, simplifySchema(v)]));
}

/**
 * One model call. Each request to the provider gets `config.llm.callTimeoutMs`, streamed reply included.
 * `turn` is the deadline of the whole chat turn: it also ends retries and the waits between them.
 */
export async function chat(messages: Message[], tools: unknown[], onText: (delta: string) => void, turn?: AbortSignal): Promise<LlmReply> {
  const { baseUrl, apiKey, model, callTimeoutMs } = config.llm;
  let res: Response | undefined;
  let call!: ReturnType<typeof deadline>;
  for (let attempt = 0; ; attempt++) {
    turn?.throwIfAborted();
    call = deadline(callTimeoutMs, "LLM call");
    const signal = turn ? AbortSignal.any([turn, call.signal]) : call.signal;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages, tools, tool_choice: "auto", stream: true, stream_options: { include_usage: true } }),
        signal,
      });
    } catch (e) {
      call.clear();
      throw signal.aborted ? signal.reason : e;
    }
    if (res.ok) break;
    call.clear();
    const body = (await res.text()).slice(0, 300);
    // A rate limit that wants a long pause (Groq's tokens per minute, a daily quota) won't clear within the turn:
    // give up now, so Genie can answer another way, instead of making the user wait for nothing.
    const asked = res.status === 429 ? retryAfterMs(res.headers.get("retry-after"), body) : null;
    if (asked !== null && asked > MAX_RATE_LIMIT_WAIT_MS) throw new Error(`LLM provider is rate limited for ${Math.ceil(asked / 1000)} s: ${body}`);
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await wait(Math.min(asked ?? (Number(res.headers.get("retry-after")) * 1000 || 1000 * 2 ** attempt), 8000), turn);
      continue;
    }
    throw new Error(`LLM provider answered ${res.status}: ${body}`);
  }
  try {
    return await readStream(res, onText);
  } catch (e) {
    // A stall in the middle of a streamed reply ends the same way as a slow first byte.
    const reasons = [turn, call.signal].filter((s) => s?.aborted).map((s) => s!.reason);
    throw reasons[0] ?? e;
  } finally {
    call.clear();
  }
}

async function readStream(res: Response, onText: (delta: string) => void): Promise<LlmReply> {
  const reply: LlmReply = { text: "", toolCalls: [], inputTokens: 0, outputTokens: 0 };
  const decoder = new TextDecoder();
  let buffer = "";
  const onLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    const chunk = JSON.parse(payload);
    if (chunk.error) throw new Error(`LLM provider: ${chunk.error.message ?? "stream error"}`);
    if (chunk.usage) (reply.inputTokens = chunk.usage.prompt_tokens ?? 0), (reply.outputTokens = chunk.usage.completion_tokens ?? 0);
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) (reply.text += delta.content), onText(delta.content);
    for (const part of delta?.tool_calls ?? []) {
      const i = part.index ?? reply.toolCalls.length;
      const { index: _i, function: fn, ...rest } = part;
      const call = (reply.toolCalls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
      // Keep unknown fields: Gemini 3 needs its thought signature sent back with the tool call.
      for (const [k, v] of Object.entries(rest)) if (v != null) (call as any)[k] = v;
      if (fn?.name) call.function.name ||= fn.name;
      if (fn?.arguments) call.function.arguments += fn.arguments;
    }
  };
  for await (const bytes of res.body as any) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    lines.forEach((l) => onLine(l.trim()));
  }
  onLine(buffer.trim());
  reply.toolCalls = reply.toolCalls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  return reply;
}
