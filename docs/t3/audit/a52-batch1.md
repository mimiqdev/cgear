# A52 服务商设置到实例配置生效（第 1 批）

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）、本地基线 `ef79c7b` 与 [review-runtime.md](review-runtime.md#L37)。本批仅完成显式刷新时按实例应用已保存服务商路径配置、失败保留可用实例并报错、权限与配置优先级边界，以及隔离验证；不编辑 `main.rs`、适配器、`effect_worker` 非 `ProviderRegistry` 部分、共享契约或数据库 schema。

## 上游对照与现有核实

- `T/apps/server/src/provider/ProviderInstanceRegistryMutator.ts`：`reconcile`、`reloadSecrets`、`rebuild`、`applySecret` 定义按实例重建契约。
- `T/apps/server/src/provider/ProviderInstanceRegistryHydration.ts`：`deriveProviderInstanceConfigMap` 与 `layerSettingsWatcher`；宿主机启动环境覆盖优先于设置覆盖，设置读取失败时保留现有注册表。
- `T/apps/server/src/provider/ProviderInstanceRegistry.ts`：单实例替换与失败隔离，新旧适配器通过独立引用/作用域隔离，避免影响其他实例与仍在进行的会话。
- `T/apps/server/src/provider/ProviderRegistry.ts`：按实例刷新快照与模型目录（`refreshInstance`）。
- `T/packages/contracts/src/providerInstance.ts`：`ProviderInstanceConfig` 完整多实例配置形状（本批未修改 `cgear-contracts` / `schema.sql`，暂仅作用于既有 `ServerSettings` 字段）。

### 现有 binary path 字段核实结论

在基线 `ef79c7b` 上，`src/ui/SettingsDialog.tsx` 的「Binary & Profile Paths」保存 `piBin`、`codexBin`、`agyBin`、`agyGeminiDir` 到 SQLite `server_settings`（`PUT /api/settings`），但：

1. `crates/cgear-server/src/main.rs` 仅读取 CLI 参数（`--pi-bin` / `--codex-bin` / `--agy-bin` / `--agy-gemini-dir`）和 `CGEAR_AGY_GEMINI_DIR` 环境变量，不读取 `server_settings`。
2. `crates/cgear-server/src/settings_api.rs` 的 `post_provider_refresh` 仅调用 `state.registry.refresh_descriptor(&instance_id)` 重新调用现有适配器的 `list_models()`，不会读取 `server_settings`，也不会重建或校验目标实例的新路径。
3. 因此，修改设置页路径后点击 Refresh，**不会**真正作用于目标服务商实例；此外 `CodexProviderAdapter::list_models` 与 `AntigravityProviderAdapter::list_models` 在进程启动失败时会回退到默认模型目录，单靠 `list_models` 无法可靠发现无效路径。
4. 基线 `put_settings` 仅校验 `AuthScope::AccessWrite`，未对修改 `piBin` / `codexBin` / `agyBin` / `agyGeminiDir` 校验 `AuthScope::ProvidersManage`，存在跨权限域写入可执行文件路径的隐患。

## 本批改动

1. **`crates/cgear-core/src/effect_worker.rs`（仅 `ProviderRegistry` 区域）**
   - 新增 `ProviderRefreshError`、`RebuiltProviderInstance` 与 `ProviderInstanceRebuilder` trait（`manages_instance` + `rebuild_instance`），保持 `cgear-core` 不依赖各适配器 crate，与现有 `McpSessionFactory` / `WorkspaceBackend` / `CheckpointEngine` 注入模式一致。
   - `ProviderRegistry` 新增：
     - `refresh_locks`：按 `ProviderInstanceId` 粒度的异步互斥锁，串行化同一实例的并发刷新，不阻塞其他实例和读取操作。
     - `set_instance_rebuilder` / `instance_rebuilder`：可选的服务端重建钩子。
     - `replace`：单键替换注册表条目。
     - `refresh_instance_with_settings`：先持有目标实例锁、调用 `rebuilder.rebuild_instance(&current, settings)`；失败时**不修改** `providers` map 并返回错误；校验返回的 `instance_id` 与 `driver` 与当前条目一致且条目未被并发删除后，仅原子替换目标实例键。其他实例和已持有旧 `Arc<dyn ProviderAdapter>` 的活动会话不受影响。
   - `refresh_descriptor` 复用同一按实例锁，避免与重建竞态。

2. **`crates/cgear-server/src/provider_config.rs`（新增）与 `crates/cgear-server/src/lib.rs` 注册**
   - 提供 `PiLaunchSpec`、`CodexLaunchSpec`、`AntigravityLaunchSpec`、`ProviderLaunchSpec` 与 `ConfiguredProviderRebuilder`。
   - 保留配置优先级（高 -> 低）：
     - 可执行路径：启动参数覆写（`launch_binary_override`）> 已保存 `ServerSettings`（仅当 `apply_server_settings = true`，默认仅内置 `"pi"` / `"codex"` / `"antigravity"` 实例 ID 开启）> `default_binary`。
     - `agyGeminiDir`：启动参数覆写（`launch_gemini_dir_override`）> 自定义环境 `spec.env["CGEAR_AGY_GEMINI_DIR"]` > 已保存 `ServerSettings.agy_gemini_dir`（仅当 `apply_server_settings = true`）> `None`。
     - 启动 `extra_args`、自定义 `env`、`extension_cache_dir`、`log_file`、`mcp`、`request_timeout` / `initialize_timeout` / `model_list_timeout` 在重建时完整保留。
     - 当启动覆写或自定义环境屏蔽了已保存设置时记录 `tracing::warn!`（不输出 `env` 值，避免泄露凭据）。
   - 输入校验与探测边界：
     - `sanitize_server_settings_paths` / `normalize_optional_setting_path`：拒绝 `\0`、控制字符、可执行路径以 `-` 开头（防参数注入），去除首尾空白并将空串归一化为 `None`。
     - `resolve_gemini_dir`：若路径已存在但不是目录，返回 `InvalidConfig`。
     - 启用实例在调用适配器探测前先做可执行校验（含路径分隔符的路径检查 `is_file()` 与 Unix 可执行位；裸命令名按 `spec.env["PATH"]` 或进程 `PATH` 解析）。
     - 使用各适配器 crate 已导出的 `probe_status_with_timeout`（默认 10s）真实执行 `--version` 探测，再调用新候选适配器的 `list_models()`；任一步失败均返回 `ProviderRefreshError::ProbeFailed`，旧可用实例原样保留。
     - 禁用实例仅校验配置并构建候选适配器，返回 `ProviderStatus::Unavailable { reason: "disabled" }`，不拉起子进程。
   - 在 `crates/cgear-server/src/lib.rs` 注册 `pub mod provider_config;` 并重导出相关类型。

3. **`crates/cgear-server/src/settings_api.rs`**
   - `put_settings`：若 `piBin` / `codexBin` / `agyBin` / `agyGeminiDir` 发生变更（包括改为 `null` 清空），在既有 `AccessWrite` 之外**额外要求 `AuthScope::ProvidersManage`**；未变更时（含 UI 展开保存 `settingsBase` 的场景）保持原 `AccessWrite` 语义。保存前执行 `sanitize_server_settings_paths`（非法值返回 `400 Bad Request`）。
   - `post_provider_refresh`：
     - 保持 `AuthScope::ProvidersManage` 鉴权。
     - 不存在的实例优先返回 `404 Not Found`。
     - 若注册了 `instance_rebuilder` 且管理该实例，读取 `ServerSettings` 并调用 `refresh_instance_with_settings`（映射：`NotFound -> 404`、`InvalidConfig -> 400 invalid_provider_config`、`ReconfigureUnavailable -> 409 provider_reconfigure_unavailable`、`ProbeFailed -> 502 provider_probe_failed`、`InstanceMismatch/DriverMismatch -> 500 provider_config_mismatch`）。
     - 若未注册 `instance_rebuilder`（即协调者尚未接线 `main.rs`），且目标内置实例在 `ServerSettings` 中有非空路径/目录覆写，明确返回 `409 Conflict`（`provider_reconfigure_unavailable`）并保留原实例，避免静默假装刷新成功。
     - 若未注册 `instance_rebuilder` 且无对应保存覆写，回退 `refresh_descriptor` 以兼容既有无覆写实例与测试（如 `p5_settings_integration` 的 `mock`）。

## 2026-12-23 主线集成

[启动入口](../../../crates/cgear-server/src/main.rs) 仅在显式传入 `serve --allow-provider-path-refresh` 且宿主机允许 full-access 时注册三个实例的重建器。启动仍采用本机配置，管理员核实已保存路径后手动刷新。未启用且有保存覆写时返回 409。启用后，具有完整权限的管理员可以执行宿主机程序，仅应向受信任管理员开放。CLI 参数与环境变量优先。

写入路径须有 AccessWrite、ProvidersManage 和完整权限。设置读取、合并、规范化、权限判断和保存持有同一数据库锁。显式重建须有 ProvidersManage 和完整权限。两处权限上限均取宿主机、会话及请求限制的交集。新增默认 scopes 但权限受限的拒绝用例。隔离 release 进程配对后保存不存在的 Pi 路径，默认刷新返回 409，开启后返回 400（配置无效，尚未探测）。候选程序探测失败返回 502。

## 新增隔离测试与验证结果

新增 `crates/cgear-server/tests/a52_provider_settings_integration.rs`（全部使用临时目录、临时 SQLite DB、随机回环端口与假 CLI 脚本，未接触线上服务或 DB）：

1. `config_precedence_and_sanitization`：验证路径清洗/拒绝规则、启动参数 > 自定义环境 > `ServerSettings` > 默认值优先级、`extra_args`/`env` 保留、次要实例不继承全局 `pi_bin`、`agyGeminiDir` 拒绝普通文件。
2. `registry_isolates_instances_preserves_on_failure_and_serializes_same_instance`：验证无 rebuilder 返回 `ReconfigureUnavailable`、探测失败/ID 不匹配/driver 不匹配均保留原 `Arc`、未知实例返回 `NotFound`、同实例并发刷新串行化且不阻塞其他实例、旧适配器 `Arc`（模拟活动会话）在替换后仍可用。
3. `http_provider_settings_refresh_end_to_end`：验证 `AccessWrite` 单独无法修改/清空 `piBin`（403）或调用刷新（403）、展开未变更 `piBin` 仍可通过（200）、管理员非法参数返回 400、保存 `piBin` 后未刷新前仍用 v1、显式刷新切换 `pi` 到 v2 并通过日志验证 `extra_args` 与自定义 `env` 保留、`pi-secondary`/`codex`/旧活动会话 `Arc` 不受影响、缺失路径/无执行权限/非零退出/超时/RPC 失败 5 类失败均返回明确错误并保留 v2 `Arc`、Codex 启动覆写压过保存值、Antigravity 应用 `agyBin`+`agyGeminiDir` 并拒绝非目录文件。
4. `http_refresh_without_rebuilder_rejects_saved_override_explicitly`：验证未接线 `main.rs` 时未知实例仍返回 404、带保存覆写的内置实例返回 `409 provider_reconfigure_unavailable` 并保留原实例、无覆写实例仍走 `refresh_descriptor`。

已执行命令与结果：

- `cargo test --offline -p cgear-server --test a52_provider_settings_integration -- --test-threads=1`：通过（4/4，0 warnings）
- `cargo test --offline -p cgear-server --test p5_settings_integration -- --test-threads=1`：通过（1/1，0 warnings）
- `cargo test --offline -p cgear-core --test p5_foundation_integration -- --test-threads=1`：通过（3/3，0 warnings）
- `node scripts/check-repo.mjs`：通过（5 structural checks, 0 violations）

未执行项：未修改 NSH 前端文件，未运行 `nsh check` / Web 打包；未运行全量工作区测试；未修改与重启线上服务。

## 未覆盖项与后续依赖

- **多实例配置表与动态增删（A52 后续批次）**：缺少 `provider_instances` 持久化表、启用/禁用/删除实例、同类型多账号独立凭据与秘密存储重载（依赖 schema/contracts 与 B10）。
- **设置页交互提示**：保存路径后未自动触发刷新，也未在 UI 区分「启动参数锁定覆盖已保存路径」的提示状态。
- **真实 CLI 验证**：仅用假 CLI 验证，未对真实 `pi` / `codex` / `agy` 可执行文件运行实测。
