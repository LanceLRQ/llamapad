# AI & MCP Integration

`llamapad` ships with a built-in Model Context Protocol (MCP) Streamable HTTP endpoint (`POST /api/mcp`), allowing AI clients such as Claude Code, Cursor, and Antigravity to inspect hardware profiles, analyze GGUF metadata, tune llama.cpp parameters safely, run standardized benchmarks, and roll back automatically on regressions.

## Scoped API Tokens

When issuing an API token under **Settings → Account & Security**, select the least-privilege scopes needed:

| Scope | Capabilities | Recommended Use |
| --- | --- | --- |
| `read` | Read-only observation (hardware profile, model/GGUF inspect, metrics, log tail, events, option search) | Diagnostics |
| `tune` | Includes `read` + patch `server.*` & `docker.gpu`, start/stop/restart, benchmark, rollback, presets | **AI Auto-Tuning (Recommended)** |
| `ops` | Includes `tune` + create/delete model configs, namespaces, downloads/repos, upstreams, settings | Full operations |
| `files_write` | Move, rename, or delete GGUF files and folders on disk | File maintenance |
| `container_admin` | Edit container escape-hatch fields (`image`, `model_volume`, `entrypoint`, `args_override`, `env`) | Custom images |
| `shell` | Run guarded remote shell commands through a paired Host Agent | Deep host/container debugging |

The MCP server dynamically filters `tools/list` based on the token's scopes so unauthorized tools are neither advertised nor callable.

## Connecting Clients

### 1. Streamable HTTP (Recommended)

Endpoint: `http://<server>:28960/api/mcp` with header `Authorization: Bearer lp_xxxxxxxx`. Use the MCP setup card under **Settings → Account & Security** to copy ready-to-use snippets for Claude Code, Cursor, or Antigravity.

### 2. stdio Bridge (For stdio-only Clients)

Use the zero-dependency bridge included in `packages/mcp-bridge/index.mjs`:

```bash
LLAMAPAD_URL="http://<server>:28960" \
LLAMAPAD_TOKEN="lp_xxxxxxxx" \
node packages/mcp-bridge/index.mjs
```

## Companion Tuning Skill

The repository includes `skills/llamapad-tuner/` (`SKILL.md` and `references/tuning-playbook.md`), encoding a 6-step tuning SOP (hardware & GGUF inspection → baseline benchmark → `dryRun` diff & VRAM estimate → snapshot & `drain` restart → re-benchmark → rollback or save preset) and prompt-injection safety rules.

## Core Tuning Endpoints

- `GET /api/v1/system/hardware`: GPU topology, compute capability, compute apps, CPU physical cores/ISA flags, `MemAvailable`/HugePages, disk & Docker metadata
- `GET /api/v1/models/{name}/inspect`: effective config, generated CLI args, deep GGUF metadata (GQA/MoE), VRAM estimate, preflight, recent runs & experiments
- `GET /api/v1/logs/tail`: one-shot live or archived container log tail with optional regex/substring filtering
- `POST /api/v1/models/{name}/benchmark`: standardized `http_probe` (online) and `llama_bench` (read-only one-shot container) benchmarks
- `POST /api/v1/models/{name}/rollback`: roll back model overrides to a prior recorded revision
