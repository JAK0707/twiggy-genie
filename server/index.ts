import { config, llmConfigured } from "./config.js";
import { start } from "./start.js";

const app = await start();
console.log(`Twiggy is running on http://localhost:${app.port} (MCP at /mcp)`);
console.log(`Database: ${config.databaseUrl ? "Postgres" : "embedded PGlite"}. Genie: ${llmConfigured() ? config.llm.model : "rules engine (set LLM_* to use a language model)"}.`);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void app.stop().finally(() => process.exit(0)));
