# A15 命令行（批 1）：只读诊断、结构化输出与无桌面退出码

- **日期**：2026-12-23
- **本地基线**：`ef79c7b`（`docs/t3/audit/delivery-matrix.md` 阶段 1 · A15）
- **上游参考提交**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **改动范围**：
  - `crates/cgear-server/src/cli/mod.rs`（新增：退出码契约、`CliOutcome`、只读 `status` 文本与 JSON 输出）
  - `crates/cgear-server/src/cli/readonly_db.rs`（新增：严格只读 SQLite 打开与无凭据列读取辅助）
  - `crates/cgear-server/src/cli/doctor.rs`（新增：`cgear doctor [--json] [--strict]` 只读诊断与结构化报告）
  - `crates/cgear-server/src/main.rs`（接入 `mod cli;`、`Doctor` 子命令、`Cli::try_parse()` 退出码映射、只读 `status` 与 `revoke` 缺库防护）
  - `crates/cgear-server/tests/cli_headless.rs`（新增：真实 `cgear` 二进制进程端到端测试）
  - `docs/t3/audit/a15-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-server/src/main.rs` 中的 `ServeArgs` / `run_serve` / provider 初始化逻辑、`crates/cgear-server/src/lib.rs`、`crates/cgear-contracts`、`schema.sql`、`crates/cgear-core`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/ROADMAP.md`、`src/`。

## 1. 上游参考核对（`t3code@739704f1`）

| 上游位置 | 对照要点 | 本批处理 |
| --- | --- | --- |
| `apps/server/src/binCli.ts:makeSubcommandEntries` | 子命令入口含 `doctor`、`status`、`serve` 等 | 新增 `doctor`，保持既有 `serve`/`invite`/`status`/`revoke`/`peer-pair` 不变 |
| `apps/server/src/binCli.ts:470` | 致命错误不能污染 `--json` 标准输出 | `status --json` 与 `doctor --json` 在失败时仍向 stdout 输出合法 JSON，stderr 为空 |
| `apps/server/src/cli/doctor.ts:doctorCommand`、`runDoctor`、`reportSettingsFile` | 检查数据库文件/可回收空间/设置文件解码失败并输出修复建议；支持无写操作巡检 | 实现只读 `doctor --json --strict`，覆盖目录/无桌面环境/DB/完整性/22 表 schema/环境元数据/设置 JSON/存储阈值/项目路径/鉴权与互联计数/MCP 配置/provider 可执行文件；`--fix` 与服务启停留待后续批次 |
| `packages/contracts/src/settings.ts:1415` (`DATABASE_COMPACTION_RECOMMENDED_BYTES`) | 可回收空间建议压缩阈值 `1024 ** 3`（1 GiB） | 在 `cli/doctor.rs` 局部复用 1 GiB 常量，未改动共享契约 |

## 2. 本批行为与脚本契约

### 2.1 退出码（`cgear --help` / `cgear doctor --help` 可见）

| 退出码 | 常量 | 含义 |
| --- | --- | --- |
| `0` | `EXIT_OK` | 成功；`doctor` 无 `fail`（带 `--strict` 时同时无 `warn`） |
| `1` | `EXIT_ERROR` | 运行错误、缺失/不可读/损坏/缺表 DB、`revoke` 未找到会话、`doctor` 出现 `fail`（或 `--strict` 下出现 `warn`） |
| `2` | `EXIT_USAGE` | CLI 参数或用法错误（通过 `Cli::try_parse()` 显式返回，帮助/版本输出返回 `0`） |

### 2.2 严格只读与不改动目标数据库

- 原 `run_status` 调用 `Database::open` 与 `ProjectionStore::get_or_init_environment_meta`，在目录/DB 缺失时会创建文件和表，在 `environment_meta` 为空时会写入随机 `environment_id`。原 `run_revoke` 在 DB 缺失时也会先建空库再报错。
- 现 `status` 与 `doctor` 统一走 `cli/readonly_db.rs::open_readonly`：
  - 先检查文件存在性、常规文件与 OS 读权限，绝不创建缺失目录或 `cgear.db`。
  - 始终设置 `PRAGMA query_only = ON`。
  - **WAL sidecar 防护**：首轮实测发现对已关闭且无 `-wal`/`-shm` 的 WAL 模式数据库使用 `SQLITE_OPEN_READ_ONLY` 时，SQLite 仍会在可写数据目录内创建空 `cgear.db-wal` 和 `cgear.db-shm`。已修复为：
    - 当 `-wal` 和 `-shm` 均不存在时，使用 `file:<percent-encoded>?mode=ro&immutable=1` 打开（`immutableFallback: false`），零 sidecar 创建、零字节改动。
    - 2026-12-23 集成复测 7/7。两文件齐全时只读打开，仅空 WAL 允许权限错误后回退 immutable。仅有一个文件时返回 1，避免创建另一文件或忽略未合并的提交。
- `status` 在 `environment_meta` 未初始化时返回 `environment: { environmentId: null, name: "c-gear", initialized: false }` 并退出 `0`，不写入任何行；保留原有 `environment.environmentId`、`environment.name`、`projects`、`sessions` 字段并新增 `ok`、`exitCode`、`database`、`peerLinksSummary`。
- `revoke` 在调用 `Database::open` 前校验 `cgear.db` 存在且为常规文件，缺失时返回退出码 `1` 且不创建目录或 DB。

### 2.3 `doctor` 检查项与凭据脱敏

`doctor --json` 输出固定 `schemaVersion: 1`、`ok`、`status`（`ok`/`warn`/`fail`）、`strict`、`readOnly: true`、`exitCode`、`dataDir`、`dbPath`、`runtime`（`headless`、`displayPresent`、`waylandDisplayPresent`）、`database`、`summary`、`checks`。

- `runtime_headless`：仅报告 `DISPLAY`/`WAYLAND_DISPLAY` 是否非空（布尔值），清空两者时判定 `headless: true` 且为 `ok`。
- `data_dir`、`database_file`、`sqlite_integrity`（`PRAGMA quick_check(10)`）、`schema_tables`（核对 `schema.sql` 当前 22 张表）。
- `environment_meta`：仅查询 `environment_id` 与 `environment_name`。
- `settings_config`：校验 `server_settings` 解码，不输出 `custom_instructions` 正文；失败时仅报 `serde_json` 错误分类和行列号，不回显原始 JSON。
- `database_storage`：报告大小、WAL/SHM 大小、页信息、可回收字节、`auto_vacuum`、`journal_mode`（`>= 1 GiB` 记 `warn`；不因默认 `auto_vacuum=0` 误报）。
- `projects`：活跃/归档计数及缺失工作区路径告警（最多列出 20 项）。
- `auth_and_peers`：仅做状态计数，绝不查询或输出 `token_hash`、`code_hash`、`peer_access_token`、`access_token_hint`、`peer_base_url`。
- `mcp_servers`：校验 `transport_json`，仅输出 `id`/`name`/`enabled`/`transportType`/`valid`，绝不输出 `env`、`args`、`headers` 或 URL 凭据/查询参数；解析失败不回显原始文本。
- `providers`：仅在磁盘与 `PATH` 上检查可执行文件存在性（不拉起子进程、不探测账号）；缺失项记 `warn`（普通模式退出 `0`，`--strict` 退出 `1`）。
- 诊断过程不导出进程环境变量，不读取或打印任何密钥变量。

## 3. 验证命令与结果

所有测试均在隔离临时目录、假可执行 `pi`/`codex`/`agy` 脚本、移除 `DISPLAY` 与 `WAYLAND_DISPLAY` 的子进程、本地回环 `127.0.0.1:<ephemeral>` 下执行；清理仅对测试自启 `Child` 的 PID 发送 `SIGTERM`，未接触线上服务或 `~/.local/share/cgear`。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-server --test cli_headless -- --test-threads=1` | 通过：**6 passed, 0 failed**（0.27s，零编译告警） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |

