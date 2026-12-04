import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { inspectModel } from "@/server/mcp/model-inspect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const db = getDb();
  const auth = await requireAuth(req, db, { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  const { name } = await ctx.params;
  const model = await inspectModel(db, name);
  return model ? Response.json(model) : Response.json({ error: `模型不存在: ${name}` }, { status: 404 });
}
