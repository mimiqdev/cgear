# A64 检查点对比（批次 1）：轮次边界、相等范围、分仓结果与缺失检查点

2026-12-23 集成更正（原提交 `e699daf`）。[分仓界面](a64-ui-batch1.md)已在 `f774adb` 合入。下拉按终态运行序号与已捕获检查点关联，模拟第 2 轮缺失时仍请求 0→3。复跑 checkpoint_diff、workspace_integration、checkpoint_diff_integration、peer_handoff_integration 共 26 项通过。NSH 394 项、发布版隔离 Chromium `drive.mjs --approval` 61 项通过，含 0→1 保留仓库选择、1→1 返回空补丁、0→2 越界返回 400。证据目录 `2026-12-23T15-11-29-767Z-27922129-e6d9-4c9b-89c2-06d267a6fcf4`。以下保留原批次记录。

- **日期**：2026-12-23
- **本地基线**：`50654f2cb683c60bf4e62bd2ae8806e08a6804f9`（`docs/t3/audit/delivery-matrix.md` 阶段 4 · `docs/t3/audit/review-workspace.md#L18` A64）
- **工作分支**：`mmq/9edd1062`（独立工作树）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（文档旧称 `/tmp/t3code@739704f1`）
- **改动范围**：
  - `crates/cgear-server/src/workspace_api.rs`：仅 `get_checkpoint_turn_diff` 与其私有辅助函数
  - `crates/cgear-workspace/src/checkpoint.rs`：仅对比读取相关辅助函数、嵌套仓库发现与 `diff_thread_repositories`
  - `crates/cgear-workspace/tests/checkpoint_diff.rs`（新增，3 项专属测试）
  - `crates/cgear-server/tests/checkpoint_diff_integration.rs`（新增，2 项专属 HTTP 集成测试）
  - `docs/t3/audit/a64-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`src/contracts.ts`、`schema.sql`、`crates/cgear-core`、`src/`、`crates/cgear-workspace/src/lib.rs`、工作树创建/删除/恢复逻辑、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md` 及其他任务文件。未接触线上服务或数据库，未重启，未委派子代理，未访问网络；测试只用隔离临时目录、临时 Git 仓库与本机假 Pi CLI（`/bin/false`，未调用）。

## 1. 上游引用与语义核对

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/packages/contracts/src/checkpointDiff.ts:10-45`（`TurnCountRange`、`ThreadTurnRepositoryDiff`、`ThreadTurnDiff`） | `fromTurnCount <= toTurnCount`；`repositories` 为可选字段，没有仓库时缺省而非空合成项 | 共享契约不变；相等范围与缺失工作区范围返回 `repositories: None`（JSON 省略），不再合成 `relativePath: "."` 空仓库项 |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:79-94`（`buildTurnDiffResult`） | 仅当调用方传入 `repositories` 时才附加字段 | 同上：`None` 序列化省略 |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:294-303` | `fromTurnCount === toTurnCount` 在读取投影/范围校验前直接返回空 diff，不带 `repositories` | 本批先保留 `from > to` 的 400 校验，再对相等范围直接返回 `diff: ""`、`truncated: false`、`repositories: None`；越界的相等范围同样返回空结果 |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:316-354` | 轮次来自已结算 run（completed/interrupted/cancelled/failed）上的检查点；`toTurnCount > maxTurnCount` 返回 `CheckpointTurnRangeUnavailableError`（含请求/当前轮次） | 通过 `ProjectionStore::list_runs` 把检查点映射到 `RunRecord.ordinal`，只统计终态 run（`RunStatus::is_terminal`）；超出最大轮次返回 400，拒绝静默 `min/saturating` 夹取 |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:356-365` | 目标轮次缺少对应检查点行时返回 `CheckpointRefUnavailableError("to")` | 缺少目标轮次检查点行或空 `git_ref` 返回明确 400，不再把越界/缺口请求夹到最近检查点 |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:423`、`:635-651`（测试） | `to` 检查点状态为 `missing`（非 Git 线程目录）时返回空补丁且不附带仓库，不是错误也不是合成项 | 本地 `Failed` 且错误明确为 `is not a Git repository` 的工作区缺失检查点按此语义返回空 diff、`repositories: None` |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:425-504`、`:760-805`、`:830-905`（测试） | `from` 检查点不可用/缺失 ref 时返回 `CheckpointRefUnavailableError("from")`，不把别的轮次或后续检查点当起点 | 本批对 `from > 0` 严格要求对应轮次检查点为 `Captured` 且 `git_ref` 非空；缺失、`Pending` 或 `Failed` 均返回明确 400，不回退到相邻轮次 |
| `T/apps/server/src/checkpointing/Errors.ts:53-79` | 范围与引用不可用错误消息包含线程、轮次、请求/当前计数 | 复用同类消息格式：`Turn diff range exceeds current turn count: requested N, current M.` 与 `Checkpoint ref is unavailable for turn N (to/from).` |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:136-154`、`T/apps/server/src/checkpointing/Diffs.ts:40-49` | `listAuthoredPaths`/`isGitImport` 排除 pull/rebase 导入的提交来源 | **未实现**：本地无 authored path/文件摘要持久化，需后续批次（见第 4 节） |
| `T/apps/server/src/checkpointing/CheckpointDiffQuery.ts:283-286` | `ignoreWhitespace` 缺省为 `true` | 对齐：`get_checkpoint_turn_diff` 的 `ignoreWhitespace` 缺省改为 `true`；显式 `false` 仍返回空白差异 |

