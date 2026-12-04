import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { RuntimeEventsWatcher } from "@/components/shell/runtime-events-watcher";
import { ShellApprovalDrawer } from "@/components/shell/shell-approval-drawer";
import { Sidebar } from "@/components/shell/sidebar";
import { StatusBar } from "@/components/shell/status-bar";
import {
  SESSION_COOKIE,
  getOrCreateSessionSecret,
  verifySession,
} from "@/server/auth";
import { getDb } from "@/server/db";
import { ensureEventRetentionTimer, getMetricsCollector, getWebhookDispatcher } from "@/server/locators";

// 读 cookie + better-sqlite3（原生模块）→ 全动态渲染，禁止 build 期预渲染触碰真实库文件
export const dynamic = "force-dynamic";

/** 面板路由组 layout：未持合法 session 一律重定向 /login（与 API 层共用同一校验） */
export default async function PanelLayout({ children }: { children: ReactNode }) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) redirect("/login");

  const secret = getOrCreateSessionSecret(getDb());
  if (!verifySession(token, secret)) redirect("/login");

  // 指标采集自面板可用即开始（设计 §9.1）：挂在 layout 首渲染而非 metrics API
  // 惰性触发，避免"没人打开图表页就不采数据"的空洞；globalThis 单例幂等
  getMetricsCollector();
  // Webhook 出站派发器同款惰性触发（UX P1 U24）：不依赖用户打开设置页，
  // 面板一可用轮询即在跑，事件才不会等到有人点进设置页才开始出站
  getWebhookDispatcher();
  // events 保留期巡检同款惰性触发：清理任务没有对应页面可挂，只能搭面板
  // 首渲染这班车，否则定时器永远不会被点着，90 天保留形同虚设
  ensureEventRetentionTimer();

  return (
    // 应用外壳（M16 T1）：四周 14px 留白 + 外底色（--shell），内嵌一个两列
    // grid 画框——第 1 行 [侧栏, 内容]，第 2 行状态栏跨两列。frame 只管这两列，
    // 二级栏（若某页有）在 main 内部自己排，layout 不需要知道当前页有没有它。
    //
    // grid-rows 用 minmax(0,1fr) 而非 1fr：grid 行默认 min-height:auto，内容
    // 一高就会撑破画框把状态栏顶出视口；同理 frame 的每个直接子元素都要
    // min-h-0，否则子元素自身的隐式最小高度会先一步撑破所在行。
    //
    // 第 1 列用 auto 而非固定 200px：侧栏要在展开/折叠两个宽度间切换，
    // 宽度控制权交给 <aside> 自己（它按 collapsed 变体决定 200px 还是 60px）。
    <div className="flex h-dvh w-full flex-col bg-shell p-0 sm:p-2 lg:p-3.5">
      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden border bg-background text-foreground sm:rounded-xl lg:grid-cols-[auto_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)_auto]">
        <Sidebar />
        {/* 内容区全宽铺满（规范：无 max-width），密度对照 demo 的 28/34/48px 内边距。
            padding 拆进各页是 T4–T11 的事，这里先保留现状，避免全站页面在
            T1→T11 迁移期间一直贴死框边。

            relative 不是给谁定位用的，是让本元素成为内容区的包含块：overflow
            只裁剪「包含块在自己内部」的后代，而 Tailwind 的 sr-only 是
            position:absolute，若一路往上找不到 positioned 祖先，包含块就逃到
            文档级——本元素的 overflow-y-auto 裁不到它，它的静态位置有多低就把
            整个文档顶多高。概览页放大按钮的 7 个 sr-only 就是这样在 lg 断点
            以下（左右栏 lg:overflow-y-auto 失效、栅格塌成单列）把文档顶出
            49px，画出一条底下什么都没有的全局滚动条。 */}
        <main className="panel-main relative min-h-0 min-w-0 w-full overflow-y-auto px-[34px] pt-7 pb-12">
          {children}
        </main>
        <StatusBar />
      </div>
      {/* 运行时坏消息（容器异常退出/启动失败）toast 化（UX P0 Task 9） */}
      <RuntimeEventsWatcher />
      <ShellApprovalDrawer />
    </div>
  );
}
