import { execFile as execFileCallback } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { promisify } from "node:util";
import {
  computeHardwareFingerprint, parseMountFsType, parseNvidiaComputeAppsCsv, parseNvidiaDynamicCsv,
  parseNvidiaStaticCsv, parseNvidiaTopoMatrix, parseProcCpuinfo, parseProcMeminfo,
  type CpuInfo, type MemoryInfo, type NvidiaComputeApp, type NvidiaGpu, type NvidiaGpuDynamic, type NvidiaTopology,
} from "@/core/hardware";

const STATIC_TTL_MS = 10 * 60_000;
const CSV = "--format=csv,noheader,nounits";
const STATIC_FIELDS = "index,uuid,pci.bus_id,compute_cap,memory.total,power.max_limit,pcie.link.gen.max,pcie.link.width.max,driver_version,name";
const DYNAMIC_FIELDS = "index,memory.used,utilization.gpu,utilization.memory,temperature.gpu,power.draw,power.limit,pcie.link.gen.current,pcie.link.width.current";
const APP_FIELDS = "gpu_uuid,pid,process_name,used_gpu_memory";
const execFileAsync = promisify(execFileCallback);

type ProcSource = "host_proc" | "proc";
type Source = ProcSource | "os_fallback";
type Pcie = Pick<NvidiaGpu, "pcieGen" | "pcieMaxGen" | "pcieWidth" | "pcieMaxWidth">;

export interface HostAgentHardwareOverlay {
  gpuNuma?: Record<number, number | null>;
  gpuPcie?: Record<number, Partial<Pcie>>;
  numaNodes?: Array<{ id: number; cpus: number[]; memoryBytes?: number }>;
  blockDevices?: Array<{ name: string; sizeBytes: number; mountpoints?: string[]; fsType?: string; rotational?: boolean }>;
}

export interface DockerHardwareInfo {
  serverVersion?: string;
  operatingSystem?: string;
  architecture?: string;
  kernelVersion?: string;
  defaultRuntime?: string;
  runtimes?: string[];
}

export interface HardwareProfile {
  cpu: CpuInfo & { source: Source };
  memory: MemoryInfo & { source: Source };
  gpus: NvidiaGpu[];
  topology: NvidiaTopology;
  computeApps: NvidiaComputeApp[];
  disk: {
    path: string;
    fsType: string | null;
    device: string | null;
    freeBytes: number | null;
    availableBytes: number | null;
    totalBytes: number | null;
  };
  docker: DockerHardwareInfo | null;
  numaNodes: NonNullable<HostAgentHardwareOverlay["numaNodes"]>;
  blockDevices: NonNullable<HostAgentHardwareOverlay["blockDevices"]>;
  fingerprint: string;
  sampledAt: number;
}