## 2. 本批实质改动

### 2.1 轮次边界与错误归属（`workspace_api.rs`）

1. **按 run 序号映射轮次**：`checkpoint_turn_slots` 先读取线程全部检查点与 runs，只把终态 run 的检查点按 `RunRecord.ordinal` 放入 `BTreeMap`，不再按 `created_at` 排序后的 `captured` 向量下标解释轮次。
   - `Failed` 结算 run 没有检查点行时保留轮次缺口：请求该轮次返回 400，不会把下一轮检查点当成这一轮。
   - `Pending`/`Failed` 检查点仍占轮次槽位，后续 captured 检查点不会前移冒名顶替；显式把 `to` 或 `from` 指向这类轮次均有 400 错误。
   - `created_at` 乱序不会影响轮次归属（集成测试特意让第 3 轮早于第 1 轮时间戳）。
2. **相等范围**：`from == to` 在任何检查点/仓库查找之前返回空 `ThreadTurnDiff`，`repositories` 为 `None`；`from > to` 仍返回 400；越界相等范围按上游语义返回空结果。
3. **越界不再夹取**：`toTurnCount > maxTurnCount` 返回 400 与上游计数消息；`to` 对应槽位缺失返回引用不可用 400；`fullThread` / 缺省 `toTurnCount` 取最大轮次而不是 `captured.len()`。
4. **缺失检查点语义**：
   - `to` 工作区缺失（`Failed` 且错误包含 `is not a Git repository`）返回空 diff 且不附带 `repositories`，对齐上游 `missing` 检查点。
   - `to` 其他 `Failed` / `Pending`、`from` 缺失、非 `Captured` 或空 ref 均返回明确 400（含轮次与失败/挂起详情），不静默跳过。
   - `first_ref` 取按序号最早的 `Captured` 检查点 ref，供基线缺失回退使用。
5. **错误状态映射**：新增 `map_checkpoint_diff_error`，把检查点引用缺失、范围不可解析、非 Git 仓库等对比读取错误映射为 400 `checkpoint_diff_error`，避免原先落入 500。
6. **空白差异缺省**：检查点对比缺省 `ignoreWhitespace = true`，对齐上游。

### 2.2 分仓对比读取（`checkpoint.rs`）

1. **嵌套仓库发现不再限深**：移除 `NESTED_REPO_MAX_DEPTH = 6`，保留跳过 `.git`/`node_modules`/`target`/`.nsh` 与符号链接保护；深度 7 的嵌套仓库可被发现并参与分仓对比（专属测试覆盖）。该改动同时用于捕获与对比的共享发现函数，不改变快照提交格式。
2. **逐仓库解析起止引用**：重写 `resolve_repo_from_ref` 并让 `diff_thread_repositories` 先确定每个仓库的起止范围：
   - 仓库在 `to` 快照中存在但 `from` 显式 ref 缺失：
     - 若该仓库存在基线 ref（说明线程开始前已存在），返回明确错误（包含仓库相对路径、ref 与 `does not exist`），不再静默跳过；
     - 若基线也不存在（范围内新建的仓库），以 `EMPTY_TREE_SHA` 为起点，把新仓库文件完整显示为新增。
   - `to` ref 缺失：
     - 根 Git 仓库必须存在 `to` ref，缺失即报错；
     - 嵌套仓库若存在基线/显式 from/`first_ref` 任一证据则报错；完全没有线程检查点证据的仓库视为请求范围之后新建，跳过而不让旧范围请求失败。
   - 全线程对比缺少基线 ref 时：有 `first_ref` 则回退到其父提交（沿用既有行为）；无基线且无 `first_ref` 的新仓库以空树为起点显示完整新增内容。
