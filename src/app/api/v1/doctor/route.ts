import { NextResponse } from "next/server";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getDoctorReport } from "@/server/mcp/doctor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/v1/doctor：环境自检六项，供设置页状态卡使用。 */
export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  return NextResponse.json(await getDoctorReport());
}
