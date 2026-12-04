import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { createLlamapadMcpServer } from "@/server/mcp";
import { registerShellTools } from "@/server/mcp/tools/shell";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handle(req: Request): Promise<Response> {
  const db = getDb();
  const principal = await requireAuth(req, db, { requiredScope: "read" });
  if (principal instanceof Response) return principal;

  const origin = req.headers.get("origin");
  if (origin !== null && origin !== new URL(req.url).origin) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Invalid Origin" } }, { status: 403 });
  }
  if (req.method !== "POST") {
    return Response.json({
      jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method Not Allowed" },
    }, { status: 405, headers: { Allow: "POST" } });
  }

  const server = createLlamapadMcpServer(principal, { db, registerShellTools });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
