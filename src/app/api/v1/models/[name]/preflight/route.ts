import { NextResponse } from "next/server";
import { requireAuth } from "@/server/auth";
import { getDb } from "@/server/db";
import { getModelPreflight } from "@/server/preflight";
import { createModelRepo } from "@/server/repo/models";
import { mergeConfig } from "@/core/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/v1/models/:name/preflight：启动前显存预警（U17 T3，milestones/11 §2.5）。
 * 只预警不拦截（D2）——判定结果仅供 StartProgressDialog 顶部提示用，
 * 启动本身不受此接口影响。
 *
 * GPU 不可用时 nvidiaDevices() 返回 []，sumGpuTotals 随之返回 null，
 * freeMib/totalMib 为 null，judgePreflight 自然给出 "unknown"——
 * 这里不为该情况写特判分支，让纯函数吃掉。
 *
 * 同一条路径也吃掉「docker.gpu 声明了机器上不存在的卡号」：visibleDevices 返回空、
 * 判定退化为 unknown。这比谎报一个数字好；真正的越界提示由表单的 splitHints 承担，
 * 本接口只预警不拦截（U17 既有定案，milestones/11 §2.5）。
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ name: string }> },
): Promise<Response> {
  const auth = await requireAuth(req, getDb(), { requiredScope: "read" });
  if (auth instanceof Response) return auth;

  const { name } = await ctx.params;
  const modelRepo = createModelRepo(getDb());
  const model = modelRepo.getModel(name);
  if (!model) {
    return NextResponse.json({ error: `模型不存在: ${name}` }, { status: 404 });
  }

  const gpu = mergeConfig(modelRepo.getDefaultConfig(), model.overrides ?? {}).docker.gpu;
  return NextResponse.json(getModelPreflight(name, gpu));
}
