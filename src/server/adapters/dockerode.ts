import { addAbortSignal, PassThrough, Readable } from "node:stream";
import { text as readStreamText } from "node:stream/consumers";
import type dockerode from "dockerode";
import Docker from "dockerode";
import { LineSplitter } from "../../core/line-splitter";
import type { PullFrame } from "../../core/pull-progress";
import { buildContainerEnv } from "../../lib/gpu-visibility";
import type { DockerHardwareInfo } from "../hardwareProbe";
import { buildCreateOptions, deviceRequests } from "./docker-options";
import type {
  ContainerMount,
  ContainerSpec,
  ContainerStatsSample,
  DockerAdapter,
  ImageInfo,
  StartHooks,
} from "./types";

/**
 * dockerode 真实适配器（M1 Task 5）
 *
 * socket 默认 /var/run/docker.sock，可用环境变量 PANEL_DOCKER_SOCKET 覆盖
 * （显式参数 > 环境变量 > 默认）；dockerode 连接是惰性的——构造不发 IO，
 * 首次调用才触碰 daemon。
 *
 * GPU 三形态（"all"/"none"/"device=N"）经 buildCreateOptions 映射为
 * DeviceRequests（docker-options.test.ts 单测锚定）；Mac Docker Desktop
 * 不支持 --gpus，集成测试只用 gpu:"none"，GPU 真机验证留 M4。
 *
 * start 的关键点是"启动即退"检测：buildCreateOptions 设了 AutoRemove:true
 * （--rm 语义），容器一退出 daemon 即移除、日志随容器消失——logs API 对
 * dead/移除中的容器直接回 409/404，瞬时退出的容器根本来不及查日志。
 * 所以采用 `docker run` 同款做法：created 状态先 attach 挂流（hijack +
 * demuxStream 拆复用），再 start；之后轮询 inspect（每 2s 共 5 次）判死，
 * 无论抓到 exited 还是容器已被移除（404），错误消息里都带着 attach 流
 * 先收到的尾部日志。
 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** dockerode 错误的 HTTP 状态码（modem 抛的错带 statusCode，如 404/409） */
function statusCodeOf(err: unknown): number | undefined {
  return typeof err === "object" && err !== null && "statusCode" in err
    ? (err as { statusCode?: number }).statusCode
    : undefined;
}

/** err 是否为指定 HTTP 状态码（如 404 镜像/容器不存在、409 冲突） */
function isStatus(err: unknown, code: number): boolean {
  return statusCodeOf(err) === code;
}

/** followLogs 的 logs API 选项：≈ docker logs -f --tail 100（attach 先补尾部再实时）。
 *  返回类型带字面量 follow:true——dockerode 重载据此把 Promise 解析为流而非 Buffer */
export function buildFollowLogOptions(): dockerode.ContainerLogsOptions & { follow: true } {
  return { follow: true, stdout: true, stderr: true, tail: 100 };
}

/** followLogs 的句柄：stop 幂等，重复调用直接返回 */
export interface FollowLogsHandle {
  stop(): Promise<void>;
}

/** 空转句柄：容器不存在（404）时的静默返回——stop 无操作（对齐 mock 语义） */
function idleFollowHandle(): FollowLogsHandle {
  return { stop: async () => undefined };
}

/** 取文本末尾 n 行（去掉行尾空行），作为错误消息里的日志摘要 */
function tailLines(text: string, n: number): string {
  const lines = text.replace(/\r/g, "").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n).join("\n");
}

/**
 * docker stats 单帧 JSON → ContainerStatsSample（纯函数，公式单测锚定）。
 * CPU% = (cpuΔ / systemΔ) × online_cpus × 100 —— docker stats CLI 同款公式：
 * cpuΔ = cpu_stats.cpu_usage.total_usage - precpu_stats.cpu_usage.total_usage，
 * systemΔ = cpu_stats.system_cpu_usage - precpu_stats.system_cpu_usage；
 * systemΔ ≤ 0（首帧无 precpu / 时钟异常）或 cpuΔ < 0（计数器回绕）→ 0，
 * 结果 clamp 到 0 ~ onlineCpus×100（物理上界，只防 systemΔ 抖动算出天文数字，
 * 不再硬编 400——16 核满载就该显示 1600，否则「打满」和「用了 4 核」在面板上
 * 是同一个数字）；online_cpus 缺省（0，旧 daemon）时回退 percpu_usage 数量。
 * 内存取 memory_stats.usage / limit（usage 缺失 → 0）；网络把 networks
 * 各接口的 rx_bytes / tx_bytes 求和（host network 无 networks → 0）。
 */
