# Host Agent & Guarded Remote Shell

The Host Agent is an optional, zero-dependency static Go daemon installed on the GPU host. Once paired, it maintains an **outbound reverse SSE connection** to `llamapad`, enabling guarded host/container command dispatch and enriching the panel's hardware profile with host-level NUMA and block-media telemetry.

## Optional Installation & Pairing

1. In **Settings → Account & Security → Host Agent**, generate a single-use 5-minute pairing code (`lpp_...`).
2. Run the install command on the host:

```bash
llamapad agent install \
  --server http://127.0.0.1:28960 \
  --pair-token lpp_xxxxxxxx \
  --mode approval
```

Management commands:

| Command | Action |
| --- | --- |
| `llamapad agent status` | Inspect systemd status and local mode |
| `llamapad agent mode approval\|full_access` | Change authoritative local mode and restart |
| `llamapad agent logs` | Follow Agent logs |
| `llamapad agent uninstall` | Stop service and remove binary and credentials |

## Security Modes & Low-Friction Approvals

- **Local Mode Authority**: The authoritative mode lives in `/etc/llamapad-agent/config.json` (`0600`). Neither the panel nor an AI client can remotely escalate `approval` to `full_access`.
- **Hard-Deny Guardrails**: Destructive patterns (`rm -rf /`, `mkfs*`, `dd of=/dev/*`, shutdown/reboot, writes to `/boot` or `/etc/passwd`) are blocked on both the panel and the Agent even in `full_access` mode.
- **Five-Layer Low-Friction Approval Flow**:
  1. **Tier 0 Read-Only Auto-Allow**: Verified read-only probes run without interrupting the operator (set `PANEL_STRICT_TIER0_APPROVAL=true` to require approval for Tier 0 too).
  2. **Batch Execution Plans**: AI submits multi-step commands in a single `shell_exec_batch` card with per-step approval checkboxes.
  3. **Scoped Temporary Leases**: Approve once, remember a command prefix for 30 minutes, or open a 15/30/60-minute Tier 1 tuning window (Tier 2 high-risk commands always require explicit per-request approval).
  4. **Short Long-Poll & Storm Protection**: At most one pending approval per token; approvals decided within the wait window return results in a single MCP call.
  5. **Non-Blocking Drawer + Webhook Alerts**: Approve from the live panel drawer or subscribe webhooks to `shell.approval_requested`.
- **Kill Switch**: Disconnect or revoke any Host Agent and revoke active leases immediately from Settings.
