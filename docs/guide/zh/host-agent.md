# 宿主机 Host Agent 与受控远程 Shell

Host Agent 是可选安装的轻量级 Go 静态二进制守护进程（零第三方依赖）。安装后由 Agent **主动向主服务发起反向 SSE 长连接**，主服务按需调度只读诊断或受控远程 Shell，并将宿主机底层硬件信息（NUMA、块设备介质等）融合进硬件画像。

## 安装与配对（选装）

1. 在面板「设置 → 账号与安全 → Host Agent」点击生成一次性配对码（5 分钟有效）。
2. 在目标宿主机执行管理脚本完成安装与配对：

```bash
llamapad agent install \
  --server http://127.0.0.1:28960 \
  --pair-token lpp_xxxxxxxx \
  --mode approval
```

常用管理命令：

| 命令 | 说明 |
| --- | --- |
| `llamapad agent status` | 查看 systemd 服务状态与本地模式 |
| `llamapad agent mode approval\|full_access` | 在宿主机本地切换权威运行模式并重启 Agent |
| `llamapad agent logs` | 查看 Agent 运行日志 |
| `llamapad agent uninstall` | 停用服务并移除二进制与凭证 |

## 安全模式与防打扰审批机制

- **本地模式权威**：运行模式写在宿主机 `/etc/llamapad-agent/config.json`（权限 `0600`），主服务与 AI **无法远程从 `approval` 提权为 `full_access`**。
- **硬性防手滑熔断**：无论处于 `approval` 还是 `full_access` 模式，面板与 Agent 双端均默认拦截高危毁灭性命令（如 `rm -rf /`、`mkfs*`、`dd of=/dev/*`、关机重启、写 `/boot` 或 `/etc/passwd` 等）。
- **审批模式五层防打扰**：
  1. **Tier 0 只读白名单自动放行**：只读硬件/状态探针在审批模式下默认免弹窗（如需全部拦截，可在面板 `.env` 设置 `PANEL_STRICT_TIER0_APPROVAL=true`）。
  2. **批量计划单（Batch Approval）**：AI 可通过 `shell_exec_batch` 打包多步命令，用户在审批抽屉中一次勾选放行或跳过单步。
  3. **作用域临时租约**：审批时可选择「仅本次」「记住同类命令 30 分钟」或「开启 15/30/60 分钟 Tier 1 调优窗口」（Tier 2 高危命令永远不可走租约，强制逐条确认）。
  4. **短时挂起与防风暴限流**：同一 Token 最多挂起 1 条待批单，等待期内批准可单次直接返回执行结果。
  5. **Web UI 抽屉 + Webhook 通知**：面板内提供非阻塞审批抽屉，也支持通过 Webhook 订阅 `shell.approval_requested` 推送至移动端。
- **一键熔断**：在设置页可随时一键断开或吊销任意 Host Agent 凭证，并即时撤销活跃租约。