export function containerStatsToSample(
  frame: dockerode.ContainerStats,
  ts: number,
): ContainerStatsSample {
  const cpuDelta = frame.cpu_stats.cpu_usage.total_usage - frame.precpu_stats.cpu_usage.total_usage;
  const systemDelta = frame.cpu_stats.system_cpu_usage - frame.precpu_stats.system_cpu_usage;
  // 类型上 percpu_usage 必有，但 cgroup v2 下 daemon 可能不回填——按可缺省防御
  const percpu = frame.cpu_stats.cpu_usage.percpu_usage as number[] | undefined;
  const onlineCpus = frame.cpu_stats.online_cpus || percpu?.length || 1;

  let cpuPercent =
    systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * onlineCpus * 100 : 0;
  cpuPercent = Math.min(onlineCpus * 100, Math.max(0, cpuPercent));

  let netRxBytes = 0;
  let netTxBytes = 0;
  for (const iface of Object.values(frame.networks ?? {})) {
    netRxBytes += iface?.rx_bytes ?? 0;
    netTxBytes += iface?.tx_bytes ?? 0;
  }

  return {
    cpuPercent,
    cpuCount: onlineCpus,
    memBytes: frame.memory_stats?.usage ?? 0,
    memLimitBytes: frame.memory_stats?.limit ?? 0,
    netRxBytes,
    netTxBytes,
    ts,
  };
}

/**
 * docker inspect 的 Mounts 字段 → ContainerMount[]（纯函数，字段名大小写差异
 * 由 dockerode.test.ts 锚定：dockerode 的字段是 Type/Source/Destination，
 * 面板对外统一小写字段名）。Mounts 类型上必有，但仍防御性按空数组处理
 * （同 containerStatsToSample 里 percpu_usage 的取舍——类型契约不担保运行时）。
 */
export function mapContainerMounts(
  mounts: dockerode.ContainerInspectInfo["Mounts"] | undefined,
): ContainerMount[] {
  return (mounts ?? []).map((m) => ({
    type: m.Type,
    source: m.Source,
    destination: m.Destination,
  }));
}

interface Demuxed {
  stdout: string;
  stderr: string;
}

/**
 * 用 modem.demuxStream 拆 docker 复用流（8 字节帧头：[流类型,0,0,0,长度BE32]），
 * stdout/stderr 各收进一个 PassThrough 后合并收集。
 * 永不 reject：流 end/close/error 或 settleMs 超时都视为收完（保留已收数据）。
 * 最后等一个 setImmediate，让 PassThrough 队列里最后的 data 事件派发完。
 */
function demuxToString(docker: Docker, stream: NodeJS.ReadableStream, settleMs?: number): Promise<Demuxed> {
  const out = new PassThrough();
  const errOut = new PassThrough();
  let stdout = "";
  let stderr = "";
  out.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  errOut.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  return new Promise<Demuxed>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve({ stdout, stderr });
    };
    const timer = settleMs === undefined ? undefined : setTimeout(done, settleMs);
    stream.once("end", done);
    stream.once("close", done);
    stream.once("error", done);
    docker.modem.demuxStream(stream, out, errOut);
  }).then(async (result) => {
    await new Promise((resolve) => setImmediate(resolve));
    return result;
  });
}

/** start() 期间跟随收集的尾部日志：容器退出/移除后仍能给出已收到的输出 */
interface LogCapture {
  /** 等流结束（或超时）后返回合并文本（stdout + stderr） */
  text(): Promise<string>;
  /** 丢弃捕获（启动成功路径：销毁 follow 流，释放连接） */
  stop(): void;
}

