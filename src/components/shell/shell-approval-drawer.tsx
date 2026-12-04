"use client";

import { useEffect, useState } from "react";
import { ChevronUp, ShieldCheck } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import type { ShellApprovalView, ShellDecision } from "@/core/shell-contract";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useShellRefresh } from "./use-shell-refresh";

async function loadPending(signal: AbortSignal): Promise<ShellApprovalView[] | null> {
  const response = await fetch("/api/v1/shell/approvals?status=pending&limit=100", { signal });
  return response.ok ? (await response.json() as { approvals: ShellApprovalView[] }).approvals : null;
}

export function ShellApprovalDrawer() {
  const t = useTranslations("hostAgent");
  const { data: approvals, setData, refresh } = useShellRefresh<ShellApprovalView[]>([], loadPending);
  const expiresAt = approvals.length ? Math.min(...approvals.map((approval) => approval.expiresAt)) : null;

  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setTimeout(refresh, Math.max(0, expiresAt - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [expiresAt, refresh]);

  if (approvals.length === 0) return null;
  return (
    <aside aria-label={t("approvalTitle")} className="fixed inset-x-3 bottom-12 z-40 sm:right-6 sm:left-auto sm:w-md">
      <details className="group max-h-[65dvh] overflow-y-auto rounded-xl border bg-popover text-popover-foreground shadow-lg">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 rounded-t-xl px-4 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
          <span className="flex-1" role="status">{t("pendingCount", { count: approvals.length })}</span>
          <ChevronUp className="size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="divide-y border-t">
          {approvals.map((approval) => (
            <ApprovalForm key={approval.id} approval={approval} onDecision={() => {
              setData((current) => current.filter((item) => item.id !== approval.id));
              refresh();
            }} />
          ))}
        </div>
      </details>
    </aside>
  );
}

function ApprovalForm({ approval, onDecision }: { approval: ShellApprovalView; onDecision: () => void }) {
  const t = useTranslations("hostAgent");
  const format = useFormatter();
  const [selected, setSelected] = useState(() => approval.steps.map((_, index) => index));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = approval.container ?? t("targets.host");
  const canApprove = !busy && selected.length > 0;

  async function decide(decision: ShellDecision) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/shell/approvals/${approval.id}/decide`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(decision),
      });
      if (response.ok) onDecision();
      else {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        if (response.status === 404 || body?.error === "approval_already_decided" || body?.error === "approval_expired") onDecision();
        else setError(body?.error === "agent_offline" ? t("approvalOffline") : t("requestFailed"));
      }
    } catch {
      setError(t("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 p-4" aria-busy={busy}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium wrap-anywhere text-foreground">{approval.agentName ?? approval.agentId} · {target}</span>
          <span>{approval.actorLabel}</span>
          <Badge variant="outline">{t(`tiers.${approval.highestTier}`)}</Badge>
          <time dateTime={new Date(approval.expiresAt).toISOString()}>
            {t("expiresAt", { time: format.dateTime(approval.expiresAt, { hour: "numeric", minute: "2-digit", second: "2-digit" }) })}
          </time>
        </div>
        <p className="text-sm wrap-anywhere">{approval.reason}</p>
      </div>
      <fieldset disabled={busy} className="space-y-1.5">
        <legend className="sr-only">{t("steps")}</legend>
        {approval.steps.map((step, index) => (
          <label key={index} className="flex cursor-pointer items-start gap-2.5 rounded-md border bg-muted/30 p-2">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={selected.includes(index)} onChange={(event) => {
              const checked = event.currentTarget.checked;
              setSelected((indices) => checked ? [...indices, index] : indices.filter((value) => value !== index));
            }} />
            <span className="min-w-0 flex-1 space-y-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <code className="min-w-0 break-all text-xs">{step.command}</code>
                <Badge variant="secondary">{t(`tiers.${step.tier}`)}</Badge>
              </span>
              {step.note ? <span className="block text-xs wrap-anywhere text-muted-foreground">{step.note}</span> : null}
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={!canApprove} onClick={() => void decide({ action: "approve_once", approvedIndices: selected })}>{t("approveOnce")}</Button>
        <Button type="button" size="sm" variant="outline" disabled={!canApprove} onClick={() => void decide({
          action: "approve_with_lease", leaseScope: "command_prefix", leaseMinutes: 30, approvedIndices: selected,
        })}>{t("approveSimilar")}</Button>
        <Button type="button" size="sm" variant="outline" disabled={!canApprove} onClick={() => void decide({
          action: "approve_with_lease", leaseScope: "tier1_window", leaseMinutes: 15, approvedIndices: selected,
        })}>{t("approveWindow")}</Button>
      </div>
      <label className="block space-y-1.5 text-xs text-muted-foreground">
        <span>{t("rejectNote")}</span>
        <Textarea rows={2} maxLength={500} value={note} onChange={(event) => setNote(event.currentTarget.value)} disabled={busy} />
      </label>
      <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void decide({ action: "reject", note })}>{t("reject")}</Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
