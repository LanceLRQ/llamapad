import { createHash } from "node:crypto";
import { posix } from "node:path";

export interface NvidiaGpuStatic {
  index: number;
  uuid: string | null;
  name: string | null;
  pciBusId: string | null;
  computeCapability: string | null;
  memTotalMib: number | null;
  powerMaxLimitW: number | null;
  pcieMaxGen: number | null;
  pcieMaxWidth: number | null;
  driverVersion: string | null;
}

export interface NvidiaGpuDynamic {
  index: number;
  memUsedMib: number | null;
  gpuUtilPercent: number | null;
  memUtilPercent: number | null;
  tempC: number | null;
  powerW: number | null;
  powerLimitW: number | null;
  pcieGen: number | null;
  pcieWidth: number | null;
  throttleReasons: string | null;
}

export type NvidiaGpu = NvidiaGpuStatic & NvidiaGpuDynamic;

export interface NvidiaTopology {
  links: Array<{ gpuA: number; gpuB: number; relation: string }>;
  gpuNuma: Record<number, number | null>;
  hasNvlink: boolean;
}

export interface NvidiaComputeApp {
  gpuUuid: string;
  pid: number;
  processName: string | null;
  usedGpuMemoryMib: number | null;
}

export interface CpuInfo {
  modelName: string | null;
  vendor: string | null;
  sockets: number | null;
  physicalCores: number | null;
  logicalThreads: number | null;
  flags: string[];
}

export interface MemoryInfo {
  totalBytes: number | null;
  availableBytes: number | null;
  freeBytes: number | null;
  cachedBytes: number | null;
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
  hugePagesTotal: number | null;
  hugePagesFree: number | null;
  hugePageSizeBytes: number | null;
}

function csvText(raw: string | undefined): string | null {
  const value = raw?.trim().replace(/^"(.*)"$/, (_, inner: string) => inner.replaceAll('""', '"'));
  return !value || /^(?:\[(?:N\/A|Not Supported)\]|N\/A|Not Supported)$/i.test(value) ? null : value;
}

