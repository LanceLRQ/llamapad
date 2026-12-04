import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SCRIPT_VERSION, pathWith, runScript, tempDir } from "./sh";

vi.setConfig({ testTimeout: 30_000 });

const pairToken = `lpp_${"a".repeat(43)}`;
const pairArgs = ["install", "--server", "https://panel.example.test", "--pair-token", pairToken];
const service = "llamapad-agent.service";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agentFixture() {
  const root = tempDir("lp-agent-");
  roots.push(root);
  const stubs = path.join(root, "stubs");
  const etc = path.join(root, "etc agent");
  const agentBin = path.join(root, "install bin", "llamapad-agent");
  const config = path.join(etc, "llamapad-agent", "config.json");
  const unit = path.join(etc, "systemd", "system", service);
  const binary = path.join(root, "local agent");
  const log = path.join(root, "calls.log");
  const assets = path.join(root, "assets");
  mkdirSync(stubs);
  mkdirSync(assets);
  writeFileSync(log, "");

  function executable(dst: string, script: string) {
    writeFileSync(dst, `#!/usr/bin/env bash\nset -eu\n${script}\n`, { mode: 0o755 });
  }

  executable(binary, String.raw`
action="$1"; shift
mode= config= name= server=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) mode="$2" ;;
    --config) config="$2" ;;
    --name) name="$2" ;;
    --server) server="$2" ;;
    --pair-token) [[ "$2" =~ ^lpp_[A-Za-z0-9_-]{43}$ ]] ;;
    *) exit 2 ;;
  esac
  shift 2
done
printf '%s\n' "agent $action $mode $server $name" >>"$AGENT_TEST_LOG"
[ "$action" != pair ] || [ "$AGENT_TEST_PAIR_FAIL" = 0 ] || exit 1
umask 077
printf '{"mode":"%s"}\n' "$mode" >"$config"
`);
  executable(path.join(stubs, "sudo"), 'exec "$@"');
  executable(path.join(stubs, "systemctl"), 'printf "systemctl %s\\n" "$*" >>"$AGENT_TEST_LOG"');
  executable(path.join(stubs, "journalctl"), 'printf "journalctl %s\\n" "$*" >>"$AGENT_TEST_LOG"');
  executable(path.join(stubs, "uname"), '[ "$1" != -m ] || { printf "%s\\n" "$AGENT_TEST_ARCH"; exit; }\nprintf "Linux\\n"');
  executable(path.join(stubs, "curl"), String.raw`
dst=
while [ "$#" -gt 1 ]; do
  if [ "$1" = -o ]; then dst="$2"; shift; fi
  shift
done
printf 'download %s\n' "$1" >>"$AGENT_TEST_LOG"
cp "$AGENT_TEST_ASSETS/$(basename "$1")" "$dst"
`);
  executable(path.join(stubs, "go"), String.raw`
printf 'go %s %s %s %s\n' "$PWD" "$GOPROXY" "$CGO_ENABLED" "$*" >>"$AGENT_TEST_LOG"
while [ "$1" != -o ]; do shift; done
cp "$AGENT_TEST_BINARY" "$2"
`);

  function run(args: string[], extraEnv: Record<string, string> = {}) {
    return runScript(["agent", ...args], {
      env: {
        PATH: pathWith(stubs),
        LLAMAPAD_BIN_DIR: path.dirname(agentBin),
        LLAMAPAD_ETC: etc,
        LLAMAPAD_SUDO: path.join(stubs, "sudo"),
        AGENT_TEST_LOG: log,
        AGENT_TEST_BINARY: binary,
        AGENT_TEST_ASSETS: assets,
        AGENT_TEST_ARCH: "x86_64",
        AGENT_TEST_PAIR_FAIL: "0",
        ...extraEnv,
      },
    });
  }

  function release(arch: "amd64" | "arm64", corrupt = false) {
    const asset = `llamapad-agent-linux-${arch}`;
    const bytes = readFileSync(binary);
    const hash = corrupt ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(assets, asset), bytes);
    writeFileSync(path.join(assets, "SHA256SUMS"), `${hash}  ${asset}\n`);
    return asset;
  }

  return { root, binary, agentBin, config, unit, release, run, calls: () => readFileSync(log, "utf8") };
}

