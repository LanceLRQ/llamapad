import { createHash } from "node:crypto";
import { posix } from "node:path";
import commands from "../../agent/internal/policy/commands.json";

export const SHELL_TIERS = ["tier0_readonly", "tier1_reversible", "tier2_high_risk", "hard_deny"] as const;
export type ShellRiskTier = (typeof SHELL_TIERS)[number];
export type ShellTarget = "host" | "container";
export type ShellStep = { command: string; note?: string };
export type ShellLeaseScope = "command_prefix" | "tier1_window";

export const SHELL_PRESETS = commands.presets;

const bothCommands = new Set(commands.both.map((argv) => argv.join(" ")));
const hostCommands = new Set([...commands.host, ...Object.values(SHELL_PRESETS)].map((argv) => argv.join(" ")));
const nvidiaQuery = /^nvidia-smi --query-(?:gpu|compute-apps)=[a-zA-Z0-9_.]+(?:,[a-zA-Z0-9_.]+)* --format=csv(?:,noheader)?(?:,nounits)?$/;
const powerLimit = /^nvidia-smi (?:-i (0|[1-9][0-9]?) )?-pl ([1-9][0-9]{0,3})$/;
const highRisk = new Set([
  "sudo", "su", "rm", "kill", "pkill", "killall", "systemctl", "service", "chmod", "chown", "iptables", "ufw", "nft", "mount", "umount",
]);
const writeCommands = new Set(["tee", "cp", "mv", "dd", "install", "truncate", "touch", "mkdir", "rm", "chmod", "chown", "ln"]);
const powerOff = new Set(["shutdown", "reboot", "poweroff", "halt"]);
const protectedPath = /^\/boot(?:\/|$)|^\/etc\/(?:passwd|shadow)$/;
const systemPath = /^\/(?:etc|usr|var|opt\/llamapad)(?:\/|$)/;

function normalize(command: string): string {
  return command.trim().replace(/[ \t]+/g, " ");
}

function readOnly(command: string): boolean {
  return bothCommands.has(command) || hostCommands.has(command) || nvidiaQuery.test(command)
    || /^(?:lscpu --json|nvidia-smi topo|dmesg(?: -[TH]| --level=[a-z,]+)?|docker (?:ps(?: -[aq])?|info|images|stats --no-stream))$/.test(command)
    || /^cat \/sys\/[a-z0-9_/.:+-]+$/i.test(command);
}

/** Classification is conservative metadata for review. Executability is decided by the argv allowlist. */
export function classifyShellCommand(command: string): ShellRiskTier {
  const source = command.replace(/\\\r?\n/g, "");
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(source)) return "hard_deny";
  let rank = /[<>`$\\]/.test(source) ? 1 : 0;
  if (/\b(?:curl|wget)\b[^\n;|]*\|\s*(?:sudo\s+)?(?:[\w/.-]*\/)?(?:sh|bash|dash|zsh|python\d*)\b/.test(source)) rank = 2;
  for (const [, filename] of source.replace(/["'\\]/g, "").matchAll(/>{1,2}[|&]?[ \t]*([^\s;|&()<>]+)/g)) {
    const path = posix.normalize(filename);
    if (protectedPath.test(path)) return "hard_deny";
    if (systemPath.test(path)) rank = 2;
  }

  const segments = source.split(/[\r\n;|&`()]+/).map(normalize).filter(Boolean);
  for (const segment of segments) {
    if (readOnly(segment)) continue;
    const lexical = segment.replace(/["'\\]/g, "");
    const words = lexical.split(/[\s<>]+/).filter(Boolean);
    const names = words.map((word) => posix.basename(word));
    const paths = words.flatMap((word) => {
      const path = word.replace(/^of=/, "");
      return path.startsWith("/") ? [posix.normalize(path)] : [];
    });
    const writes = lexical.includes(">") || names.some((name) => writeCommands.has(name))
      || /\bsed\s+[^;|]*-i/.test(lexical);

    if (names.some((name) => powerOff.has(name) || name.startsWith("mkfs"))
      || /\binit\s+[06](?:\s|$)/.test(lexical)
      || (names.includes("rm") && (words.includes("--no-preserve-root") || paths.some((path) => path === "/" || path === "/*")))
      || (names.includes("dd") && words.some((word) => word.startsWith("of=") && posix.normalize(word.slice(3)).startsWith("/dev/")))
      || (writes && paths.some((path) => protectedPath.test(path)))) {
      return "hard_deny";
    }
    if (names.some((name) => highRisk.has(name)) || (names.includes("sysctl") && /(?:^|\s)(?:-w|--write)(?:\s|$)/.test(lexical))
      || (writes && paths.some((path) => systemPath.test(path)))) {
      rank = 2;
    } else {
      rank = Math.max(rank, 1);
    }
  }
  return segments.length === 0 ? "tier1_reversible" : SHELL_TIERS[rank];
}

export function resolveShellArgv(target: ShellTarget, command: string): string[] | null {
  const canonical = normalize(command);
  if (bothCommands.has(canonical)) return canonical.split(" ");
  if (target !== "host") return null;
  const power = powerLimit.exec(canonical);
  if (hostCommands.has(canonical) || nvidiaQuery.test(canonical)
    || (power && Number(power[1] ?? 0) <= 63 && Number(power[2]) <= 2_000)) {
    return canonical.split(" ");
  }
  return null;
}

export interface ShellLeaseMatch {
  agentId: string;
  tokenId: number | null;
  scopeType: ShellLeaseScope;
  pattern: string;
  maxTier: ShellRiskTier;
  expiresAt: number;
  revokedAt: number | null;
}

export function matchesShellLease(
  lease: ShellLeaseMatch,
  request: { agentId: string; tokenId: number | null; command: string; tier: ShellRiskTier; now: number },
): boolean {
  const rank = SHELL_TIERS.indexOf(request.tier);
  if (rank >= 2 || rank < 0 || rank > SHELL_TIERS.indexOf(lease.maxTier) || lease.expiresAt <= request.now
    || lease.revokedAt !== null || lease.agentId !== request.agentId || lease.tokenId !== request.tokenId) return false;
  if (lease.scopeType === "tier1_window") return true;
  const command = normalize(request.command);
  const pattern = normalize(lease.pattern);
  return pattern !== "" && (command === pattern || command.startsWith(`${pattern} `));
}

export function hashShellSteps(target: ShellTarget, container: string | null | undefined, steps: readonly ShellStep[]): string {
  const content = [target, container ?? null, steps.map(({ command, note }) => [command.trim(), note ?? null])];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}