function csvNumber(raw: string | undefined): number | null {
  const value = csvText(raw);
  if (value === null || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nonNegativeInt(raw: string | undefined): number | null {
  const value = csvNumber(raw);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function gpuRows<T>(stdout: string, parse: (index: number, cols: string[]) => T): T[] {
  const rows: T[] = [];
  for (const line of stdout.split("\n")) {
    const [rawIndex, ...cols] = line.split(",");
    const index = nonNegativeInt(rawIndex);
    if (index !== null && cols.length > 0) rows.push(parse(index, cols));
  }
  return rows;
}

function staticGpu(index: number, cols: string[]): NvidiaGpuStatic {
  const [uuid, bus, cap, total, powerMax, genMax, widthMax, driver, ...name] = cols;
  return {
    index, uuid: csvText(uuid), name: csvText(name.join(",")), pciBusId: csvText(bus),
    computeCapability: csvText(cap), memTotalMib: csvNumber(total), powerMaxLimitW: csvNumber(powerMax),
    pcieMaxGen: csvNumber(genMax), pcieMaxWidth: csvNumber(widthMax), driverVersion: csvText(driver),
  };
}

function dynamicGpu(index: number, cols: string[]): NvidiaGpuDynamic {
  const [used, gpuUtil, memUtil, temp, power, limit, gen, width, throttle] = cols;
  return {
    index, memUsedMib: csvNumber(used), gpuUtilPercent: csvNumber(gpuUtil), memUtilPercent: csvNumber(memUtil),
    tempC: csvNumber(temp), powerW: csvNumber(power), powerLimitW: csvNumber(limit),
    pcieGen: csvNumber(gen), pcieWidth: csvNumber(width), throttleReasons: csvText(throttle),
  };
}

export function parseNvidiaStaticCsv(stdout: string): NvidiaGpuStatic[] {
  return gpuRows(stdout, staticGpu);
}

export function parseNvidiaDynamicCsv(stdout: string): NvidiaGpuDynamic[] {
  return gpuRows(stdout, dynamicGpu);
}

/** 查询时把名称放最后，同时兼容从原始字段顺序导出的 CSV。 */
export function parseNvidiaDetailedCsv(stdout: string): NvidiaGpu[] {
  return gpuRows(stdout, (index, cols) => {
    const busId = /^[\da-f]{4,8}:[\da-f]{2}:[\da-f]{2}\.\d$/i;
    const nameFirst = !busId.test(cols[1]?.trim() ?? "") &&
      (busId.test(cols.at(-16)?.trim() ?? "") || /^\d+(?:\.\d+)+$/.test(cols.at(-1)?.trim() ?? ""));
    const ordered = nameFirst ? [cols[0], ...cols.slice(-16), cols.slice(1, -16).join(",")] : cols;
    const [uuid, bus, cap, used, total, gpuUtil, memUtil, temp, power, limit, powerMax,
      gen, genMax, width, widthMax, throttle, driver, ...name] = ordered;
    return {
      ...staticGpu(index, [uuid, bus, cap, total, powerMax, genMax, widthMax, driver, ...name]),
      ...dynamicGpu(index, [used, gpuUtil, memUtil, temp, power, limit, gen, width, throttle]),
    };
  });
}

export function parseNvidiaTopoMatrix(stdout: string): NvidiaTopology {
  const lines = stdout.trim().split("\n");
  const headers = lines.shift()?.trim().replace(/CPU Affinity|NUMA Affinity|GPU NUMA ID/g, (label) =>
    label.replaceAll(" ", "_"),
  ).split(/\s+/) ?? [];
  const gpuColumns = headers.flatMap((header, column) => {
    const match = /^GPU(\d+)$/.exec(header);
    return match ? [{ index: Number(match[1]), column }] : [];
  });
  const affinity = headers.indexOf("NUMA_Affinity");
  const numaId = headers.indexOf("GPU_NUMA_ID");
  const gpuNuma: NvidiaTopology["gpuNuma"] = {};
  const links = new Map<string, NvidiaTopology["links"][number]>();

  for (const line of lines) {
    const [label, ...cells] = line.trim().split(/\s+/);
    const match = /^GPU(\d+)$/.exec(label);
    if (!match) continue;
    const index = Number(match[1]);
    gpuNuma[index] = nonNegativeInt(cells[affinity]) ?? nonNegativeInt(cells[numaId]);
    for (const { index: peer, column } of gpuColumns) {
      const relation = csvText(cells[column]);
      if (index === peer || relation === null || relation === "X") continue;
      const gpuA = Math.min(index, peer);
      const gpuB = Math.max(index, peer);
      const key = `${gpuA}:${gpuB}`;
      if (!links.has(key)) links.set(key, { gpuA, gpuB, relation });
    }
  }

  const pairs = [...links.values()];
  return { links: pairs, gpuNuma, hasNvlink: pairs.some(({ relation }) => /^NV\d+$/.test(relation)) };
}

export function parseNvidiaComputeAppsCsv(stdout: string): NvidiaComputeApp[] {
  const apps: NvidiaComputeApp[] = [];
  for (const line of stdout.split("\n")) {
    const [uuid, rawPid, ...fields] = line.split(",");
    const gpuUuid = csvText(uuid);
    const pid = nonNegativeInt(rawPid);
    if (gpuUuid === null || pid === null || fields.length < 2) continue;
    const usedGpuMemoryMib = csvNumber(fields.pop());
    apps.push({ gpuUuid, pid, processName: csvText(fields.join(",")), usedGpuMemoryMib });
  }
  return apps;
}

export function parseProcCpuinfo(text: string): CpuInfo {
  const records = text.trim().split(/\r?\n\s*\r?\n/).map((section) => {
    const fields = new Map<string, string>();
    for (const line of section.split("\n")) {
      const colon = line.indexOf(":");
      if (colon >= 0) fields.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    return fields;
  });
  const firstValue = (key: string) => records.find((row) => row.has(key))?.get(key);
  const threads = records.filter((row) => nonNegativeInt(row.get("processor")) !== null);
  const sockets = new Set(threads.flatMap((row) => row.has("physical id") ? [row.get("physical id")] : []));
  const cores = new Set(threads.flatMap((row) => row.has("core id") ? [`${row.get("physical id") ?? "0"}:${row.get("core id")}`] : []));
  const coresPerSocket = new Map(threads.flatMap((row) => {
    const count = nonNegativeInt(row.get("cpu cores"));
    return count === null ? [] : [[row.get("physical id") ?? "0", count] as const];
  }));
  const flags = new Set(records.flatMap((row) => (row.get("flags") ?? row.get("features") ?? "").split(/\s+/).map((flag) => {
    if (flag === "asimd") return "neon";
    return flag.replace(/^avx512(vnni|bf16)$/, "avx512_$1");
  })));
  return {
    modelName: firstValue("model name") ?? firstValue("hardware") ?? firstValue("cpu") ?? null,
    vendor: firstValue("vendor_id") ?? firstValue("cpu implementer") ?? null,
    sockets: sockets.size || (coresPerSocket.size ? coresPerSocket.size : null),
    physicalCores: threads.length > 0 && threads.every((row) => row.has("core id"))
      ? cores.size
      : [...coresPerSocket.values()].reduce((sum, count) => sum + count, 0) || null,
    logicalThreads: threads.length || null,
    flags: ["avx2", "avx512f", "avx512_vnni", "avx512_bf16", "amx_tile", "neon", "sve"].filter((flag) => flags.has(flag)),
  };
}

export function parseProcMeminfo(text: string): MemoryInfo {
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s*(\d+)\s*(kB)?\s*$/.exec(line);
    if (match) values.set(match[1], Number(match[2]) * (match[3] ? 1024 : 1));
  }
  const get = (key: string) => values.get(key) ?? null;
  const freeBytes = get("MemFree");
  const totalBytes = get("MemTotal");
  const cachedBytes = get("Cached");
  const estimated = freeBytes === null ? null : Math.max(0, Math.min(totalBytes ?? Infinity,
    freeBytes + (get("Buffers") ?? 0) + (cachedBytes ?? 0) + (get("SReclaimable") ?? 0) - (get("Shmem") ?? 0),
  ));
  return {
    totalBytes, availableBytes: get("MemAvailable") ?? estimated, freeBytes, cachedBytes,
    swapTotalBytes: get("SwapTotal"), swapFreeBytes: get("SwapFree"),
    hugePagesTotal: get("HugePages_Total"), hugePagesFree: get("HugePages_Free"),
    hugePageSizeBytes: get("Hugepagesize"),
  };
}

export function parseMountFsType(mountsText: string, targetPath: string): { fsType: string; device: string } | null {
  const target = posix.normalize(targetPath).replace(/\/$/, "") || "/";
  const unescape = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  let best: { fsType: string; device: string } | null = null;
  let bestLength = 0;
  for (const line of mountsText.split("\n")) {
    const [device, mount, fsType] = line.trim().split(/\s+/);
    if (!mount || !fsType) continue;
    const dir = unescape(mount).replace(/\/$/, "") || "/";
    if (dir.length >= bestLength && (dir === "/" || target === dir || target.startsWith(`${dir}/`))) {
      bestLength = dir.length;
      best = { fsType, device: unescape(device) };
    }
  }
  return best;
}

export function computeHardwareFingerprint(profile: {
  gpus: readonly Pick<NvidiaGpuStatic, "name">[];
  cpu: Pick<CpuInfo, "modelName">;
  memory: Pick<MemoryInfo, "totalBytes">;
}): string {
  const names = profile.gpus.map(({ name }) => name ?? "").sort();
  const identity = [names, profile.cpu.modelName, profile.memory.totalBytes];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}
