# Llamapad MCP stdio 桥接器

使用 Node.js 20 或更新版本。在运行 MCP 客户端的机器上保留 `index.mjs`，即可把 stdio 请求转发到面板的 `/api/mcp`。

将以下配置合并到客户端的 `mcpServers` 配置。把文件路径换成桥接器的本机绝对路径，把 URL 和 Token 换成实际值。调优请在面板「账号与安全」中创建 `AI 调优（read + tune）` Token。

```json
{
  "mcpServers": {
    "llamapad": {
      "command": "node",
      "args": ["/absolute/path/to/llamapad/packages/mcp-bridge/index.mjs"],
      "env": {
        "LLAMAPAD_URL": "http://127.0.0.1:28960",
        "LLAMAPAD_TOKEN": "lp_REPLACE_ME"
      }
    }
  }
}
```

可用 `--url` 和 `--token` 覆盖环境变量。优先在客户端配置环境变量，避免把 Token 暴露在进程参数里。跨机器连接时使用 HTTPS 面板地址。

从仓库根目录运行 `pnpm test packages/mcp-bridge/bridge.test.ts` 验证桥接行为。