describe("Host Agent 选装", () => {
  it("在未安装面板时也可查看 Agent 使用方法", () => {
    expect(runScript(["help"]).stdout).toContain("agent");
    const r = runScript(["agent", "--help", "--lang", "zh"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("用法");
  });

  it("本地二进制配对成功后才落盘，配置权限为 0600 并启用服务", () => {
    const f = agentFixture();
    const r = f.run([...pairArgs, "--binary", f.binary, "--name", "GPU Host 1"]);
    expect(r.code, r.stderr).toBe(0);
    expect(statSync(f.agentBin).mode & 0o777).toBe(0o755);
    expect(statSync(f.config).mode & 0o777).toBe(0o600);
    const unit = readFileSync(f.unit, "utf8");
    expect(unit).toContain(`ExecStart="${f.agentBin}" run --config "${f.config}"`);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).not.toContain(pairToken);
    expect(f.calls()).toBe(
      `agent pair approval https://panel.example.test GPU Host 1\nsystemctl daemon-reload\nsystemctl enable --now ${service}\n`,
    );
    expect(f.run([...pairArgs, "--binary", f.binary]).code).toBe(1);
    expect(f.calls().match(/agent pair/g)).toHaveLength(1);
  });

  it.each([["x86_64", "amd64"], ["aarch64", "arm64"]] as const)("下载并校验 %s 发布资产", (machine, arch) => {
    const f = agentFixture();
    const asset = f.release(arch);
    expect(f.run(pairArgs, { AGENT_TEST_ARCH: machine }).code).toBe(0);
    expect(f.calls()).toContain(`https://github.com/LanceLRQ/llamapad/releases/download/v${SCRIPT_VERSION}/${asset}`);
    expect(f.calls()).toContain("SHA256SUMS");
  });

  it("校验失败或配对失败时不启动服务，也不安装运行文件", () => {
    const f = agentFixture();
    f.release("amd64", true);
    const corrupt = f.run(pairArgs);
    expect(corrupt.code).toBe(1);
    expect(corrupt.stderr).toMatch(/SHA-256/);
    const rejected = f.run([...pairArgs, "--binary", f.binary], { AGENT_TEST_PAIR_FAIL: "1" });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).not.toContain(pairToken);
    expect(f.calls()).not.toContain("systemctl");
    for (const file of [f.agentBin, f.config, f.unit]) expect(existsSync(file)).toBe(false);
  });

  it("通过 --from-source 在指定仓库中离线构建", () => {
    const f = agentFixture();
    const repo = path.join(f.root, "checkout");
    mkdirSync(path.join(repo, "agent"), { recursive: true });
    writeFileSync(path.join(repo, "Dockerfile"), "");
    writeFileSync(path.join(repo, "package.json"), '{ "name": "llamapad" }');
    writeFileSync(path.join(repo, "agent", "go.mod"), "module example.com/agent\n");
    expect(f.run([...pairArgs, "--from-source", "--repo", repo]).code).toBe(0);
    expect(f.calls()).toContain(`go ${path.join(repo, "agent")} off 0 build`);
  });

  it("可查看状态与日志、在本地改模式，再停用服务并移除凭证", () => {
    const f = agentFixture();
    expect(f.run([...pairArgs, "--binary", f.binary]).code).toBe(0);
    expect(f.run(["status"]).code).toBe(0);
    expect(f.run(["logs", "--follow"]).code).toBe(0);
    expect(f.run(["mode", "full_access"]).code).toBe(0);
    expect(JSON.parse(readFileSync(f.config, "utf8"))).toEqual({ mode: "full_access" });
    expect(f.run(["uninstall"]).code).toBe(0);
    const calls = f.calls();
    expect(calls).toContain(`systemctl status --no-pager ${service}\n`);
    expect(calls).toContain(`journalctl --no-pager -u ${service} -n 200 -f\n`);
    expect(calls).toContain("agent set-mode full_access");
    expect(calls).toContain(`systemctl disable --now ${service}\nsystemctl daemon-reload\n`);
    expect(calls).not.toContain("systemctl restart");
    for (const file of [f.agentBin, f.config, f.unit]) expect(existsSync(file)).toBe(false);
  });

  it("拒绝缺少参数和冲突的安装选项", () => {
    const f = agentFixture();
    expect(f.run(["install", "--server"]).code).toBe(2);
    expect(f.run([...pairArgs, "--binary", f.binary, "--from-source"]).code).toBe(2);
    expect(f.run(["mode", "none"]).code).toBe(2);
    expect(f.calls()).toBe("");
  });
});
