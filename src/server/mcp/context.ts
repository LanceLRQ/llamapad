import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import { EXTRA_PARAMS } from "@/core/extra-params";
import type { Scope } from "@/core/scopes";
import type { RequireAuthResult } from "@/server/auth";
import { ContainerConfigWriteError } from "@/server/containerGuard";
import { recordEvent } from "@/server/events";

export type McpPrincipal = Exclude<RequireAuthResult, Response>;
type ToolArgs<Shape extends z.ZodRawShape> = z.output<z.ZodObject<Shape>>;

interface ToolOptions<Shape extends z.ZodRawShape> {
  scope: Scope | readonly Scope[];
  description: string;
  inputSchema: Shape;
  annotations: Required<Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint">>;
  requiredScope?: (args: ToolArgs<Shape>) => Scope;
  audit?: (args: ToolArgs<Shape>) => false | { target?: string; action?: string };
}

export interface McpContext {
  db: Database.Database;
  principal: McpPrincipal;
  actor: string;
  tool<Shape extends z.ZodRawShape>(
    name: string,
    options: ToolOptions<Shape>,
    handler: (args: ToolArgs<Shape>, signal: AbortSignal) => unknown,
  ): void;
}

export const readAnnotations = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};

export class McpToolError extends Error {
  constructor(message: string, readonly data: object = {}) {
    super(message);
  }
}

const sensitiveOptions = EXTRA_PARAMS.filter(({ sensitive }) => sensitive);
const secretFields = new Set(["apikey", "accesskey", "authorization", "password", "token", ...sensitiveOptions.map(({ key }) => key.replaceAll("_", ""))]);
const secretFlags = new Set(sensitiveOptions.flatMap(({ flag, aliases }) => [flag, ...aliases]));
const argsFields = new Set(["args", "nativeReasoningArgs", "args_override", "extra_args", "before", "after"]);

export function maskTokens(text: string): string {
  return text
    .replace(/\b(?:lp|lpp|agt)_[a-zA-Z0-9_-]{43}|\bhf_[a-zA-Z0-9]{20,}\b|\bsk-[a-zA-Z0-9_-]{16,}/g, "[redacted]")
    .replace(/\bBearer\s+[^\s,"']+/gi, "Bearer [redacted]");
}

const shellAuthEnums = new Set(["approved", "auto_full_access", "auto_readonly", "auto_lease"]);

/** MCP responses may be copied into AI conversations. Keep configuration shape without known credentials. */
export function mcpJson(data: unknown): string {
  return JSON.stringify(data, (key, value: unknown) => {
    const normalizedKey = key.replace(/[_-]/g, "").toLowerCase();
    if (value != null && secretFields.has(normalizedKey)) {
      if (normalizedKey === "authorization" && typeof value === "string" && shellAuthEnums.has(value)) {
        return value;
      }
      return "[redacted]";
    }
    if (key === "env" && Array.isArray(value)) {
      return value.map((entry) => typeof entry === "string" ? `${entry.split("=", 1)[0]}=[redacted]` : entry);
    }
    if (argsFields.has(key) && Array.isArray(value)) {
      let redactNext = false;
      return value.map((entry) => {
        if (redactNext) {
          redactNext = false;
          return "[redacted]";
        }
        if (typeof entry !== "string") return entry;
        const flag = entry.split("=", 1)[0];
        if (!secretFlags.has(flag)) return entry;
        if (entry === flag) {
          redactNext = true;
          return flag;
        }
        return `${flag}=[redacted]`;
      });
    }
    return typeof value === "string" ? maskTokens(value) : value;
  });
}

function toolResult(data: unknown, isError = false): CallToolResult {
  const text = mcpJson(data ?? null);
  return {
    content: [{ type: "text", text }],
    ...(data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: JSON.parse(text) } : {}),
    ...(isError ? { isError } : {}),
  };
}

export function createMcpContext(server: McpServer, principal: McpPrincipal, db: Database.Database): McpContext {
  const actor = principal.kind === "session" ? "session" : `token:${principal.tokenId}`;
  return {
    db, principal, actor,
    tool<Shape extends z.ZodRawShape>(
      name: string,
      options: ToolOptions<Shape>,
      handler: (args: ToolArgs<Shape>, signal: AbortSignal) => unknown,
    ) {
      const scopes = typeof options.scope === "string" ? [options.scope] : options.scope;
      if (!scopes.some((scope) => principal.scopes.has(scope))) return;
      const inputSchema: z.ZodObject<Shape> = z.strictObject(options.inputSchema);
      server.registerTool<z.ZodRawShape, typeof inputSchema>(name, {
        description: options.description,
        inputSchema,
        annotations: options.annotations,
      }, async (args, extra) => {
        const requiredScope = options.requiredScope?.(args) ?? scopes.find((scope) => principal.scopes.has(scope));
        if (!requiredScope || !principal.scopes.has(requiredScope)) {
          return toolResult({ error: "forbidden", requiredScope: requiredScope ?? scopes[0] }, true);
        }
        const audit = options.annotations.readOnlyHint ? false : options.audit?.(args) ?? {};
        let outcome: "ok" | "error" = "error";
        try {
          const result = toolResult(await handler(args, extra.signal));
          outcome = "ok";
          return result;
        } catch (error) {
          if (error instanceof ContainerConfigWriteError) return toolResult(await error.response.json(), true);
          if (error instanceof McpToolError) return toolResult({ error: error.message, ...error.data }, true);
          return toolResult({ error: error instanceof Error ? error.message : String(error) }, true);
        } finally {
          if (audit !== false) {
            const target = audit.target;
            const safeTarget = target && /^[\p{L}\p{N}_ .:/-]{1,160}$/u.test(target) && !target.includes("://")
              ? maskTokens(target) : undefined;
            recordEvent(db, "mcp.tool_call", JSON.stringify({
              tool: name, actor, target: safeTarget, action: audit.action, outcome,
            }));
          }
        }
      });
    },
  };
}
