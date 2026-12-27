import path from "node:path";

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return process.env[name] && Number.isFinite(v) ? v : fallback;
};

export const config = {
  port: num("PORT", 8787),
  /** Postgres in production; when unset, an embedded Postgres (PGlite) is used so the repo runs with no setup. */
  databaseUrl: process.env.DATABASE_URL ?? "",
  pgliteDir: process.env.PGLITE_DIR ?? path.resolve(".data/pg"),
  dataDir: path.resolve(process.env.DATA_DIR ?? "data"),
  webDir: path.resolve("web/dist"),
  /** Where Genie finds the MCP server. Defaults to this same process over HTTP. */
  mcpUrl: process.env.MCP_URL ?? "",
  evalTokensEnabled: process.env.EVAL_TOKENS_ENABLED !== "false",

  travelKmPerHour: num("TRAVEL_KMPH", 25),
  highValueLimit: 2000,
  confirmationTtlMs: num("CONFIRMATION_TTL_SECONDS", 600) * 1000,
  maxQuantity: 50,
  /** 1 = demo speed (an order is delivered in roughly two minutes). Higher is faster. */
  simSpeed: num("SIM_SPEED", 1),

  llm: {
    baseUrl: (process.env.LLM_BASE_URL ?? "").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "",
    priceIn: num("LLM_PRICE_IN_PER_M", 0),
    priceOut: num("LLM_PRICE_OUT_PER_M", 0),
    /** One request to the provider, streamed reply included. */
    callTimeoutMs: num("LLM_CALL_TIMEOUT_SECONDS", 15) * 1000,
    /** All model calls of one chat turn together, retries and their waits included. Then Genie falls back. */
    turnBudgetMs: num("LLM_TURN_BUDGET_SECONDS", 40) * 1000,
  },
};

export const llmConfigured = () => Boolean(config.llm.baseUrl && config.llm.apiKey && config.llm.model);
