"use client";

import { useEffect, useState } from "react";
import { Copy, Server } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import type { HostAgentView, ShellApprovalView, ShellLeaseView } from "@/core/shell-contract";
import { useShellRefresh } from "@/components/shell/use-shell-refresh";
import { toast } from "@/components/toast-store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { copyTextToClipboard } from "@/lib/clipboard";

type Snapshot = { agents: HostAgentView[]; leases: ShellLeaseView[]; approvals: ShellApprovalView[] };
type Pair = { command: string; expiresAt: number };

async function loadSnapshot(signal: AbortSignal): Promise<Snapshot | null> {
  const responses = await Promise.all([
    fetch("/api/v1/agent/list", { signal }), fetch("/api/v1/shell/leases", { signal }),
    fetch("/api/v1/shell/approvals?limit=15", { signal }),
  ]);
  if (responses.some((response) => !response.ok)) return null;
  const [agents, leases, approvals] = await Promise.all(responses.map((response) => response.json()));
  return { ...agents, ...leases, ...approvals } as Snapshot;
}

export function HostAgentSection({ initial }: { initial: Snapshot }) {
  const t = useTranslations("hostAgent");
  const common = useTranslations("common");
  const format = useFormatter();
  const { data, refresh } = useShellRefresh(initial, loadSnapshot, 30_000);
  const [pair, setPair] = useState<Pair | null>(null);
  const [busy, setBusy] = useState(false);
  const [revoke, setRevoke] = useState<HostAgentView | null>(null);
  const { agents, leases, approvals } = data;

  useEffect(() => {
    if (!pair) return;
    const timer = setTimeout(() => setPair(null), Math.max(0, pair.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pair]);

  async function mutate(url: string, method: "POST" | "DELETE") {
    setBusy(true);
    try {
      const response = await fetch(url, { method });
      if (!response.ok) {
        toast.error(t("requestFailed"));
        return;
      }
      if (url === "/api/v1/agent/pair") setPair(await response.json() as Pair);
      else {
        setRevoke(null);
        refresh();
      }
    } catch {
      toast.error(t("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  function time(timestamp: number) {
    return format.dateTime(timestamp, { dateStyle: "short", timeStyle: "medium" });
  }

  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
        <div className="flex items-center gap-2.5">
          <Server className="size-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-base font-semibold">{t("title")}</h2>
        </div>
        <Button type="button" size="sm" disabled={busy} onClick={() => void mutate("/api/v1/agent/pair", "POST")}>{t("pair")}</Button>
      </div>
      <div className="divide-y">
        {pair ? (
          <div className="space-y-2 bg-muted/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{t("pairExpires", { time: time(pair.expiresAt) })}</span>
              <Button type="button" variant="outline" size="sm" onClick={async () => {
                if (await copyTextToClipboard(pair.command)) toast.success(common("copied"));
                else toast.error(common("copyFailed"));
              }}><Copy className="size-3.5" aria-hidden="true" />{t("copyInstall")}</Button>
            </div>
            <pre className="overflow-x-auto rounded-md border bg-background p-2.5 text-xs"><code>{pair.command}</code></pre>
          </div>
        ) : null}

        <section className="space-y-3 p-4">
          <h3 className="text-sm font-semibold">{t("agents")}</h3>
          {agents.length ? (
            <ul className="divide-y rounded-lg border">
              {agents.map((agent) => (
                <li key={agent.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium wrap-anywhere">{agent.name}</span>
                      <Badge variant={agent.status === "online" ? "secondary" : "outline"}>{t(`agentStatus.${agent.status}`)}</Badge>
                      <Badge variant={agent.mode === "full_access" ? "destructive" : "outline"}>{t(`modes.${agent.mode}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs wrap-anywhere text-muted-foreground">
                      {[agent.hostname, agent.osInfo, agent.version].filter(Boolean).join(" · ") || null}
                      {agent.lastSeenAt === null ? null : (
                        <time dateTime={new Date(agent.lastSeenAt).toISOString()}>{t("lastSeen", { time: time(agent.lastSeenAt) })}</time>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" disabled={busy || agent.status !== "online"} onClick={() => void mutate(`/api/v1/agent/${agent.id}/disconnect`, "POST")}>{t("disconnect")}</Button>
                    <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => setRevoke(agent)}>{t("revoke")}</Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">{t("noAgents")}</p>}
        </section>

        <section className="space-y-3 p-4">
          <h3 className="text-sm font-semibold">{t("leases")}</h3>
          {leases.length ? (
            <ul className="divide-y rounded-lg border">
              {leases.map((lease) => (
                <li key={lease.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0 space-y-1 text-sm">
                    {lease.scopeType === "tier1_window" ? t("tuningWindow") : <code className="wrap-anywhere">{lease.pattern}</code>}
                    <p className="text-xs wrap-anywhere text-muted-foreground">
                      {agents.find(({ id }) => id === lease.agentId)?.name ?? lease.agentId} · {lease.tokenId === null ? t("sessionActor") : `token:${lease.tokenId}`} · {t("expiresAt", { time: time(lease.expiresAt) })}
                    </p>
                  </div>
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void mutate(`/api/v1/shell/leases/${lease.id}`, "DELETE")}>{t("revokeLease")}</Button>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">{t("noLeases")}</p>}
        </section>

        <section className="space-y-3 p-4">
          <h3 className="text-sm font-semibold">{t("audit")}</h3>
          {approvals.length ? (
            <div className="divide-y rounded-lg border">
              {approvals.map((approval) => (
                <details key={approval.id} className="text-sm">
                  <summary className="cursor-pointer space-y-1 p-3">
                    <span className="font-medium wrap-anywhere">{approval.reason}</span>
                    <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="outline">{t(`status.${approval.status}`)}</Badge>
                      {approval.result ? <Badge variant={approval.result.status === "completed" ? "secondary" : "destructive"}>{t(`status.${approval.result.status}`)}</Badge> : null}
                      {approval.agentName ?? approval.agentId} · {approval.actorLabel} · {time(approval.createdAt)}
                    </span>
                  </summary>
                  <div className="space-y-2 border-t bg-muted/20 p-3">
                    <p className="text-xs text-muted-foreground">{approval.container ?? t("targets.host")} · {t(`tiers.${approval.highestTier}`)}</p>
                    <ol className="space-y-1">
                      {approval.steps.map(({ command }, index) => (
                        <li key={index} className="flex flex-wrap items-center gap-2">
                          <code className="text-xs wrap-anywhere">{command}</code>
                          {approval.approvedIndices?.includes(index) ? <Badge variant="secondary">{t("selected")}</Badge> : null}
                        </li>
                      ))}
                    </ol>
                    {approval.decisionNote ? <p className="text-sm wrap-anywhere">{approval.decisionNote}</p> : null}
                    {approval.result?.error ? <code className="block text-xs wrap-anywhere text-destructive">{approval.result.error}</code> : null}
                    {approval.result?.truncated ? <p className="text-xs text-muted-foreground">{t("truncated")}</p> : null}
                    {approval.result?.output.map(({ stepIndex, stdout, stderr }) => stdout || stderr ? (
                      <pre key={stepIndex} className="max-h-48 overflow-auto rounded-md border bg-background p-2.5 text-xs"><code>{stdout}{stdout && stderr ? "\n" : ""}{stderr}</code></pre>
                    ) : null)}
                  </div>
                </details>
              ))}
            </div>
          ) : <p className="text-sm text-muted-foreground">{t("noAudit")}</p>}
        </section>
      </div>
      <Dialog open={revoke !== null} onOpenChange={(open) => { if (!open && !busy) setRevoke(null); }}>
        {revoke ? (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("revokeTitle", { name: revoke.name })}</DialogTitle>
              <DialogDescription>{t("revokeDescription")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRevoke(null)}>{t("cancel")}</Button>
              <Button type="button" variant="destructive" disabled={busy} onClick={() => void mutate(`/api/v1/agent/${revoke.id}`, "DELETE")}>{t("revoke")}</Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </Card>
  );
}
