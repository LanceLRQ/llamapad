import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getHardwareProbe } from "@/server/locators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  return Response.json(await getHardwareProbe().getProfile({ refresh }));
}