3. **取消静默吞错**：嵌套仓库解析与 diff 的错误不再 `continue`，统一附带 `rel_path (canonical path)` 上下文向上返回；根仓库仅排除实际参与对比的嵌套路径，避免跳过仓库后其变更被根补丁误排除。
4. **保留既有截断预算**：根仓库与嵌套仓库共享 `MAX_DIFF_PATCH_BYTES` 与 `[truncated]` 标记逻辑不变；仓库输出顺序仍为根仓库（`.`）后按相对路径排序的嵌套仓库。

## 3. 专属测试

### `crates/cgear-workspace/tests/checkpoint_diff.rs`（3 项）

1. `diff_thread_repositories_returns_turn_ranges_and_split_repository_patches`：真实临时 Git 仓库（根仓库 + `packages/alpha`、`packages/beta` 两个嵌套仓库）建立基线并捕获两轮检查点；验证 fullThread、0→1、1→2 的合并补丁、分仓顺序、`relativePath`、`repositoryPath`、根仓库不泄漏嵌套路径以及轮次差异内容归属。
2. `diff_thread_repositories_shows_new_repositories_and_errors_on_missing_refs`：纯容器目录含两个嵌套仓库；第 2 轮新建并提交 `beta` 仓库，验证 fullThread 与 1→2 用空树回退显示 `beta` 新文件、0→1 正确跳过范围之后才出现的仓库；随后分别删除 `alpha` 的 from/to 隐藏 ref，验证返回包含仓库名与 `checkpoint ref ... does not exist` 的错误而非静默漏仓。
3. `nested_repository_discovery_is_not_limited_to_six_levels`：深度 7（`a/b/c/d/e/f/g/deep`）嵌套仓库被发现并被 fullThread 分仓结果包含。

### `crates/cgear-server/tests/checkpoint_diff_integration.rs`（2 项）

1. `checkpoint_turn_diff_matches_turn_boundaries_and_repository_sections`：通过 HTTP 端点（隔离临时 DB/服务端口、对临时项目与共享线程手工写入 run/检查点行）验证：
   - fullThread、0→1、1→2 的状态码、轮次字段、分仓补丁内容与 `repositories` 分仓；
   - 相等范围（含越界 9→9）返回 200 空 diff 且无 `repositories` 字段；
   - 0→3 越界与 fullThread to=3 返回 400 且消息含 `requested 3` / `current 2`；2→1 返回 400；
   - 缺省 `ignoreWhitespace` 忽略纯空白修改，显式 `ignoreWhitespace=false` 返回该修改；
   - 删除嵌套仓库 `beta` 的至轮检查点 ref 后 1→2 返回 400 并指出仓库路径与缺失 ref。
2. `checkpoint_turn_diff_rejects_missing_or_failed_checkpoints_and_preserves_turn_ordinals`：验证：
   - 结算失败的 run 2 无检查点行且 run 3 检查点 `created_at` 早于 run 1 时，0→2 与 2→3 均返回 400 指向轮次 2，0→3 仍正确按序对比；
   - `to` 指向 `Failed` 或 `Pending` 检查点返回 400 与失败/挂起详情，不再静默跳过；
   - 非 Git 工作区 `Failed` 检查点（`is not a Git repository`）返回 200 空 diff 且无 `repositories`；
   - 零检查点线程 fullThread 默认返回 0→0 空结果，显式 0→1 返回 400（`requested 1, current 0`）。

## 4. 验证命令与结果

全部在独立工作树、隔离临时目录/临时 Git 仓库与本机临时服务中执行；未启动或连接线上服务，未访问或修改真实数据库，未重启，未委派，未访问网络。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test checkpoint_diff -- --test-threads=1` | 通过：**3 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-workspace --test workspace_integration -- --test-threads=1` | 通过：**19 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-server --test checkpoint_diff_integration -- --test-threads=1` | 通过：**2 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` | 通过：**2 passed, 0 failed, 0 ignored**（含既有 `/checkpoints/diff` 回归） |
| `cargo check --offline -p cgear-workspace -p cgear-server` | 通过，0 warnings |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `nsh check` | 通过：**No type errors in src** |
| `nsh test src/runtime/smoke.test.ts --filter "A62 & A64"` | 通过：**1 test: 1 passed, 0 failed** |
| `nsh test src/ui/checkpointRollback.test.tsx` | 通过：**4 tests: 4 passed, 0 failed**（本批未改 UI，作为检查点回归） |

