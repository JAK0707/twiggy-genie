import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { config } from "./config.js";
import { openDb } from "./db.js";
import { createApp } from "./http/app.js";
import { createServices } from "./services/index.js";

/** Starts API, MCP server and web app in one process. Tests and evals call it with port 0. */
export async function start(opts: { port?: number; dbUrl?: string; pgliteDir?: string; useLlm?: () => boolean; llmFallback?: boolean } = {}) {
  const db = await openDb({ url: opts.dbUrl, dir: opts.pgliteDir });
  const services = createServices(db);
  let port = opts.port ?? config.port;
  const app = createApp(services, { mcpUrl: () => config.mcpUrl || `http://127.0.0.1:${port}/mcp`, useLlm: opts.useLlm, llmFallback: opts.llmFallback });
  const server = await new Promise<Server>((resolve, reject) => {
    // Express 5 also calls this back when the port is taken, with the error.
    const srv = app.listen(port, (err?: Error) => (err ? reject(err) : resolve(srv)));
  });
  port = (server.address() as AddressInfo).port;
  const stopSimulator = services.orders.startSimulator();
  return {
    services, port, url: `http://127.0.0.1:${port}`,
    async stop() {
      stopSimulator();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await db.close();
    },
  };
}
