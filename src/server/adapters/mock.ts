import { randomBytes } from "node:crypto";
import type { PullFrame } from "../../core/pull-progress";
import type { ContainerMount, ContainerSpec, ContainerStatsSample, DockerAdapter, ImageInfo } from "./types";

/**
 * 内存 Mock 适配器（M0 Task 6；M0 全程不依赖真实 Docker）
 *
 * 语义对齐 docker CLI（bash 前身同款用法）：
 * - start ≈ docker run -d：同名容器先移除旧实例（recreate）；id 形如
 *   "mock-" + 12 位随机 hex（贴近 docker 的 64 位 hex id 的短形态）
 * - stop ≈ docker rm（bash 前身用 docker run -d --rm，容器一旦停止即消失）：
 *   stop 后 status 返回 null 而非 "exited"——容器已被移除，不再是任何状态；
 *   幂等，对不存在的容器不抛错（等价 docker rm 的 || true 容错用法）
 * - logs ≈ docker logs [--tail N]：返回伪造的 llama.cpp 风格日志行；
 *   容器已 rm 则日志随之消失，返回空串
 * - stats ≈ docker stats --no-stream：时间驱动的确定性伪值（M3 Task 2，
 *   正弦 cpu / 递增 mem，见 stats 实现处注释）
 */

/** mock 内部记录的容器 */
interface MockContainer {
  id: string;
  spec: ContainerSpec;
  startedAt: string;
  logs: string[];
  /** followLogs 的自定义行序列（setLogScript 注入）；播完后静默 */
  script: string[] | null;
}

/**
 * Mock 专属内省接口：暴露内部记录的 spec，供测试/调试查询 labels 等信息。
 * 仅 mock 提供，DockerAdapter 接口不包含它（真实 dockerode 也查不到 spec）。
 */
export interface MockDockerAdapter extends DockerAdapter {
  specOf(name: string): ContainerSpec | null;
  /**
   * 注入 followLogs 要推送的自定义行序列（测试辅助）：按序每 tick 推一行，
   * 播完后静默（不回落到伪造行，保证断言确定性）。清空传 []。
   */
  setLogScript(name: string, lines: string[]): void;
  /**
   * 模拟容器异常消失（测试辅助）：不经面板 stop，直接从容器表移除——
   * 用于「迟退」场景（启动成功后进程崩溃，M4 真机发现）。
   */
  crash(name: string): void;
  /**
   * 注入指定容器（按名或按 id）的挂载表（测试辅助）：selfMounts 的自动发现
   * 查的是"面板自身容器"，与上面 start() 记录的 llama-server 容器表是两个
   * 概念，因此单独一张 map 存；未注入过的 id 一律当"容器不存在"处理。
   */
  setMounts(nameOrId: string, mounts: ContainerMount[]): void;
}

/** 伪造 llama.cpp 风格日志：每行 "ISO 时间戳 llama-server: 消息" */
function fakeLogLines(spec: ContainerSpec): string[] {
  const messages = [
    `build: llama.cpp mock build for ${spec.image}`,
    `system info: threads | AVX | CUDA (mock device for ${spec.gpu})`,
    `loading model for container '${spec.name}'`,
    "llama_model_loader: loaded meta data (mock)",
    // UX P0 Task 8：模拟真实加载序列（分片 + 点阵 + 后段），供进度解析器消费
    "llama_model_loader: loading model part 1/1",
    ".......................................... done",
    "llama_model_load_from_file_impl: using device CUDA0 (mock)",
    "load_tensors: offloaded 51/51 layers to GPU (mock)",
    `kv self size: cache-type-k/v applied (mock)`,
    `listen: listening on 0.0.0.0:${spec.containerPort}`,
    "main: server is ready to handle requests",
  ];
  const t0 = Date.now() - messages.length * 100;
  return messages.map((message, i) => `${new Date(t0 + i * 100).toISOString()} llama-server: ${message}`);
}

