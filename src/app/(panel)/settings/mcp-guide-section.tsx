"use client";

import { useSyncExternalStore } from "react";
import { Copy, Plug } from "lucide-react";
import { useTranslations } from "next-intl";

import { toast } from "@/components/toast-store";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyTextToClipboard } from "@/lib/clipboard";

const TOKEN_PLACEHOLDER = "lp_xxx";
// 浏览器 origin 在此次页面访问中固定，SSR 和水合首帧只显示相对路径。
const subscribeToOrigin = () => () => {};

export function McpGuideSection() {
  const t = useTranslations("pages.settings");
  const common = useTranslations("common");
  const origin = useSyncExternalStore(subscribeToOrigin, () => window.location.origin, () => "");
  const endpoint = `${origin}/api/mcp`;
  const headers = { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` };
  const clients = [
    { id: "claude", label: "Claude Code", config: { type: "http", url: endpoint, headers } },
    { id: "cursor", label: "Cursor", config: { url: endpoint, headers } },
    { id: "antigravity", label: "Antigravity", config: { serverUrl: endpoint, headers } },
    {
      id: "stdio",
      label: t("mcpGuide.stdioLabel"),
      config: {
        command: "node",
        args: ["/absolute/path/to/llamapad/packages/mcp-bridge/index.mjs"],
        env: { LLAMAPAD_URL: origin, LLAMAPAD_TOKEN: TOKEN_PLACEHOLDER },
      },
    },
  ] as const;

  async function copyConfig(config: string) {
    if (await copyTextToClipboard(config)) {
      toast.success(common("copied"));
    } else {
      toast.error(common("copyFailed"));
    }
  }

  return (
    <Card className="gap-0 py-0">
      <div className="flex items-center gap-2.5 border-b p-4">
        <Plug className="size-4 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-base font-semibold">{t("mcpGuide.title")}</h2>
      </div>
      <div className="flex min-w-0 flex-col gap-4 p-4">
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Streamable HTTP</span>
          <code className="text-sm break-all">{endpoint}</code>
          <p className="text-sm text-muted-foreground">
            {t("mcpGuide.scopeHint", { preset: t("tokenScopePresets.ai_tuner"), token: TOKEN_PLACEHOLDER })}
          </p>
        </div>
        <Tabs defaultValue="claude">
          <TabsList aria-label={t("mcpGuide.clientLabel")} className="max-w-full flex-wrap group-data-horizontal/tabs:h-auto">
            {clients.map(({ id, label }) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}
          </TabsList>
          {clients.map(({ id, config }) => {
            const snippet = JSON.stringify({ mcpServers: { llamapad: config } }, null, 2);
            return (
              <TabsContent key={id} value={id} className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">{t(`mcpGuide.hints.${id}`)}</p>
                  <Button type="button" variant="outline" size="sm" disabled={!origin} onClick={() => void copyConfig(snippet)}>
                    <Copy className="size-3.5" aria-hidden="true" />
                    {t("mcpGuide.copyConfig")}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg border bg-muted/50 p-3 text-xs"><code>{snippet}</code></pre>
              </TabsContent>
            );
          })}
        </Tabs>
      </div>
    </Card>
  );
}
