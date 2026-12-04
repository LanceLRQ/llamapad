import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  const { name } = await ctx.params;
  const db = getDb();
  if (!createModelRepo(db).getModel(name)) return Response.json({ error: `模型不存在: ${name}` }, { status: 404 });

  const tuning = createTuningRepo(db);
  return Response.json({ experiments: tuning.listExperiments(name, -1), revisions: tuning.listRevisions(name, -1) });
}