## 5. 未覆盖项与剩余依赖

1. **ChangesTab 多仓 UI 与轮次显示（UI 独立任务）**：本批未改 `src/ui/ChangesTab.tsx`，它仍未读取/渲染 `repositories`，也没有按仓选择器；其轮次下拉仍按 captured 检查点数量生成，遇到 `Pending`/`Failed`/无行缺口时应改为展示服务端错误而非按旧数量请求。共享契约 `ThreadTurnDiff.repositories` 已可选，调用方需容忍缺省字段。
2. **pull/rebase/导入提交来源排除**：上游 `listAuthoredPaths`/`isGitImport`（`CheckpointDiffQuery.ts:136-154`、`Diffs.ts:40-49`）依赖 Git reflog、远端跟踪引用、提交时间与路径级摘要，本地 `checkpoints` 表只有单条全局检查点记录，没有仓库 scope、文件摘要或 authored path 数据；本批未引入 schema/契约变更，因此 pull/导入提交仍会出现在转轮差异中，需协调者决定是否持久化 scope/文件摘要后另批实现。
3. **已删除嵌套仓库与逐仓库基线追踪**：本地没有持久化 repository scope 列表，`discover_nested_git_repositories` 只能基于当前文件系统；纯非 Git 容器内被删除的嵌套仓库无法在读取时定位，根 Git 仓库可借根补丁显示 gitlink/路径删除。新建于线程首轮的仓库在 fullThread 基线缺失时仍走既有 `checkpoint_base_ref(first_ref)` 回退，若首轮内提交过文件，该回退只看 HEAD 父提交，可能漏掉首轮已提交内容；彻底修复需要捕获阶段为仓库 scope 持久化逐仓基线/序号，属于跨组 schema 与捕获链路工作。
4. **全新仓库在范围内创建但捕获失败**：若新嵌套仓库在范围内出现且其 `to` 检查点捕获失败，仓库没有任何线程 ref 证据，当前会按“请求范围之后新建”跳过；要明确报错需持久化仓库发现记录或检查点行中的仓库列表。
5. **其他 A64 差距**：上游按 `ignoreWhitespace` 默认 `true` 已对齐，但服务端未提供 `fromTurnCount > 0` 时跨仓库不同基线的逐仓回退候选（本批要求整组起止 ref 存在，缺失即报错）；未改 `docs/t3/audit/delivery-matrix.md`、`review-workspace.md`、`ROADMAP.md` 状态，待协调者按集成结果更新。未运行全 workspace/server/NSH 测试套件。

## 2026-12-24 多仓捕获、读取与回退预检

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/CheckpointCaptureService.ts`、`CheckpointRollbackService.ts` 和 `apps/server/src/checkpointing/CheckpointStore.ts`，沿用 C-Gear 的 Git 隐藏引用。

临时仓库复现了损坏的子仓库被漏掉以及子仓库 index.lock 未阻止根仓库回退。现先准备全部提交，再逐仓发布引用。每个轮次提交的 Cgear-Scope 保存引用、批次、相对目录清单与本仓目录。差异端点核对记录的成员和批次，允许后来增加的仓库不参与旧范围。回退还要求当前集合完全相符，拒绝缺失清单、混合批次、共用引用的检出、部分检出、路径覆盖和索引锁。逐仓预演通过后恢复固定树，清理只使用恢复前列出的未跟踪文件，保留当时被忽略的文件。普通容器内只恢复各 Git 仓库。

- `cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1` 通过 143 项。补充重叠路径用例后单跑 `cargo test --offline -p cgear-workspace --test checkpoint_diff -- --test-threads=1` 通过 7 项。
- 隔离 Chromium 的 `drive.mjs --approval` 通过 114 项，覆盖分仓筛选、轮次边界和审阅跳转。多仓回退本身由临时仓库测试覆盖。
- 旧轮次没有清单时拒绝范围比较和恢复。跨仓发布和写盘仍依次执行，预检后的并发写入或 I/O 故障仍可能留下部分结果。尚未实现跨仓事务、导入变更排除及基线失败强制阻止开轮。未在开发服务部署。