/**
 * 真实 dockerode 适配器：DockerAdapter 之外暴露 kind（区分 mock/real 的
 * 运行时标记）与 socketPath（内省用），isDockerodeAdapter 做类型守卫。
 */
export interface DockerodeAdapter extends DockerAdapter {
  readonly kind: "dockerode";
  readonly socketPath: string;
  hardwareInfo(): Promise<DockerHardwareInfo>;
}

/** 类型守卫：区分真实 dockerode 适配器与 mock（mock 无 kind 标记） */
export function isDockerodeAdapter(adapter: DockerAdapter): adapter is DockerodeAdapter {
  return (adapter as DockerodeAdapter).kind === "dockerode";
}

/** socket 解析：显式参数 > PANEL_DOCKER_SOCKET > /var/run/docker.sock */
function resolveSocketPath(explicit?: string): string {
  return explicit ?? process.env.PANEL_DOCKER_SOCKET ?? "/var/run/docker.sock";
}

export function createDockerodeAdapter(socketPath?: string): DockerodeAdapter {
  const resolved = resolveSocketPath(socketPath);
  const docker = new Docker({ socketPath: resolved });
  const reasoningSupport = new Map<string, boolean>();

  /** inspect 容器；404（不存在/已移除）返回 null，其余错误上抛 */
  async function inspectOrNull(name: string): Promise<dockerode.ContainerInspectInfo | null> {
    try {
      return await docker.getContainer(name).inspect();
    } catch (err) {
      if (isStatus(err, 404)) return null;
      throw err;
    }
  }

  /** 强制移除同名旧实例（docker rm -f = kill + rm，recreate 语义）；404 静默 */
  async function removeIfExists(name: string): Promise<void> {
    try {
      await docker.getContainer(name).remove({ force: true });
    } catch (err) {
      if (!isStatus(err, 404)) throw err;
    }
  }

  /**
   * docker pull + followProgress 等待分层拉取完成（任一层失败即 reject）。
   * onProgress 原样透传 followProgress 的逐帧回调（U14 起接口公开，供
   * SSE 进度条消费）；createWithAutoPull 内部调用不传 onProgress，行为不变。
   *
   * signal 中止支持（§5.5）：销毁 docker.pull() 返回的读流，
   * 让 followProgress 的解析尽快因流关闭而结束（大概率触发 err 分支 reject）。
   * 如实告知边界：这只保证面板这端立刻停止等待，daemon 端是否真正停止
   * 下载不保证——Docker Engine API 没有对应的"取消 pull"端点。
   */
  async function pullImage(
    image: string,
    onProgress?: (frame: PullFrame) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const stream = signal ? await docker.pull(image, { abortSignal: signal }) : await docker.pull(image);
    const destroy = () => (stream as { destroy?: (err?: Error) => void }).destroy?.(new Error("拉取已中止"));
    if (signal?.aborted) destroy();
    const onAbort = () => destroy();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        docker.modem.followProgress(
          stream,
          (err) => (err ? reject(err) : resolve()),
          onProgress ? (event) => onProgress(event as PullFrame) : undefined,
        );
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 启动阶段回调：吞掉抛错（见 StartHooks 注释），不影响真正的启动流程。
   * hooks 未传（旧调用方 / 未升级的调用方）时是无操作。
   */
  function notifyStage(hooks: StartHooks | undefined, stage: "pulling" | "creating"): void {
    try {
      hooks?.onStage?.(stage);
    } catch {
      // 故意忽略：这只是给面板 runtime.ts 的展示态回调，不该连累容器启停
    }
  }

  /**
   * 创建容器；404（镜像不存在）时先 pull 再重试一次。
   * onStage 时机：404 → pullImage 之前回调 "pulling"；容器创建成功（两条路径：
   * 一次成功 / 404 拉取后重试成功）之后统一回调 "creating"，此时容器对象已
   * 拿到但还没 start()。
   */
  async function createWithAutoPull(spec: ContainerSpec, hooks?: StartHooks): Promise<dockerode.Container> {
    let container: dockerode.Container;
    try {
      container = await docker.createContainer(await createOptionsForImage(spec));
    } catch (err) {
      if (!isStatus(err, 404)) throw err;
      notifyStage(hooks, "pulling");
      await pullImage(spec.image);
      container = await docker.createContainer(await createOptionsForImage(spec));
    }
    notifyStage(hooks, "creating");
    return container;
  }

  /**
   * created 状态先 attach 挂流（docker run 语义：attach → start）。
   * 必须在 start 前挂：容器退出并被 AutoRemove 移除后 logs API 回
   * 409（dead/marked for removal）或 404，瞬时退出的容器日志只有
   * 提前挂好的 attach 流才收得到。不 await 收完，随轮询结果再取。
   */
  async function openAttachCapture(container: dockerode.Container): Promise<LogCapture> {
    const stream = await container.attach({ stream: true, stdout: true, stderr: true, hijack: true });
    const collected = demuxToString(docker, stream, 5_000);
    return {
      text: async () => {
        const { stdout, stderr } = await collected;
        return stdout + stderr;
      },
      stop: () => {
        // hijack attach 返回 net.Socket（类型上只有 ReadWriteStream），鸭子类型调用 destroy
        (stream as { destroy?: () => void }).destroy?.();
      },
    };
  }

  async function createOptionsForImage(spec: ContainerSpec): Promise<dockerode.ContainerCreateOptions> {
    const options = buildCreateOptions(spec);
    if (spec.nativeReasoningArgs === undefined) return options;
    try {
      const { Id: imageId } = await docker.getImage(spec.image).inspect();
      const key = JSON.stringify([imageId, spec.entrypoint]);
      let native = reasoningSupport.get(key);
      if (native === undefined) {
        native = await probeNativeReasoning(imageId, options);
        if (native !== undefined) reasoningSupport.set(key, native);
      }
      return { ...options, Image: imageId, Cmd: native ? spec.nativeReasoningArgs : spec.args };
    } catch {
      // 镜像尚未拉取或探测不可用时保留原参数，交给正常的创建/拉取路径处理。
      return options;
    }
  }

  async function probeNativeReasoning(
    image: string,
    options: dockerode.ContainerCreateOptions,
  ): Promise<boolean | undefined> {
    // CUDA 镜像可能需要驱动才能执行二进制。探测沿用 GPU 选择，不挂载模型或端口。
    const probe = await docker.createContainer({
      Image: image,
      Entrypoint: options.Entrypoint,
      Cmd: ["--help"],
      HostConfig: { NetworkMode: "none", DeviceRequests: options.HostConfig?.DeviceRequests },
    });
    let capture: LogCapture | undefined;
    try {
      capture = await openAttachCapture(probe);
      await probe.start();
      const help = await capture.text();
      if (!help.trim()) return undefined;
      return /^[ \t]*(?:-rea,[ \t]*)?--reasoning[ \t]+\[on\|off\|auto\]/m.test(help);
    } finally {
      capture?.stop();
      await probe.remove({ force: true }).catch(() => undefined);
    }
  }

  return {
    kind: "dockerode",
    socketPath: resolved,

    async hardwareInfo() {
      const info = await docker.info();
      return {
        serverVersion: info.ServerVersion, operatingSystem: info.OperatingSystem, architecture: info.Architecture,
        kernelVersion: info.KernelVersion, defaultRuntime: info.DefaultRuntime,
        runtimes: Object.keys(info.Runtimes ?? {}).sort(),
      };
    },

    async runOneShot(spec) {
      const timeout = AbortSignal.timeout(spec.timeoutMs);
      const controller = new AbortController();
      const signal = AbortSignal.any([timeout, controller.signal]);
      const create = () => docker.createContainer({
        Image: spec.image,
        Entrypoint: ["llama-bench"],
        Cmd: spec.args,
        Env: buildContainerEnv(["PATH=/app:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], spec.gpu),
        Healthcheck: { Test: ["NONE"] },
        Tty: false,
        HostConfig: {
          AutoRemove: true,
          Mounts: [{ Type: "bind", Source: spec.modelsHostPath, Target: "/models", ReadOnly: true }],
          DeviceRequests: deviceRequests(spec.gpu),
          NetworkMode: "none",
        },
        abortSignal: signal,
      });
      let container: dockerode.Container | undefined;
      let capture: Promise<Demuxed> | undefined;
      let completed = false;
      try {
        container = await create().catch(async (error: unknown) => {
          if (!isStatus(error, 404)) throw error;
          await pullImage(spec.image, undefined, signal);
          return create();
        });
        const job = container;
        const attached = await job.attach({ stream: true, stdout: true, stderr: true, hijack: true, abortSignal: signal });
        if (!(attached instanceof Readable)) throw new Error("Docker attach 未返回可读流");
        capture = demuxToString(docker, addAbortSignal(signal, attached));

        // /wait 先发响应头确认注册，再等 AutoRemove。普通 wait() 要等到响应体结束才返回。
        const status = await new Promise<Readable>((resolve, reject) => {
          job.modem.dial({
            path: `/containers/${job.id}/wait?`, method: "POST", options: { condition: "removed" },
            isStream: true, abortSignal: signal, statusCodes: { 200: true, 404: "no such container", 500: "server error" },
          }, (error: Error | null, stream: Readable) => error ? reject(error) : resolve(stream));
        });
        const [, rawExit, output] = await Promise.all([
          job.start({ abortSignal: signal }),
          readStreamText(addAbortSignal(signal, status)),
          capture,
        ]);
        const exit = JSON.parse(rawExit) as { StatusCode: number; Error?: { Message?: string } };
        if (exit.Error?.Message) throw new Error(exit.Error.Message);
        completed = true;
        return { ...output, exitCode: exit.StatusCode, timedOut: false };
      } catch (error) {
        if (!timeout.aborted) throw error;
        const output = await capture ?? { stdout: "", stderr: "" };
        return { ...output, exitCode: 137, timedOut: true };
      } finally {
        controller.abort();
        if (container && !completed) {
          await container.remove({ force: true }).catch((error: unknown) => {
            if (!isStatus(error, 404)) throw error;
          });
        }
      }
    },

    async start(spec, hooks) {
      // recreate 语义：同名旧实例先强制移除
      await removeIfExists(spec.name);
      const container = await createWithAutoPull(spec, hooks);
      const capture = await openAttachCapture(container);
      try {
        await container.start();

        // 启动即退检测：每 2s 轮询一次 inspect，共 5 次；全部在运行才算启动成功
        for (let poll = 0; poll < 5; poll++) {
          await sleep(2_000);
          let info: dockerode.ContainerInspectInfo;
          try {
            info = await container.inspect();
          } catch (err) {
            if (isStatus(err, 404)) {
              // AutoRemove 已把退出的容器移除：exit code 无从查询，摘要给出 attach 流收到的日志
              throw new Error(`容器启动即退出（容器已自动移除）: ${tailLines(await capture.text(), 30)}`);
            }
            throw err;
          }
          if (!info.State.Running || info.State.Status === "exited") {
            throw new Error(`容器启动即退出（exit ${info.State.ExitCode}）: ${tailLines(await capture.text(), 30)}`);
          }
        }
      } catch (err) {
        // 任何失败路径都销毁 attach 流（成功路径在下方 stop），避免连接泄漏
        capture.stop();
        throw err;
      }

      // 轮询全程在运行：启动成功，丢弃日志捕获（销毁 attach 流，释放连接）
      capture.stop();
      // 与 status().id 一致用 12 位短 id（docker CLI 惯例）；完整 64 位 id 调用方不需要
      return { id: container.id.slice(0, 12) };
    },

    async stop(name) {
      const container = docker.getContainer(name);
      try {
        await container.kill();
      } catch (err) {
        // 404：容器不存在（从未创建/已移除）→ 幂等返回
        if (isStatus(err, 404)) return;
        // 409：kill 的前置条件不满足——daemon 对 created/exited 容器回 409
        // ("container is not running")；确认其确已不在运行则视为已停止
        if (isStatus(err, 409)) {
          const info = await inspectOrNull(name);
          if (!info || !info.State.Running) return;
          throw err;
        }
        throw err;
      }
      // AutoRemove 的移除在 kill 之后异步完成：短暂等待容器消失，
      // 保证 stop 返回后 status() 立即为 null（最多 ~2s，超时则交由 daemon 收尾）
      for (let i = 0; i < 10 && (await inspectOrNull(name)) !== null; i++) {
        await sleep(200);
      }
    },

    async status(name) {
      const info = await inspectOrNull(name);
      if (!info) return null;
      const requested = info.HostConfig.DeviceRequests?.find((device) =>
        device.Capabilities?.some((group) => group.includes("gpu")),
      );
      return {
        name: info.Name.replace(/^\//, ""),
        id: info.Id.slice(0, 12),
        state: info.State.Running ? "running" : info.State.Status === "created" ? "created" : "exited",
        startedAt: info.State.StartedAt || null,
        labels: info.Config.Labels ?? {},
        args: info.Config.Cmd ?? [],
        gpu: requested?.DeviceIDs?.length ? `device=${requested.DeviceIDs.join(",")}` : requested ? "all" : "none",
      };
    },

    async isRunning(name) {
      return (await this.status(name))?.state === "running";
    },

    async inspectMounts(nameOrId): Promise<ContainerMount[] | null> {
      const info = await inspectOrNull(nameOrId);
      return info ? mapContainerMounts(info.Mounts) : null;
    },

    async logs(name, tail = 100) {
      let buffer: Buffer;
      try {
        // follow:false → dockerode 收完整响应体（复用帧原始 Buffer）
        buffer = await docker.getContainer(name).logs({ stdout: true, stderr: true, tail, follow: false });
      } catch (err) {
        // 与 mock 对齐：容器已移除 → 日志随之消失，返回空串
        if (isStatus(err, 404)) return "";
        throw err;
      }
      const { stdout, stderr } = await demuxToString(docker, Readable.from(buffer), 2_000);
      return stdout + stderr;
    },

    async stats(name) {
      let frame: dockerode.ContainerStats;
      try {
        // stream:false → dockerode 收单帧 JSON（≈ docker stats --no-stream，
        // precpu_stats 即帧内自带的上一采样点，CPU% 可直接算）
        frame = await docker.getContainer(name).stats({ stream: false });
      } catch (err) {
        // 容器不存在 / 已移除（AutoRemove 下 stop 即 404）→ null；
        // 本适配器管理的容器只有 running 与"已消失"两态，无 exited 中间态
        if (isStatus(err, 404)) return null;
        throw err;
      }
      return containerStatsToSample(frame, Date.now());
    },

    async followLogs(name, onLine): Promise<FollowLogsHandle> {
      let stream: NodeJS.ReadableStream;
      try {
        stream = await docker.getContainer(name).logs(buildFollowLogOptions());
      } catch (err) {
        // 容器不存在（未创建/已移除）→ 静默空句柄（对齐 mock：日志随容器消失）
        if (isStatus(err, 404)) return idleFollowHandle();
        throw err;
      }

      // 复用流拆包：stdout/stderr 各接一个行分割器（两路独立缓冲，
      // 互不把对方的半行拼进来），行级增量回调 onLine——不是收尾拼接
      const out = new PassThrough();
      const errOut = new PassThrough();
      const outLines = new LineSplitter(onLine);
      const errLines = new LineSplitter(onLine);
      out.on("data", (chunk: Buffer) => outLines.push(chunk));
      errOut.on("data", (chunk: Buffer) => errLines.push(chunk));
      docker.modem.demuxStream(stream, out, errOut);

      // cleanup：流自然 end / close / error 都视为收完——flush 残留尾行后放行 stop 的等待
      let settled = false;
      let release: () => void;
      const cleaned = new Promise<void>((resolve) => (release = resolve));
      const finish = () => {
        if (settled) return;
        settled = true;
        outLines.flush();
        errLines.flush();
        release();
      };
      stream.on("end", finish);
      stream.on("close", finish);
      stream.on("error", finish);

      let stopped = false;
      return {
        stop: async () => {
          if (stopped) return; // 幂等：重复 stop 直接返回
          stopped = true;
          // follow 返回的是 hijack 后的 net.Socket（类型上只有 ReadableStream），鸭子类型销毁
          (stream as { destroy?: () => void }).destroy?.();
          await cleaned; // 等 destroy 触发的 close/error 走完 cleanup
        },
      };
    },

    async followStats(name, onSample): Promise<FollowLogsHandle> {
      let stream: NodeJS.ReadableStream;
      try {
        // stream:true → dockerode 直接给原始可读流：docker stats 的流式响应
        // 是逐行 JSON（不像 logs/attach 那样要 demuxStream 拆复用），
        // 但 chunk 边界与 JSON 帧边界不对齐，仍需按行切分
        stream = await docker.getContainer(name).stats({ stream: true });
      } catch (err) {
        if (isStatus(err, 404)) return idleFollowHandle();
        throw err;
      }

      // 首帧 precpu_stats 为空、CPU% 算不出：跳过第一帧不产样本
      let isFirstFrame = true;
      const splitter = new LineSplitter((line) => {
        if (line.trim() === "") return;
        let frame: dockerode.ContainerStats;
        try {
          frame = JSON.parse(line);
        } catch {
          return; // 半帧噪声（理论上不该发生，仍防御性丢弃）
        }
        if (isFirstFrame) {
          isFirstFrame = false;
          return;
        }
        onSample(containerStatsToSample(frame, Date.now()));
      });
      stream.on("data", (chunk: Buffer) => splitter.push(chunk));

      // cleanup：与 followLogs 同款——end/close/error 都视为收完
      let settled = false;
      let release: () => void;
      const cleaned = new Promise<void>((resolve) => (release = resolve));
      const finish = () => {
        if (settled) return;
        settled = true;
        splitter.flush();
        release();
      };
      stream.on("end", finish);
      stream.on("close", finish);
      stream.on("error", finish);

      let stopped = false;
      return {
        stop: async () => {
          if (stopped) return; // 幂等
          stopped = true;
          (stream as { destroy?: () => void }).destroy?.();
          await cleaned;
        },
      };
    },

    async list(filter) {
      const infos = await docker.listContainers({
        all: false,
        filters: filter?.label ? { label: [filter.label] } : {},
      });
      return infos.map((info) => ({
        name: (info.Names[0] ?? "").replace(/^\//, ""),
        id: info.Id.slice(0, 12),
        // listContainers 只返回运行中容器（all:false），State 字段粗粒度，统一记 running
        state: "running" as const,
        // listContainers 不返回 State.StartedAt（那是 inspect 才有的字段），但它给了
        // Created（Unix 秒）。llamapad 的 start 与 restart 都是「先删旧容器再建新的」
        // （runtime.ts 的 restartModel = stopByName + startModel），容器不会被复用，
        // 所以创建时刻与启动时刻只差几百毫秒，对下游两个用途都够：modelsView 的
        // configStale 漂移比对、以及设置卡片的「模型已加载 N 秒」。
        // 早先这里置 null，导致 configStale 在真机恒为 false——mock 适配器却填了真实
        // 值，单测因此一直是绿的，两边口径分裂到真机才暴露。
        startedAt: new Date(info.Created * 1000).toISOString(),
        labels: info.Labels ?? {},
      }));
    },

    pullImage,

    async listImages(): Promise<ImageInfo[]> {
      const infos = await docker.listImages();
      return infos.map((info) => ({
        id: info.Id,
        // 未打 tag 的镜像（<none>:<none>）RepoTags 里会真实出现这个占位串，过滤掉
        tags: (info.RepoTags ?? []).filter((tag) => tag !== "<none>:<none>"),
        size: info.Size,
        created: new Date(info.Created * 1000).toISOString(),
      }));
    },

    async removeImage(ref: string, force = false): Promise<void> {
      // 404（镜像不存在）/ 409（被运行中容器占用）等错误原样上抛，不吞不转译（§5.4）
      await docker.getImage(ref).remove({ force });
    },
  };
}