`cli_headless.rs` 覆盖用例：
1. `cli_help_and_argument_errors_exit_2`：`--help`、`doctor --help`、`status --help` 返回 `0`；未知子命令、`doctor --fix`、`doctor --bogus-flag`、非法 `--max-permission`、缺少 `revoke` 参数均返回 `2` 且 stdout 为空。
2. `missing_data_dir_and_db_are_not_created_by_status_doctor_or_revoke`：缺失目录上执行 `status`/`status --json`/`doctor`/`doctor --json`/`revoke` 均返回 `1`，JSON 合法且 stderr 为空，目录和 DB 未被创建。
3. `headless_serve_starts_without_display_and_responds_to_doctor_and_status`：移除 `DISPLAY`/`WAYLAND_DISPLAY` 后启动真实 `cgear serve` 临时实例，轮询 `/api/environment` 就绪，运行中执行 `status --json` 与 `doctor --json --strict` 均返回 `0`（`runtime.headless=true`、`warnings=0`、`failures=0`），随后向自启 PID 发 `SIGTERM` 优雅退出。
4. `doctor_and_status_do_not_modify_db_and_redact_secrets`：写入假邀请码、令牌、哈希、`peer_access_token`、`access_token_hint`、带 userinfo/query 的 URL、MCP `env`/`args`/`headers`/URL 凭据、`custom_instructions` 及进程密钥 env；4 种调用输出均零泄露，且 `cgear.db` SHA-256 与目录文件列表完全不变（含无新建 `-wal`/`-shm`）；进一步写入含密钥标记的损坏 `server_settings` 与 `mcp_servers` 行，验证 `doctor --json` 退出 `1` 且不回显密钥或修改 DB。
5. `doctor_detects_corrupt_db_empty_db_and_strict_warnings`：损坏非 SQLite 文件、0 字节文件、未初始化 `environment_meta` + 缺失项目路径 + 缺失 provider CLI，分别验证退出码 `1` / `0` / `--strict` `1` 且 DB 未被修改。
6. `doctor_and_status_handle_readonly_db_and_directory`（Unix）：`chmod 444 cgear.db` + `chmod 555 data_dir` 下 `status --json` 与 `doctor --json` 仍返回 `0` 且 SHA-256 不变。

## 4. 未覆盖项与后续依赖

- **未在本批实现（A15 其余部分）**：
  - `project add/list/remove`、`thread list/send/show/configure`、`trace`、`usage`、`auth`、`environment`、`policy`、`workflow`、`service status/install/start/stop/uninstall`、`update`、`uninstall`、`triage`。
  - `doctor --fix` / `--dry-run`、事件裁剪、`VACUUM`、暂停/恢复后台服务（依赖服务托管能力与共享 DB 维护接口）。
  - 交互式修复多选提示与 `status` 连接运行中服务获取实时运行态/服务状态。
  - `invite --json` 与 `peer-pair --json` 失败路径尚未统一成 stdout JSON 错误格式（本批仅改了 `status --json` 与 `doctor --json`）。
  - `Database::open` 在只读命令之外仍由写命令使用；后续若需跨命令共享只读 DB 抽象，可由协调者评估下沉至 `cgear-core`。
- **本批未运行项**：未改动 `src/` 或共享契约，故未运行 `nsh check`、`nsh test` 或全量 workspace 测试；未执行物理无头主机/systemd 验证，也未重启线上服务。
- **跨组接口/契约变更**：无。`cgear-contracts`、`schema.sql`、`cgear-server/src/lib.rs`、`serve` 与 provider 初始化均未改动。
