# A64 多仓检查点回退执行失败保护

- **日期**：2026-12-24
- **本地基线**：`1629d276ef532dd708c4e3c484f7ef0128044514`（`1629d27`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `crates/cgear-workspace/src/checkpoint.rs`
  - `crates/cgear-workspace/tests/checkpoint_recovery.rs`（新增，4 项专属测试）
  - `docs/t3/audit/a64-recovery.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`src/contracts.ts`、schema、依赖与锁文件、`cgear-core`、`cgear-server`、UI、`src/`、verify、共用文档（`review-workspace.md`、`ROADMAP.md`、`coverage.md`、`delivery-matrix.md`、`architecture.md` 等）及其他模块。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络；测试只使用隔离临时目录与临时 Git 仓库。

## 1. 上游依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批取舍 |
| --- | --- | --- |
| `T/apps/server/src/orchestration-v2/CheckpointService.ts:980-1045`（`restore`） | 写入前先检查所有 target 状态与 ref 可用；逐 target 捕获 `pre-rewind` 检查点；失败时按逆序恢复已捕获快照；恢复失败的快照保留，清理成功恢复的临时 ref | 采用相同预防结构：回退前为每个仓库捕获临时隐藏 pre-rewind 快照，执行失败按逆序恢复，恢复失败的 ref 保留并在错误中给出。C-Gear 的显式路径清理和越界保护继续保留 |
| `T/apps/server/src/orchestration-v2/CheckpointRollbackService.ts:686-705`、`CheckpointRestoreSafety.ts` | 工作区隔离、workspace lease 与 restore reservation 把并发写入与回退串行化 | **未引入**：C-Gear 当前 `cgear-workspace` 回退接口没有共享工作区租约/锁，且本批禁止改契约或服务模块；改用快照比对与写前复核做最小可验证防护，竞态窗口记入剩余缺口 |
| `T/apps/server/src/vcs/GitVcsDriver.ts:2830-3050`（`restoreCheckpoint`） | 使用 `git restore --source ... --worktree --staged` 与清理固定范围，失败时重置索引 | 本批仍保留 C-Gear 既有 `git read-tree --no-recurse-submodules --reset -u <固定树>` 加恢复前枚举的有限清理；**未使用** `git reset --hard` 或 `git clean`，也不整目录覆盖 |
| `T/apps/server/src/orchestration-v2/CheckpointService.ts:1010-1045` | 恢复失败不能静默遗留半回退状态，不能把唯一一份回退前数据删除 | 失败时恢复所有已触碰仓库；无法恢复时保留 `refs/cgear/checkpoints-pre-rewind/<uuid>` 与具体仓库错误，绝不删除唯一备份 |

## 2. 执行期部分写入风险复核

原有 `restore_plan` 已在任何写入前完成全部仓库预检（引用、成员与批次、路径重叠、索引锁、`read-tree --dry-run`、未跟踪文件清理清单），但实际写盘仍是逐仓串行：

1. **跨仓部分写入**：前一个仓库已由 `restore_tree` 写完，后一个仓库因 `read-tree` 失败、清理失败、I/O 错误或并发出现索引锁而失败，原实现直接返回，已写仓库保持回退后的状态，形成半回退。
2. **预检后并发修改**：预检通过后到某个仓库实际 `read-tree` 或清理之间，若其他进程/用户改动同一工作区，原实现会覆盖该仓库文件或删掉刚出现的路径。
3. **单仓执行中断**：`git read-tree --reset -u` 在实际写盘时失败，可能已经更新部分文件并删除目标路径（本次用 required smudge filter 复现：`other` 已写成目标内容、`tracked` 被删除）；失败仓库自身也处于混合状态。
4. **恢复期并发修改与恢复失败**：即使补了备份，若恢复已写仓库时直接覆盖，会丢掉失败期间产生的并发修改；若恢复本身再次失败（同一 filter 配置、索引锁、权限等），必须保留备份证据而不是删除临时引用。
5. **无跨进程事务**：Git 没有多仓库原子提交；本批在不改契约、不引入共享锁的前提下只能做到“写前快照 + 写前复核 + 失败逆序恢复 + 并发保留 + 失败留证”。

## 3. 本批改动（仅 `checkpoint.rs`）

1. **回退预检记录基线快照**：`restore_plan` 新增 `capture_preflight` 参数；`rollback_to_checkpoint` 传入 `true`，在每个仓库预检后以临时 `GIT_INDEX_FILE` + `git add -A` + `git write-tree` 记录当前工作树树 ID，不触碰真实索引、HEAD 或分支。`check_rollback_safety` 仍传 `false`，不增加安全检查开销。
2. **写入前捕获并发布 pre-rewind 快照**：
   - 在任何仓库写盘前，为每个目标仓库用临时索引生成当前工作树完整快照提交（已跟踪文件 + 未忽略的未跟踪文件），发布到本次回退独有的临时隐藏引用 `refs/cgear/checkpoints-pre-rewind/<uuid>`。
   - 快照树与预检记录的树不一致时，判定预检后发生并发修改，立即报错并清理已发布临时引用，不写入任何文件。
   - 任一仓库快照失败也先删除已发布临时引用再返回，不留下半准备状态。
3. **逐仓写前复核，拒绝覆盖并发修改**：每个仓库写入前重新生成当前工作树树 ID，与 pre-rewind 快照树比较；不一致时中止当前仓库写入，逆序恢复此前已写仓库，并保留当前仓库的并发内容。错误文本明确包含 `refusing to overwrite concurrent changes`。
4. **失败逆序恢复与三方保留并发修改**：
   - 已尝试写入的仓库（包括正在失败的那个仓库）按逆序恢复；未尝试仓库只清理临时引用。
   - 恢复时以 pre-rewind 快照树 B、目标检查点树 T、当前工作树树 C 三方比较：路径等于 T 说明是本轮回退写入（含删除），恢复为 B；路径等于 B 保持不变；未改变路径（B == T）出现差异、或变更路径出现既非 B/T 也非“失败删除”的第三态，视为并发修改并保留 C 中的条目（含新建文件）；失败 checkout 造成的缺失路径按本轮回退删除处理恢复为 B。
   - 用临时索引从 B 起步，通过 `git update-index -z --index-info` 叠加需要保留的并发条目，`git write-tree` 得到恢复树，再交给原有 `restore_tree`（固定树 `read-tree --no-recurse-submodules --reset -u`，清理列表只列出目标新增且不在恢复树/备份树中的路径），不使用 `reset --hard` 或 `clean` 扫整目录。
   - 恢复成功后删除该仓库临时引用；恢复失败或无法构建恢复树时保留 `refs/cgear/checkpoints-pre-rewind/<uuid>`，返回包含原错误、未恢复仓库路径/标签、恢复错误和保留引用名的错误，便于后续人工或协调者恢复。
5. **成功路径清理**：全部仓库恢复成功后删除本次所有临时 pre-rewind 引用；不改变既有检查点格式、manifest 校验、部分检出（partial checkout）拒绝与路径重叠保护。

## 4. 专属测试（`crates/cgear-workspace/tests/checkpoint_recovery.rs`）

全部使用隔离临时目录中的真实 Git 仓库，通过仓库本地 `filter.*.smudge` / `.gitattributes` 在 `read-tree --dry-run` 通过后注入实际写盘失败或并发写入；不访问网络、线上服务或真实数据库。

1. `multi_repo_rollback_failure_reverts_every_restored_checkout`：根仓库 + 嵌套 `a`/`b` 三仓；`b` 的 required smudge filter 在写入目标树时失败（预演通过）。验证失败后根与 `a` 已恢复为回退前的脏内容，`b` 也从未完成的目标写入恢复为回退前内容，未跟踪文件与忽略文件保留，所有 pre-rewind 引用清理干净。
2. `failed_rollback_recovery_preserves_concurrent_edits_and_unsaved_files`：`b` 的过滤脚本在失败前同时改写已恢复的 `a/tracked` 并新建 `a/concurrent.txt`。验证失败恢复后 `b` 回到回退前状态，`a` 的非并发改动回到回退前，而并发改写与新建文件原样保留，无遗留临时引用。
3. `rollback_refuses_to_overwrite_a_checkout_changed_during_execution`：`a` 恢复期间过滤脚本并发修改尚未写入的 `b/tracked`。验证写前复核发现 `b` 与快照不一致，拒绝写入 `b`，恢复已写 `a`，保留 `b` 并发修改与原其他文件，返回包含 `refusing to overwrite concurrent changes` 的错误。
4. `unrecovered_pre_rewind_snapshot_is_kept_as_recovery_evidence`：`b` 的过滤脚本对目标和备份内容都失败，导致 `b` 连恢复也失败。验证 `a` 仍成功恢复，错误包含 `rollback recovery incomplete` 与保留引用名，`b` 的 `refs/cgear/checkpoints-pre-rewind/<uuid>` 仍可读取回退前的 `tracked` 与未跟踪 `note.txt`，且不同于目标检查点提交。

## 5. 验证命令与结果

均在独立工作树执行，隔离临时仓库，无服务/数据库操作；`cargo` 使用离线与单线程。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test checkpoint_recovery -- --test-threads=1` | 通过：**4 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-workspace --test checkpoint_diff -- --test-threads=1` | 通过：**7 passed, 0 failed, 0 ignored**（既有回退预检、混批、忽略文件与重叠路径回归） |
| `cargo test --offline -p cgear-workspace --test workspace_integration -- --test-threads=1` | 通过：**21 passed, 0 failed, 0 ignored**（既有检查点捕获、回退与工作区回归） |
| `cargo check --offline -p cgear-workspace` | 通过，0 warnings |
| `rustfmt --edition 2024 --check crates/cgear-workspace/src/checkpoint.rs crates/cgear-workspace/tests/checkpoint_recovery.rs` | 通过 |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |

未运行全 workspace/server/NSH 测试套件、未做浏览器验证；仅改动指定三文件。

## 6. 剩余缺口

1. **无跨进程/工作区锁契约**：C-Gear 的 `rollback_to_checkpoint` 接口没有共享 workspace lease 或 restore reservation。写前复核与 `read-tree` / 清理之间仍存在竞态窗口，另一写入者可在复核后、写盘前覆盖；恢复树的构建与恢复写盘期间同样可能插入新并发修改。彻底串行化需要协调者在服务/核心层提供共享工作区锁或新契约，本批不修改共享契约或服务模块。
2. **非真正跨仓原子事务与进程崩溃**：多仓仍逐仓恢复；控制流内失败已具备逆序恢复与并发保留，但若进程在写盘或恢复中途被强杀，无法执行恢复逻辑，可能留下部分仓库已写状态，也没有持久化事务日志或启动恢复扫描。需要新的持久化/journal 契约或编排层恢复机制。
3. **快照覆盖范围限制**：pre-rewind 快照基于 `git add -A`，覆盖已跟踪文件与未忽略的未跟踪文件；被 `.gitignore` 忽略的文件不进入快照（正常回退和恢复不会主动删除它们，但若目标树跟踪了一个当前被忽略的路径，或恢复路径涉及忽略规则切换，仍可能留下既有边界）。真实索引暂存状态、未暂存/已暂存区分与 HEAD 不还原到回退前（沿用原有回退语义，索引会重置为恢复树）；仅暂存区并发修改不会被工作树树 ID 发现。
4. **三方恢复的分类边界**：变更路径上“当前缺失”无法区分失败 checkout 删除与并发删除，按本轮回退删除处理以恢复备份；第三态内容与并发新建文件会保留，但未做内容级合并或冲突标记。符号链接/可执行位以外的复杂模式、子模块、稀疏检出、大小写不敏感文件系统的路径冲突未单独验证；恢复树构造与 `update-index` 若失败会保留备份引用并返回错误。
5. **失败恢复的引用留存语义**：恢复失败时保留临时隐藏引用 `refs/cgear/checkpoints-pre-rewind/<uuid>`，当前没有自动清理或 UI 恢复入口，也没有持久化记录；需要后续批次或协调者定义保留期限/恢复命令。成功与确认恢复后会删除引用，正常失败测试验证无残留。
6. **未集成验证**：未修改 `cgear-server`、`cgear-core` 或 UI，未验证通过 HTTP/编排器触发多仓回退时的错误展示；未运行全量测试、未部署线上服务。

## 2026-12-24 主线补验与更正

对照同一上游 CheckpointService.ts 的 pre-rewind 流程，主线补存真实 Git 暂存树。上文关于未保存暂存内容的限制已缩小。临时恢复引用指向工作区快照，其第一父提交保存原暂存树。执行前复核暂存树，失败后先恢复文件，再恢复暂存树。恢复失败保留引用，可用 `git show <ref>:<path>` 和 `git show <ref>^1:<path>` 分别查看工作区与暂存内容。不会保留索引 stat 缓存、特殊标志或未合并条目。写前检查与实际写入仍有竞态窗口，未实现跨仓事务、进程崩溃后的恢复日志或自动恢复。

隔离 checkpoint_recovery 5 项、checkpoint_diff 7 项、workspace_integration 21 项通过。覆盖部分暂存、未跟踪文件、仅修改相邻仓库索引时中止及失败保留引用的父树。peer_handoff_integration 中 phase2_workspace_vcs_checkpoint_fs_and_pty 使用临时 Git smudge 过滤器注入检出失败，经 HTTP 验证 409、原文件与索引保留、清除故障后同一检查点重试成功。多仓故障注入仍在工作区层验证。
