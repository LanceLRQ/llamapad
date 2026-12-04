# 调优决策表

每次实验选一个主要变量。保持权重及量化、镜像、提示词规模、生成长度和并发一致。先用 `llama_options_search` 核对扩展参数名，再检查实际镜像的启动日志和压测结果。

| 观测条件 | 优先试验 | 对比指标 |
| --- | --- | --- |
| 单卡显存紧张 | 先检查 `ctx_size` 能否贴近真实负载。尝试开启 `flash_attention: "on"`，再逐步降低 `cache_type_k` 和 `cache_type_v` 的精度。确认镜像和模型支持目标 KV 类型。 | KV cache 和峰值显存、上下文容量、首 token 延迟、输出质量 |
| 多卡有 NVLink | 从 `split_mode: "layer"` 建基线，在支持相应后端的镜像上试 `tensor`。按各卡可用显存调 `tensor_split`，比例按容器内卡序填写。 | 分卡显存、prefill、decode、首 token 延迟 |
| 多卡经 PCIe | 先试较少跨卡同步的 `layer`，按可用显存调 `tensor_split`。可装入单卡时加入单卡对照，避免跨卡传输拖慢低并发。 | 分卡显存、卡间带宽、低并发延迟和整体吞吐 |
| MoE 专家权重占用过高 | 根据 GGUF 专家数和镜像日志识别实际专家张量。用 `serverPatch.extra.override_tensor` 对应的 `-ot` 指定专家张量 CPU 缓冲区，先卸载少量层。镜像支持时也可单独试 `n_cpu_moe`。 | GPU 释放量、CPU RAM 与带宽、生成速度、是否触发 swap |
| 权重支持 MTP | 确认权重有内置 MTP 层，或关联了匹配的 `draft_file`。以 `spec_type: "none"` 作对照，试 `spec_type: "draft-mtp"`，分别测小的 `spec_draft_n_max`（如 1、2、4）。 | 起草接受率、生成吞吐、首 token 延迟、draft 额外显存 |
| 并发上升导致排队或 OOM | 先对照请求并发和 `serverPatch.extra.parallel` 槽位。按目标并发逐步调整 `batch_size`、`ubatch_size`，保留 `ubatch_size ≤ batch_size`。检查每槽可用上下文和实际 KV 分配。 | 并发吞吐、p95 首 token 延迟、每槽上下文、OOM 和错误率 |

`dryRun` 的显存结果用于筛选方案。多卡切分、MoE 卸载、工作缓冲、量化后端和并发下的实际分配以启动日志和指标为准。若 `model_inspect` 显示 `configStale`，先明确压测对应的是当前进程加载的配置，保存后的配置需重启才会生效。

`llama_bench` 独立启动容器，可能与正在运行的模型争用同一张卡。生产服务上的前后对比优先选 `http_probe`，并控制请求并发与轮数。