interface HardwareProbeDeps {
  modelsPath: string;
  hostModelsPath?: string;
  execFile?: (command: string, args: string[]) => Promise<string>;
  readFile?: (path: string) => Promise<string>;
  statfs?: (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;
  dockerInfo?: () => Promise<DockerHardwareInfo | null>;
  agentOverlay?: () => HostAgentHardwareOverlay | null;
  now?: () => number;
  osCpus?: () => ReadonlyArray<{ model: string }>;
  osTotalmem?: () => number;
  osFreemem?: () => number;
}

export interface HardwareProbe {
  getProfile(options?: { refresh?: boolean }): Promise<HardwareProfile>;
  sampleGpus(): Promise<NvidiaGpuDynamic[]>;
  setHostAgentHardwareOverlay(overlay: HostAgentHardwareOverlay | null): void;
}

export function createHardwareProbe(deps: HardwareProbeDeps): HardwareProbe {
  let agentOverlay: HostAgentHardwareOverlay | null = null;
  const exec = deps.execFile ?? (async (command, args) => (await execFileAsync(command, args, { timeout: 3_000 })).stdout);
  const read = deps.readFile ?? ((file) => readFile(file, "utf8"));
  const getStatfs = deps.statfs ?? statfs;
  const now = deps.now ?? Date.now;
  let throttleField = "clocks_throttle_reasons.active";

  async function readProc(name: string): Promise<{ text: string; source: ProcSource } | null> {
    const host = await read(`/host/proc/${name}`).catch(() => null);
    if (host) return { text: host, source: "host_proc" };
    const local = await read(`/proc/${name}`).catch(() => null);
    return local ? { text: local, source: "proc" } : null;
  }

  async function getCpu(): Promise<HardwareProfile["cpu"]> {
    const proc = await readProc("cpuinfo");
    if (proc) return { ...parseProcCpuinfo(proc.text), source: proc.source };
    const cores = (deps.osCpus ?? cpus)();
    return {
      modelName: cores[0]?.model ?? null, logicalThreads: cores.length,
      vendor: null, sockets: null, physicalCores: null, flags: [], source: "os_fallback",
    };
  }

  async function getMemory(): Promise<HardwareProfile["memory"]> {
    const proc = await readProc("meminfo");
    if (proc) return { ...parseProcMeminfo(proc.text), source: proc.source };
    const freeBytes = (deps.osFreemem ?? freemem)();
    return {
      totalBytes: (deps.osTotalmem ?? totalmem)(), availableBytes: freeBytes, freeBytes, cachedBytes: null,
      swapTotalBytes: null, swapFreeBytes: null, hugePagesTotal: null, hugePagesFree: null,
      hugePageSizeBytes: null, source: "os_fallback",
    };
  }

  async function getDisk(): Promise<HardwareProfile["disk"]> {
    const hostPath = deps.hostModelsPath;
    const [space, hostMounts] = await Promise.all([
      getStatfs(deps.modelsPath).catch(() => null),
      hostPath ? read("/host/proc/1/mounts").catch(() => "") : "",
    ]);
    const mount = (hostPath && parseMountFsType(hostMounts, hostPath)) ||
      parseMountFsType(await read("/proc/mounts").catch(() => ""), deps.modelsPath);
    return {
      path: deps.modelsPath, fsType: mount?.fsType ?? null, device: mount?.device ?? null,
      freeBytes: space ? space.bfree * space.bsize : null,
      availableBytes: space ? space.bavail * space.bsize : null,
      totalBytes: space ? space.blocks * space.bsize : null,
    };
  }

  async function sampleGpus(): Promise<NvidiaGpuDynamic[]> {
    const fields = throttleField;
    const query = (field: string) => exec("nvidia-smi", [`--query-gpu=${DYNAMIC_FIELDS},${field}`, CSV]);
    const stdout = await query(fields).catch((error: unknown) => {
      // NVIDIA 新驱动用 clocks_event_reasons 替代 clocks_throttle_reasons。
      const failure = error as { message?: string; stdout?: string; stderr?: string };
      if (fields === "clocks_throttle_reasons.active" &&
          `${failure.message} ${failure.stdout} ${failure.stderr}`.includes(fields)) {
        return query("clocks_event_reasons.active").then((output) => {
          throttleField = "clocks_event_reasons.active";
          return output;
        }).catch(() => "");
      }
      return "";
    });
    return parseNvidiaDynamicCsv(stdout);
  }

  async function probeStatic() {
    const [cpu, gpuCsv, topo, docker] = await Promise.all([
      getCpu(),
      exec("nvidia-smi", [`--query-gpu=${STATIC_FIELDS}`, CSV]).catch(() => ""),
      exec("nvidia-smi", ["topo", "-m"]).catch(() => ""),
      deps.dockerInfo?.().catch(() => null) ?? null,
    ]);
    return { cpu, gpus: parseNvidiaStaticCsv(gpuCsv), topology: parseNvidiaTopoMatrix(topo), docker };
  }
  type StaticProfile = Awaited<ReturnType<typeof probeStatic>>;
  let cached: { profile: StaticProfile; expiresAt: number } | undefined;
  let pending: Promise<StaticProfile> | undefined;

  async function getStatic(refresh: boolean): Promise<StaticProfile> {
    if (pending) return pending;
    if (!refresh && cached && now() < cached.expiresAt) return cached.profile;
    pending = probeStatic().then((profile) => {
      cached = { profile, expiresAt: now() + STATIC_TTL_MS };
      return profile;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    sampleGpus,
    setHostAgentHardwareOverlay(overlay) {
      agentOverlay = overlay;
    },
    async getProfile({ refresh = false } = {}) {
      const [stable, samples, appCsv, memory, disk] = await Promise.all([
        getStatic(refresh), sampleGpus(),
        exec("nvidia-smi", [`--query-compute-apps=${APP_FIELDS}`, CSV]).catch(() => ""),
        getMemory(), getDisk(),
      ]);
      const overlay = deps.agentOverlay ? deps.agentOverlay() : agentOverlay;
      const byIndex = new Map(samples.map((sample) => [sample.index, sample]));
      const gpus = stable.gpus.map((gpu): NvidiaGpu => ({
        ...gpu, memUsedMib: null, gpuUtilPercent: null, memUtilPercent: null, tempC: null, powerW: null,
        powerLimitW: null, pcieGen: null, pcieWidth: null, throttleReasons: null,
        ...byIndex.get(gpu.index), ...overlay?.gpuPcie?.[gpu.index],
      }));
      const topology = { ...stable.topology, gpuNuma: { ...stable.topology.gpuNuma, ...overlay?.gpuNuma } };
      return {
        cpu: stable.cpu, memory, gpus, topology, computeApps: parseNvidiaComputeAppsCsv(appCsv),
        disk, docker: stable.docker, numaNodes: overlay?.numaNodes ?? [], blockDevices: overlay?.blockDevices ?? [],
        fingerprint: computeHardwareFingerprint({ cpu: stable.cpu, gpus, memory }), sampledAt: now(),
      };
    },
  };
}
