import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Database from "better-sqlite3";
import packageJson from "../../../package.json";
import { createMcpContext, type McpContext, type McpPrincipal } from "./context";
import { registerResources } from "./resources";
import { registerAdminTools } from "./tools/admin";
import { registerFileTools } from "./tools/files";
import { registerObserveTools } from "./tools/observe";
import { registerOpsTools } from "./tools/ops";
import { registerTuningTools } from "./tools/tuning";

export interface McpDependencies {
  db: Database.Database;
  registerShellTools?: (ctx: McpContext) => void;
}

export function createLlamapadMcpServer(principal: McpPrincipal, deps: McpDependencies): McpServer {
  const server = new McpServer({ name: "llamapad", version: packageJson.version });
  const ctx = createMcpContext(server, principal, deps.db);
  registerObserveTools(ctx);
  registerTuningTools(ctx);
  registerOpsTools(ctx);
  registerFileTools(ctx);
  registerAdminTools(ctx);
  registerResources(server, ctx);
  if (principal.scopes.has("shell") && deps.registerShellTools) {
    deps.registerShellTools({
      ...ctx,
      tool: (name, options, handler) => ctx.tool(name, {
        ...options, scope: "shell", requiredScope: undefined,
      }, handler),
    });
  }
  return server;
}
