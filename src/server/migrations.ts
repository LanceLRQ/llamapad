// 迁移脚本数组：索引 i 即版本 i+1；已发布的历史条目绝不修改，只追加。
// 后续里程碑的新表（如 M2 download、M3 metrics）以新元素追加，不做条件分支。
export const MIGRATIONS: string[] = [
  // v1：M0 基础六表
  `
CREATE TABLE namespaces(
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE models(
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  namespace TEXT NOT NULL REFERENCES namespaces(name),
  gguf_file TEXT NOT NULL,
  mmproj_file TEXT,
  download TEXT,
  overrides TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE admins(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE api_tokens(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL
);
`,
  // v2：M2 下载系统三表（任务明细 / 历史归档 / HF Token）
  `
CREATE TABLE download_tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  repo TEXT, url TEXT,
  file TEXT NOT NULL,
  target_rel TEXT NOT NULL,
  shard_index INTEGER, shard_total INTEGER,
  expected_size INTEGER, sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE download_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_name TEXT NOT NULL,
  files TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  finished_at INTEGER NOT NULL);
CREATE TABLE hf_token(
  token TEXT PRIMARY KEY,
  note TEXT,
  created_at INTEGER NOT NULL);
`,
  // v3：M3 指标聚合桶（1min 与 15min 共表，granularity 区分：1=分钟桶，15=15分钟桶；
  // bucket_start 为秒级窗口整点；PK 保证同一指标同一窗口只有一行，配合 INSERT OR REPLACE 幂等）
  `
CREATE TABLE metrics_bucket(
  metric_id TEXT NOT NULL,
  granularity INTEGER NOT NULL,
  bucket_start INTEGER NOT NULL,
  min REAL NOT NULL,
  max REAL NOT NULL,
  avg REAL NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(metric_id, granularity, bucket_start));
`,
  // v4：M5 api_tokens 补 token_tail（明文尾 4 位，供列表对照；旧行为 NULL——
  // 库里只存 sha256，明文尾号无从逆推，属不可补的历史数据，列表以 "" 兜底）
  `
ALTER TABLE api_tokens ADD COLUMN token_tail TEXT;
`,
  // v5：UX P1 U15 下载完成自动启动——入队时按模型组打在任务行上的意图标记
  // （组内行同值；完成钩子读窗口内行的标记决定是否触发启动）
  `
ALTER TABLE download_tasks ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0;
`,
  // v6：UX P1 U16 后半——GGUF 元数据缓存。命中条件 = path + size + mtime 三者一致
  // （文件内容变了 mtime 必变），避免每次进编辑页都重新扫描一遍 KV 段。
  `
CREATE TABLE gguf_meta(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  arch TEXT,
  block_count INTEGER,
  context_length INTEGER,
  file_type INTEGER,
  parsed_at INTEGER NOT NULL
);
`,
  // v7：UX P1 U17 运行历史 + 显存 preflight——按次记录模型运行的起止时间、
  // tok/s 与显存峰值。峰值显存存净增量的两个原始读数（peak/baseline 分开存
  // 而非直接存差值）：整卡显存会被同机其它进程（如 comfyui）占用抬高，
  // 存原始值保留日后改口径重算的余地。ended_at IS NULL 表示运行中，
  // 同一模型同一时刻至多一行（多个模型可以同时各有一行，见 runs.getOpenRun）。
  `
CREATE TABLE runs(
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  model                TEXT NOT NULL,
  started_at           INTEGER NOT NULL,
  ended_at             INTEGER,
  end_reason           TEXT,
  avg_tokens_per_sec   REAL,
  peak_tokens_per_sec  REAL,
  peak_gpu_mem_mib     REAL,
  baseline_gpu_mem_mib REAL,
  gpu_mem_total_mib    REAL
);
CREATE INDEX idx_runs_model ON runs(model, started_at DESC);
`,
  // v8：文件元信息（设计 §3.2，docs/_internal/features/2026-08-28-文件管理与镜像管理-design.md）。
  // 一行 = 一个逻辑条目而非物理文件：单文件 path 为相对路径，分片组 path 为 glob
  // （与 gguf_file 存的形态字面一致）。主键用自增 id、path 仅唯一索引——path 与
  // 两份 sha256 都是可变属性而非身份，运维手动 mv/卷迁移导致的路径变化不应让
  // 记录彻底失联（与 gguf_meta 纯缓存的语义不同，此表存的是用户手填数据）。
  `
CREATE TABLE file_meta(
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  path          TEXT NOT NULL UNIQUE,
  is_group      INTEGER NOT NULL DEFAULT 0,
  probe_path    TEXT NOT NULL,
  size          INTEGER,
  mtime         INTEGER,
  sample_sha256 TEXT,
  full_sha256   TEXT,
  quant_label   TEXT,
  mark          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_file_meta_sample ON file_meta(sample_sha256);
CREATE INDEX idx_file_meta_full   ON file_meta(full_sha256);
`,
  // v9：仓库档案（设计 §4.1，docs/_internal/features/2026-08-30-仓库档案与下载解耦-design.md）。
  // 一行 = 一个 HF 仓库在某个 base 目录下的落地，落盘目录恒为 base_dir/repo，
  // 目录内另有 .llamapad-repo 标记文件作为第二真源（整目录被手动搬走后仍可认领）。
  // 不设 source 列：URL 直链不建档案，档案恒为 HF；不设 display_name：直接显示 repo。
  // UNIQUE(base_dir, repo) 允许同一仓库在不同 base 各有一份，新建时由 probe 提示复用。
  `
CREATE TABLE model_repos(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo       TEXT NOT NULL,
  base_dir   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(base_dir, repo)
);
ALTER TABLE download_tasks ADD COLUMN repo_id INTEGER;
`,
  // v10：下载表重建（设计 §4.3）。model_name 这个分组键换成 batch_id + repo_id：
  // 「一批下载」才是归档与展示的单元，而模型配置在下载时可能压根还不存在。
  // 用户已授权清空历史数据（D22），故直接 DROP + CREATE 不搬数据 —— 面板本来
  // 就有「清除历史」按钮做同样的事，这里不引入新的破坏性语义。
  // auto_start 列随重建消失：下载完只有文件、还没有配置，无从启动（D5）。
  `
DROP TABLE download_tasks;
CREATE TABLE download_tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  repo_id INTEGER REFERENCES model_repos(id),
  label TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  repo TEXT, url TEXT,
  file TEXT NOT NULL,
  target_rel TEXT NOT NULL,
  shard_index INTEGER, shard_total INTEGER,
  expected_size INTEGER, sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX idx_download_tasks_batch ON download_tasks(batch_id);

DROP TABLE download_history;
CREATE TABLE download_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  repo_id INTEGER REFERENCES model_repos(id),
  label TEXT NOT NULL,
  files TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  finished_at INTEGER NOT NULL);
`,
  // v11：两张下载表的 repo_id 补 ON DELETE SET NULL（任务 C1）。v10 建表时漏了
  // 这条子句，默认 NO ACTION：档案一旦被下载过（done 任务行、每批必落的
  // download_history）就再也删不掉——外键直接拒绝 DELETE FROM model_repos。
  // 选 SET NULL 而非 CASCADE：用户删的是「档案」这个管理关系，下载历史应该
  // 保留，只是不再归属任何档案（repo_id 本来就可空，URL 直链下载从建表起
  // 就一直是 NULL，语义上完全一致）。
  //
  // SQLite 改不了已有列的约束，只能整表重建；用户没有再次授权清空数据
  // （v10 那次 DROP+CREATE 是一次性的），这里必须原样保留全部行——
  // INSERT ... SELECT 逐列显式列名，不用 SELECT *（列顺序巧合对齐是定时炸弹）。
  // DROP TABLE 会连带删掉索引，idx_download_tasks_batch 挪到 RENAME 之后重建。
  // 这两张表纯子表，没有别的表引用它们，重建期间外键始终保持开着是安全的；
  // 又因为整段跑在 runMigrations 的 db.transaction() 里，事务内 PRAGMA
  // foreign_keys 本就静默无效，这里也确实用不上它，不写那句自我安慰。
  `
CREATE TABLE download_tasks_new(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  repo_id INTEGER REFERENCES model_repos(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  repo TEXT, url TEXT,
  file TEXT NOT NULL,
  target_rel TEXT NOT NULL,
  shard_index INTEGER, shard_total INTEGER,
  expected_size INTEGER, sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO download_tasks_new(
  id, batch_id, repo_id, label, kind, source, repo, url, file, target_rel,
  shard_index, shard_total, expected_size, sha256, status, downloaded_bytes,
  error, created_at, updated_at)
SELECT
  id, batch_id, repo_id, label, kind, source, repo, url, file, target_rel,
  shard_index, shard_total, expected_size, sha256, status, downloaded_bytes,
  error, created_at, updated_at
FROM download_tasks;
DROP TABLE download_tasks;
ALTER TABLE download_tasks_new RENAME TO download_tasks;
CREATE INDEX idx_download_tasks_batch ON download_tasks(batch_id);

CREATE TABLE download_history_new(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  repo_id INTEGER REFERENCES model_repos(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  files TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  finished_at INTEGER NOT NULL);
INSERT INTO download_history_new(
  id, batch_id, repo_id, label, files, total_bytes, status, finished_at)
SELECT
  id, batch_id, repo_id, label, files, total_bytes, status, finished_at
FROM download_history;
DROP TABLE download_history;
ALTER TABLE download_history_new RENAME TO download_history;
`,
  // v12：gguf_meta 补 chat_template 列（「思考强度」reasoning_effort 判定的唯一数据
  // 来源，见 lib/reasoning-effort.ts）。不用 ALTER TABLE ADD COLUMN：存量行该列会
  // 补成 NULL，而 NULL 在这里天生歧义——分不清是"这个 GGUF 确实没有内嵌模板"还是
  // "旧版本压根没采这一列"，会让老部署升级后已缓存的模型永远判定为 unknown（明明
  // 文件里有模板）。gguf_meta 是纯缓存（v8 file_meta 注释里写明的语义：与它不同，
  // gguf_meta 不存用户手填数据），DROP 重建零风险，代价只是下次访问时重新解析一遍
  // KV 段（parseGguf 本身足够快，见 v6 注释）。
  `
DROP TABLE IF EXISTS gguf_meta;
CREATE TABLE gguf_meta(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  arch TEXT,
  block_count INTEGER,
  context_length INTEGER,
  file_type INTEGER,
  chat_template TEXT,
  parsed_at INTEGER NOT NULL
);
`,
  // v13：README 缓存表（HF README 视图）。纯缓存语义同 gguf_meta（见 v12 注释）：
  // 可 DROP 重建、不存用户手填数据。
  //
  // 主键是 repo 字符串而不是 repo_id：model_repos 的唯一约束是 (base_dir, repo)，
  // 同一个 HF 仓库允许在两个目录各建一份档案，而 README 是**仓库**的属性不是
  // **档案**的属性——按 repo 存则两份档案共用一份缓存，删掉其中一份档案也不会
  // 把另一份的缓存带走。
  //
  // content IS NULL 且行存在 = 「问过了，这个仓库确实没有 README」（HTTP 404），
  // 与「没拉过」（查无此行）是两回事：前者不该每次进页面都重试，后者该。
  // 网络失败与 401 一律不落库，于是下次进页面会自动重试。
  `
CREATE TABLE repo_readme(
  repo TEXT PRIMARY KEY,
  content TEXT,
  content_sha TEXT,
  profiles TEXT,
  profiles_engine TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL,
  parsed_at INTEGER
);
`,
  // v14：参数预设（一组有名字的 Partial<ServerConfig>，不绑模型也不绑文件）。
  //
  // 与 repo_readme 分开一条迁移而不是并进 v13：两个阶段要能独立交付、独立回滚，
  // 一条迁移塞两批的表会让「只上 README 视图」变成不可能。
  //
  // name UNIQUE：预设靠名字被人认出来，重名的两条谁也说不清是哪个。
  // 内置三档（保守/平衡/全卸载）**不进这张表**，留在 lib/param-presets.ts 里跟着
  // 代码版本走——落库要处理「用户删了内置行怎么办」与「升级时补种」两个自找的问题。
  `
CREATE TABLE param_presets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  server TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  source_repo TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  // v15：远端仓库文件清单缓存（档案详情页「文件」视图）。纯缓存语义同
  // repo_readme（见 v13 注释）：可 DROP 重建、不存用户手填数据，只 CREATE
  // TABLE、不碰既有表，能独立回滚。
  //
  // 只缓存 `groups`（HF 网络拉取的量化清单）——本地已下载文件 / 散落文件 /
  // 下载任务 / 配置引用这些实时状态一律不缓存，见 server/hf/repoFiles.ts 头注释。
  //
  // 主键同样是 repo 字符串而不是 repo_id：与 repo_readme 同一条理由（M2 迁移
  // 注释已写过），同一个 HF 仓库的两份档案共用一份远端清单缓存。
  `
CREATE TABLE repo_files_cache(
  repo TEXT PRIMARY KEY,
  groups TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
`,
  // v16：README 的 LLM 解析结果（批 3）。五列全部可空，纯追加、旧代码忽略即可回滚，
  // 与 v13/v14/v15 同一条纪律：只 ALTER ADD COLUMN，不改既有列、不写数据迁移。
  //
  // 为什么与规则结果分列而不是合并进 profiles：规则抽取器 bump PROFILES_ENGINE
  // 会让整列重算，若共用一列，用户花 API 额度换来的 AI 结果会跟着一起没。
  // 反过来 AI 重解析也不该动规则那一列。
  //
  // llm_content_sha 存的是「解析当时 README 的 sha」，与当前 content_sha 不等
  // 只标过期、不删结果——花钱换来的东西不替用户丢。
  `
ALTER TABLE repo_readme ADD COLUMN llm_profiles TEXT;
ALTER TABLE repo_readme ADD COLUMN llm_engine TEXT;
ALTER TABLE repo_readme ADD COLUMN llm_model TEXT;
ALTER TABLE repo_readme ADD COLUMN llm_content_sha TEXT;
ALTER TABLE repo_readme ADD COLUMN llm_parsed_at INTEGER;
`,
  // v17：本地权重迁移（设计 §5）。两张下载表各加两列，纯追加、旧代码忽略即可回滚。
  // source 列是裸 TEXT NOT NULL 无 CHECK 约束（见 v10 建表），新增 "local" 取值
  // 不需要动 schema。两列对 "hf" / "url" 任务恒为 NULL。
  // source_path 统一存 panel 视角绝对路径（不是相对路径）——models 外的源必须是
  // 绝对路径，统一一种形态免去每个调用方判断。
  // download_history 同步加，否则归档后看不出这批是下来的还是挪来的。
  `
ALTER TABLE download_tasks   ADD COLUMN source_path  TEXT;
ALTER TABLE download_tasks   ADD COLUMN local_action TEXT;
ALTER TABLE download_history ADD COLUMN source_path  TEXT;
ALTER TABLE download_history ADD COLUMN local_action TEXT;
`,
  // v18：API token 明文入库（本地部署面板放宽此处安全要求，换取设置页可反复查看/复制，
  // 不再是「签发时看一次、之后只能吊销重发」）。
  // token_hash 保留不动：requireAuth 的 Bearer 比对与 UNIQUE 约束都建在它上面，改成明文
  // 比对是无谓的大改；token_tail 也保留，历史行只有它，是唯一可辨识信息。
  // 历史行（v18 之前签发）该列为 NULL——sha256 不可逆推明文，UI 侧标记为不可查看、
  // 只能吊销重发，不是本迁移的缺陷。
  `
ALTER TABLE api_tokens ADD COLUMN token_plain TEXT;
`,
  // v19：gguf_meta 补 tensor_count / nextn_predict_layers 两列（MTP 形态判定，
  // 见 lib/mtp-kind.ts）。与 v12 加 chat_template 同一条理由，不用 ALTER TABLE：
  // 存量行新列会补成 NULL，而 NULL 在这里天生歧义——分不清是「这个 GGUF 确实
  // 不含 MTP」还是「旧版本压根没采这一列」。前者该判 none（开关置灰），后者该
  // 重新解析，混在一起会让老部署升级后已缓存的内嵌型模型永远开不了 MTP。
  // gguf_meta 是纯缓存（v8 file_meta 注释写明的语义），DROP 重建零风险。
  `
DROP TABLE IF EXISTS gguf_meta;
CREATE TABLE gguf_meta(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  arch TEXT,
  block_count INTEGER,
  context_length INTEGER,
  file_type INTEGER,
  chat_template TEXT,
  tensor_count INTEGER,
  nextn_predict_layers INTEGER,
  parsed_at INTEGER NOT NULL
);
`,
  // v20：models 补 draft_file 列（MTP 加速权重的持久化）。与 v19 的 gguf_meta
  // DROP 重建不是同一条纪律：gguf_meta 是纯缓存且这一批加的两列 NULL 天生
  // 歧义（分不清"确实没有"与"旧版本没采"），必须重建；models 存的是用户数据，
  // 不能 DROP，而且这里 NULL 语义单一——就是"该模型没配加速权重"，与
  // mmproj_file 列的 NULL 完全同款，没有歧义，按既有惯例 ALTER TABLE ADD
  // COLUMN 即可（同 v4/v5/v17/v18 的追加式列迁移）。
  `
ALTER TABLE models ADD COLUMN draft_file TEXT;
`,
  // v21：gguf_meta 补 split_tensors_total 列（分片模型的全部分片张量总数，见
  // lib/mtp-kind.ts）。与 v19 同一条纪律、不是 v20 那条：v20 改的是 models 表，
  // 存的是用户数据不能 DROP，且 NULL 语义单一（「没配加速权重」）；这里改的
  // gguf_meta 仍是纯缓存（v8 file_meta 注释写明的语义），照 v19 / v12 的 DROP +
  // CREATE 手法、不用 ALTER TABLE ADD COLUMN——存量行新列补 NULL 会天生歧义，
  // 分不清「这个文件确实不是分片」（该回落 tensorCount）与「旧版本没采这一列」
  // （该重新解析），混在一起会让老部署升级后已缓存的分片模型继续被误判成挂件。
  `
DROP TABLE IF EXISTS gguf_meta;
CREATE TABLE gguf_meta(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  arch TEXT,
  block_count INTEGER,
  context_length INTEGER,
  file_type INTEGER,
  chat_template TEXT,
  tensor_count INTEGER,
  nextn_predict_layers INTEGER,
  split_tensors_total INTEGER,
  parsed_at INTEGER NOT NULL
);
`,
  // v22：外部上游（不由面板启停的 OpenAI 兼容服务）。name 与 models.name 共用同一个
  // 命名空间——都是中转请求里的 model 值——但两张表之间没有外键可表达这层互斥，
  // 由仓储在写入时双向检查（repo/upstreams.ts 与 repo/models.ts 的 createModel）。
  // api_key 明文存储：转发时要原样带给上游，无法只存哈希。
  `
CREATE TABLE upstreams(
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT,
  upstream_model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  // v23：外部上游的别名。客户端在请求的 model 里写别名，中转把请求发往所属上游，
  // 并把 model 换成 upstream_model（空 = 沿用上游自己的默认目标）。别名与 models.name、
  // upstreams.name 共用中转的命名空间，跨表唯一性由仓储在写入时检查（repo/upstreams.ts、
  // repo/models.ts 的 createModel）；alias 作主键只保证别名之间不重复。position 是
  // 该上游下的显示顺序。上游删除时别名随之级联删除（仓储也显式删，不依赖外键开关）。
  `
CREATE TABLE upstream_aliases(
  alias TEXT PRIMARY KEY,
  upstream TEXT NOT NULL REFERENCES upstreams(name) ON DELETE CASCADE,
  upstream_model TEXT,
  position INTEGER NOT NULL
);
CREATE INDEX idx_upstream_aliases_upstream ON upstream_aliases(upstream, position);
`,
  // v24：NULL 继承原有高级参数；JSON 空数组表示显式清空 LoRA。
  `
ALTER TABLE models ADD COLUMN lora_adapters TEXT;
ALTER TABLE gguf_meta ADD COLUMN is_lora_adapter INTEGER;
`,
  // v25：历史 Token 的 scopes 保持 NULL，留给鉴权按兼容权限解释。
  `
ALTER TABLE api_tokens ADD COLUMN scopes TEXT;
ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER;
ALTER TABLE api_tokens ADD COLUMN last_used_at INTEGER;
`,
  // v26：重建 GGUF 纯缓存，使存量模型重新采集注意力与 MoE 结构。
  `
DROP TABLE IF EXISTS gguf_meta;
CREATE TABLE gguf_meta(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  arch TEXT,
  block_count INTEGER,
  context_length INTEGER,
  file_type INTEGER,
  chat_template TEXT,
  tensor_count INTEGER,
  nextn_predict_layers INTEGER,
  split_tensors_total INTEGER,
  parsed_at INTEGER NOT NULL,
  is_lora_adapter INTEGER,
  embedding_length INTEGER,
  head_count INTEGER,
  head_count_kv INTEGER,
  key_length INTEGER,
  value_length INTEGER,
  expert_count INTEGER,
  expert_used_count INTEGER
);
`,
  // v27：保存配置版本快照与调优实验记录。
  `
CREATE TABLE config_revisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT NOT NULL,
  overrides_json TEXT NOT NULL,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_config_revisions_model ON config_revisions(model, id DESC);

CREATE TABLE tuning_experiments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT NOT NULL,
  revision_before_id INTEGER REFERENCES config_revisions(id) ON DELETE SET NULL,
  revision_after_id INTEGER REFERENCES config_revisions(id) ON DELETE SET NULL,
  mode TEXT NOT NULL,
  hardware_fingerprint TEXT,
  params_diff_json TEXT,
  metrics_json TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'recorded',
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_tuning_experiments_model ON tuning_experiments(model, id DESC);
`,
  // v28：宿主机配对、远程执行审批及限时租约。
  `
CREATE TABLE host_agents(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_tail TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'approval',
  hostname TEXT,
  os_info TEXT,
  version TEXT,
  capabilities_json TEXT,
  policy_summary_json TEXT,
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE agent_pair_tokens(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  note TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE shell_approvals(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES host_agents(id) ON DELETE CASCADE,
  token_id INTEGER,
  actor_label TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  steps_hash TEXT NOT NULL,
  highest_tier TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  decision_note TEXT,
  approved_indices_json TEXT,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  result_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_shell_approvals_status ON shell_approvals(status, created_at DESC);

CREATE TABLE shell_leases(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES host_agents(id) ON DELETE CASCADE,
  token_id INTEGER,
  scope_type TEXT NOT NULL,
  pattern TEXT NOT NULL,
  max_tier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_shell_leases_active ON shell_leases(agent_id, revoked_at, expires_at);
`,
];