/** 生成容器 id："mock-" + 12 位随机 hex */
function mockId(): string {
  return `mock-${randomBytes(6).toString("hex")}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** followStats 的推送节拍：贴近真机 `docker stats --stream` 实测的 ~1s 帧间隔 */
const MOCK_FOLLOW_STATS_INTERVAL_MS = 1_000;

/**
 * 时间驱动的确定性伪值（stats()/followStats() 共用同一份公式，避免两处漂移）：
 * cpu 以 10s 周期正弦摆动 0-100、mem 每运行 1s 递增 4MiB（基数 256MiB）、
 * 网络按 elapsed 线性增长；cpuCount 固定 8（mock 场景不关心真实核数）。
 */
function computeMockStats(container: MockContainer, ts: number): ContainerStatsSample {
  const elapsed = Math.max(0, ts - Date.parse(container.startedAt));
  return {
    cpuPercent: 50 + 50 * Math.sin((2 * Math.PI * elapsed) / 10_000),
    cpuCount: 8,
    memBytes: 256 * 1024 * 1024 + Math.floor(elapsed / 1_000) * 4 * 1024 * 1024,
    memLimitBytes: 8 * 1024 * 1024 * 1024,
    netRxBytes: elapsed * 2_048,
    netTxBytes: elapsed * 1_024,
    ts,
  };
}

/**
 * 拉取进度的三帧模拟（Pulling fs layer → Downloading 50% → Download complete，
 * 共约 300ms），供 Mac 无 real docker 时也能走通 U14 的 SSE 进度条 UI。
 */
const MOCK_PULL_FRAMES: PullFrame[] = [
  { status: "Pulling fs layer", id: "mocklayer1" },
  { status: "Downloading", id: "mocklayer1", progressDetail: { current: 50, total: 100 } },
  { status: "Download complete", id: "mocklayer1", progressDetail: { current: 100, total: 100 } },
];

/** mock 固定给拉取成功的镜像一个体积（供 listImages 展示，无需真的算真实大小） */
const MOCK_IMAGE_SIZE_BYTES = 1_000_000_000;

export function createMockDockerAdapter(): MockDockerAdapter {
  const containers = new Map<string, MockContainer>();
  const mounts = new Map<string, ContainerMount[]>();
  /** 拉取成功登记的本地镜像（M5 镜像管理，key = pullImage 收到的 image 字符串） */
  const images = new Map<string, ImageInfo>();

  function get(nameOrId: string): MockContainer | undefined {
    return containers.get(nameOrId) ?? [...containers.values()].find(({ id }) => id === nameOrId);
  }

  return {
    crash(name: string): void {
      containers.delete(name);
    },

    setMounts(nameOrId, list) {
      mounts.set(nameOrId, list);
    },

    async inspectMounts(nameOrId) {
      return mounts.get(nameOrId) ?? null;
    },

    async runOneShot() {
      return { exitCode: 0, stdout: '[{"mock":true}]', stderr: "", timedOut: false };
    },

    async start(spec, hooks) {
      // 启动阶段回调（启动中状态上报）：mock 不做真实拉取，只有 "creating" 一站——
      // 容器对象即将写入前回调，语义对齐 dockerode 的"容器创建成功、start() 之前"。
      // 回调抛错必须吞掉（见 StartHooks 注释），不能连累 mock 自身的启动流程。
      try {
        hooks?.onStage?.("creating");
      } catch {
        // 故意忽略
      }
      // recreate：同名容器先移除旧实例（docker run --name 冲突时的既有约定）
      containers.delete(spec.name);
      const container: MockContainer = {
        id: mockId(),
        spec,
        startedAt: new Date().toISOString(),
        logs: fakeLogLines(spec),
        script: null,
      };
      containers.set(spec.name, container);
      return { id: container.id };
    },

    async stop(name) {
      // docker rm 语义：直接删除记录；不存在时静默（幂等）
      containers.delete(name);
    },

    async status(name) {
      const container = get(name);
      if (!container) return null;
      // mock 容器只会 running（stop 即 rm，不存在 exited 中间态）
      return {
        name: container.spec.name,
        id: container.id,
        state: "running",
        startedAt: container.startedAt,
        labels: container.spec.labels,
        args: container.spec.args,
        gpu: container.spec.gpu,
      };
    },

    async isRunning(name) {
      return get(name) !== undefined;
    },

    async list(filter) {
      const label = filter?.label;
      let matched = [...containers.values()];
      if (label !== undefined && label !== "") {
        // docker --filter label=key=value 语义：精确匹配；无 "=" 时匹配"存在该 key"
        const eq = label.indexOf("=");
        matched = matched.filter((c) =>
          eq === -1 ? label in c.spec.labels : c.spec.labels[label.slice(0, eq)] === label.slice(eq + 1),
        );
      }
      // mock 容器只会 running；与 status 同形态返回（含 labels）
      return matched.map((c) => ({
        name: c.spec.name,
        id: c.id,
        state: "running" as const,
        startedAt: c.startedAt,
        labels: c.spec.labels,
      }));
    },

    async logs(name, tail) {
      const container = get(name);
      if (!container) return "";
      const lines =
        tail === undefined ? container.logs : container.logs.slice(Math.max(0, container.logs.length - tail));
      return lines.join("\n");
    },

    async stats(name) {
      const container = get(name);
      // 未创建 / 已 stop（=已 rm）→ null（对齐"容器不存在"语义）
      if (!container) return null;
      return computeMockStats(container, Date.now());
    },

    async followLogs(name, onLine) {
      // 容器不存在（未创建/已 rm）→ 静默空句柄：对齐 logs 的"日志随容器消失"语义
      if (!get(name)) {
        return { stop: async () => undefined };
      }
      let stopped = false;
      let n = 0;
      const timer = setInterval(() => {
        if (stopped) return;
        // 容器在 follow 期间被 stop（=rm）：日志随容器消失，自动收摊
        const container = get(name);
        if (!container) {
          clearInterval(timer);
          return;
        }
        if (container.script !== null) {
          // 自定义脚本：按序各推一次，播完静默（确定性）
          if (n < container.script.length) onLine(container.script[n++]!);
          return;
        }
        n += 1;
        onLine(`${new Date().toISOString()} llama-server: msg #${n}`);
      }, 200);
      return {
        stop: async () => {
          stopped = true;
          clearInterval(timer);
        },
      };
    },

    async followStats(name, onSample) {
      // 容器不存在 → 静默空句柄：对齐 followLogs 的"跟随对象不存在"语义
      if (!get(name)) {
        return { stop: async () => undefined };
      }
      let stopped = false;
      const timer = setInterval(() => {
        if (stopped) return;
        // follow 期间容器被 stop（=rm）：秒级流随容器消失，自动收摊
        const container = get(name);
        if (!container) {
          clearInterval(timer);
          return;
        }
        onSample(computeMockStats(container, Date.now()));
      }, MOCK_FOLLOW_STATS_INTERVAL_MS);
      return {
        stop: async () => {
          stopped = true;
          clearInterval(timer);
        },
      };
    },

    async pullImage(image, onProgress, signal) {
      // 镜像名含 "fail"：模拟拉取失败（前端错误态验证用，见文件头 U14 注释）
      if (image.includes("fail")) {
        await sleep(100);
        throw new Error(`镜像拉取失败（mock）: ${image}`);
      }
      for (const frame of MOCK_PULL_FRAMES) {
        // 中止检查放在每帧 sleep 之前：已中止则不再推进度、不登记镜像（§5.5 mock 侧行为）
        if (signal?.aborted) throw new Error(`拉取已中止（mock）: ${image}`);
        await sleep(100);
        onProgress?.(frame);
      }
      if (signal?.aborted) throw new Error(`拉取已中止（mock）: ${image}`);
      // 拉取成功登记为本地镜像，供 listImages/removeImage 消费（真实 dockerode
      // 侧这一步由 docker daemon 完成，mock 需要自己维护这份状态）
      images.set(image, {
        id: `sha256:mock${randomBytes(16).toString("hex")}`,
        tags: [image],
        size: MOCK_IMAGE_SIZE_BYTES,
        created: new Date().toISOString(),
      });
    },

    async listImages() {
      return [...images.values()].map((img) => ({ ...img, tags: [...img.tags] }));
    },

    async removeImage(ref, force = false) {
      const entry = [...images.entries()].find(
        ([, img]) => img.id === ref || img.tags.includes(ref),
      );
      if (!entry) throw new Error(`镜像不存在: ${ref}`);
      const [key, img] = entry;

      // 守卫对齐真实 docker：被运行中容器占用时拒绝删除（非 force）
      const inUse = [...containers.values()].some((c) => img.tags.includes(c.spec.image));
      if (inUse && !force) {
        throw new Error(`镜像正被运行中容器使用，无法删除（mock）: ${ref}`);
      }
      images.delete(key);
    },

    specOf(name) {
      return get(name)?.spec ?? null;
    },

    setLogScript(name, lines) {
      const container = get(name);
      if (container) container.script = lines;
    },
  };
}
