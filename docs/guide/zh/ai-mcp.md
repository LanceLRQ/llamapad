# AI 与 MCP 接入

`llamapad` 内置了符合 MCP（Model Context Protocol）规范的 Streamable HTTP 端点（`POST /api/mcp`），支持 Claude Code、Cursor、Antigravity 等 AI 客户端直接读取硬件画像、检查模型结构、安全调参、执行标准化压测并在异常时一键回滚。

## 权限分级（Scoped API Token）

在「设置 → 账号与安全」签发 API Token 时，按最小权限勾选作用域：

| 作用域 | 能力范围 | 建议场景 |
| --- | --- | --- |
| `read` | 只读观测（硬件画像、模型/GGUF 检查、指标、日志 Tail、事件、参数检索） | 诊断与排查 |
| `tune` | 含 `read` + 修改模型 `server.*` 与 `docker.gpu`、启停/重启、压测、回滚、预设管理 | **AI 自动调优（推荐）** |
| `ops` | 含 `tune` + 创建/删除模型配置、命名空间、下载/仓库、上游与常规设置 | 完整运维管理 |
| `files_write` | 磁盘模型文件的移动、改名与删除 | 文件清理 |
| `container_admin` | 修改容器逃生口字段（`image`、`model_volume`、`entrypoint`、`args_override`、`env`） | 高级自定义镜像 |
| `shell` | 通过已配对的独立 Host Agent 执行受控远程 Shell | 深度宿主机/容器排障 |

服务端会按 Token 的实际作用域动态裁剪 MCP `tools/list`：未授权的工具不会暴露给 AI，执行层也会二次校验。

## 客户端接入

### 1. Streamable HTTP（推荐）

端点地址：`http://<服务器地址>:28960/api/mcp`，请求头携带 `Authorization: Bearer lp_xxxxxxxx`。在面板「设置 → 账号与安全」的 MCP 接入卡片可直接一键复制 Claude Code / Cursor / Antigravity 配置片段。

### 2. stdio 桥接（兼容仅支持 stdio 的客户端）

仓库附带零依赖桥接脚本 `packages/mcp-bridge/index.mjs`：

```bash
LLAMAPAD_URL="http://<服务器地址>:28960" \
LLAMAPAD_TOKEN="lp_xxxxxxxx" \
node packages/mcp-bridge/index.mjs
```

## 配套调优 Skill

仓库内提供 `skills/llamapad-tuner/`（含 `SKILL.md` 与 `references/tuning-playbook.md`），为 AI 提供标准 6 步调优闭环（硬件与 GGUF 感知 → 基线压测 → `dryRun` 显存/CLI 推演 → 留档改参与 `drain` 重启 → 复测对比 → 退化回滚或存为预设）以及防 Prompt 注入安全守则。

## 新增核心调优接口

- `GET /api/v1/system/hardware`：GPU 架构/拓扑/占卡进程、CPU 物理核与指令集、内存 `MemAvailable`/HugePages、磁盘余量与 Docker 信息
- `GET /api/v1/models/{name}/inspect`：合并生效参数、CLI 参数、GGUF 深度元数据（含 GQA/MoE 字段）、显存粗估、Preflight、历史运行与实验记录
- `GET /api/v1/logs/tail`：一次性拉取运行中或归档容器日志（支持 `tail` 与 `filter` 过滤）
- `POST /api/v1/models/{name}/benchmark`：标准化压测（`http_probe` 在线压测与 `llama_bench` 离线只读容器压测）
- `POST /api/v1/models/{name}/rollback`：按配置版本快照一键回滚
