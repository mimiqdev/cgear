# A64 检查点分仓差异展示（UI 批 1）

2026-12-23 集成更正（原提交 `1b1297f`）。以当前 C-Gear 返回的非空分仓补丁为准，去掉对其他载荷形态的内容猜测，只有没有分仓补丁时才使用汇总 diff。增加不同仓库相同补丁测试。NSH 394 项、隔离 Chromium `drive.mjs --approval` 59 项通过。临时 Git 根仓库与嵌套仓库均修改 README.md，真实服务端返回检查点后，总览各显示一次，选择嵌套仓库后仅显示其补丁。证据目录 `2026-12-23T15-02-27-556Z-e02030fb-c42f-4091-9784-90f6c06ebe67`。未执行回退。下文保留独立批次记录。

- **日期**：2026-12-23
- **本地基线**：`9b8b244450c6147bcc7a9a2e16eb3100b3c5c5f3`（`9b8b244`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/checkpointDiffRepositories.ts`（新增独立逻辑模块）
  - `src/ui/checkpointDiffRepositories.test.ts`（新增纯逻辑测试）
  - `src/ui/checkpointDiffRepositories.fixture.tsx`（新增隔离 UI fixture）
  - `src/ui/checkpointDiffRepositories.test.tsx`（新增 UI 测试）
  - `docs/t3/audit/a64-ui-batch1.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 均未改）、`src/contracts.ts`、`src/runtime/`、共享契约、跨组接口、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md` 及其他批次测试/任务文件。未接触线上服务或数据库，未重启服务，未再委派子代理。

## 1. 上游与本地依据

- 上游契约：`T/packages/contracts/src/checkpointDiff.ts`
  - `ThreadTurnDiff`、`ThreadTurnRepositoryDiff`、`CHECKPOINT_DIFF_TRUNCATED_MARKER = "\n\n[truncated]"`。
- 上游分仓规范化：`T/packages/client-runtime/src/state/threadRepositories.ts`
  - `turnDiffSections(diff, rootName)`：丢弃空补丁，线程目录段排在前面，仓库段使用 `repositoryPath` 为 key、保留 `relativePath`。
  - `repositorySectionForPath`、`threadRepositorySections`、`THREAD_REPOSITORY_SECTIONS_VISIBLE` 作为分仓选择语义参考。
- 上游 UI：`T/apps/web/src/components/DiffPanel.tsx`
  - `repositorySections`、`selectedSection`、`shownSections` 的仓库筛选；
  - 顶部 `Repository: <name>` 仓库选择器（含 `All repositories` 与相对路径副标）；
  - `hasNoNetChanges` 空结果显示；
  - `isSelectedPatchTruncated` 对 `[truncated]` 标记的提示。
- 本地服务端只读核对（未修改）：
  - `C/crates/cgear-workspace/src/checkpoint.rs:diff_thread_repositories`：返回 `repositories`（根仓库 `relativePath: "."`，嵌套仓库为 POSIX 相对路径），并将各仓补丁拼进 `diff`；单仓截断或总预算截断时在对应补丁尾部追加 `\n\n[truncated]` 且整体 `truncated=true`。
  - `C/crates/cgear-server/src/workspace_api.rs:get_checkpoint_turn_diff`：空检查点范围返回 `diff: ""` 与一个空补丁的合成 `repositories` 项。
- 本地审计：`docs/t3/audit/review-workspace.md` A64 行（UI 未读取 `repositories`，多仓无法按仓查看）与 `docs/t3/audit/delivery-matrix.md` 阶段 4。

## 2. 本批实质改动

### `src/ui/checkpointDiffRepositories.ts`（新增独立模块）

- 纯函数规范化 `ThreadTurnDiff`：
  - C-Gear 形态（`repositories` 已含根仓，`diff` 为各仓补丁合并）不会把根仓补丁重复展示；
  - 兼容上游形态（`diff` 为线程目录补丁、`repositories` 只含额外跟踪仓库），未被仓库补丁解释的非空 `diff` 作为线程目录段保留；
  - `relativePath: "."` / `""` 归一化为空；空/纯空白补丁（含服务端空范围合成仓库）全部剔除；
  - `repositories` 缺失或全空但 `diff` 非空时退回单段线程目录补丁。
- 视图计算 `checkpointRepositoryDiffView`：
  - 只暴露非空仓库段作为选择器选项，首项 `All repositories`，带相对路径消歧；
  - 选择失效（仓库在新响应中消失）自动回落到 `All repositories`；提供 `reconcileCheckpointRepositoryKey` 在刷新响应后收敛选中键；
  - 输出当前显示补丁、`isEmpty`、`selectorVisible`、截断段名称与是否截断；
  - 截断判定同时覆盖响应布尔 `truncated`、补丁尾部 `[truncated]` 标记（兼容 CRLF/尾随空白）。
- 辅助函数：`checkpointRepositoryItems`、`checkpointRepositoryTriggerLabel`、`checkpointRepositoryTruncationMessage`、`checkpointRootFolderName`。

### `src/ui/ChangesTab.tsx`

- **按仓库差异展示**：
  - 检查点 `Full thread` / `Turn range` 模式新增仓库选择器（`vcs-checkpoint-repository-row` / `vcs-checkpoint-repository-select`），显示 `All repositories` 或单仓补丁；选项保留相对路径副标用于同名仓库区分。
  - 显示用补丁、增删行统计、统一/并排差异行均由筛选后的仓库段派生；切换仓库不重新发请求。
  - 手动刷新或 `-w` 重载检查点时保留当前仓库选择并在新响应中校验；选择失效自动回到全部。
- **空结果**：仓库段全部为空（含服务端空范围合成仓库）时不显示选择器/统计，显示 `vcs-checkpoint-empty` 与 “No net changes in this selection.”；无已捕获检查点时保持既有入口空态。
- **截断**：布尔标志或 `[truncated]` 标记任一命中都在 `vcs-diff-truncated` 提示 “This diff is truncated by the server. Changes shown are incomplete.”；单仓过滤时不隐藏整体响应已截断的事实。
- **键盘焦点**：仓库选择器复用 NSH `Select`（可 Tab 聚焦、Enter/Space 打开、Home/End/方向键移动、Enter 选择，选择后焦点回到触发器）；手动重载期间保留上一次检查点响应使选择器保持挂载，避免键盘焦点因加载态卸载丢失。
- **切线程与旧请求**：
  - 检查点/普通 diff 请求均使用 `AbortController`，新请求、清空、切线程、卸载时中止过期请求；响应落地前校验世代号、`signal.aborted`、`mounted`、当前 `environmentId` 与 `threadId`，丢弃迟到/乱序响应。
  - 切线程、环境变化、清空 diff、空检查点分支均重置仓库选择键，避免旧线程仓库筛选泄露到新线程。
  - 同线程乱序请求（例如旧 `turn_range` 晚于新 `full_thread` 返回）不会覆盖新结果。
- **保持既有行为**：
  - A54 检查点回退二步确认、忙碌/归档/交接锁定、双击锁、过期响应丢弃未改动；
  - A60 后台轮询仍只读状态/分支/检查点摘要，不重载检查点大 diff；手动刷新仍只重载当前 diff 一次；隐藏暂停与恢复逻辑未变。

### 测试（新增）

- `src/ui/checkpointDiffRepositories.test.ts`（6 项纯逻辑测试）：
  1. C-Gear 合并形态按仓拆段且不重复根仓补丁；
  2. 独立线程目录补丁保留、空仓库段剔除；
  3. 空结果/空范围合成仓库返回空段与空态视图；
  4. 仓库过滤、失效键回落、选择项标签与推荐键收敛；
  5. `truncated` 布尔与 `[truncated]` 标记检测及提示；
  6. 根目录名回退（POSIX/Windows/空）。
- `src/ui/checkpointDiffRepositories.fixture.tsx` 与 `src/ui/checkpointDiffRepositories.test.tsx`（3 项隔离 UI 测试，假网络路由 + 假 `fetchCheckpointTurnDiff` + 手动控制延迟响应）：
  1. 多仓补丁展示、仓库过滤与增删统计变化、键盘 Enter/Home/方向键选择并保持焦点、手动刷新保持仓库选择、切线程后清除筛选并回到全部仓库；
  2. 空范围线程显示空态且无选择器/截断提示/旧线程内容；截断线程显示提示并保留仓库过滤；
  3. 切线程丢弃迟到旧请求并中止信号；同线程旧请求晚到不覆盖新请求，且丢弃后无旧内容泄露。

## 3. 验证命令与结果

本批未修改 Rust crate，未运行 `cargo test`；未接触线上服务、数据库或重启脚本，未使用真实文件系统，仅 NSH 隔离测试宿主、假网络路由与内存夹具。

```bash
node scripts/check-repo.mjs
nsh check
nsh test src/ui/checkpointDiffRepositories.test.ts
nsh test src/ui/checkpointDiffRepositories.test.tsx
nsh test src/ui/checkpointRollback.test.tsx
nsh test src/ui/changesAutoRefresh.test.tsx
nsh test src/ui/changesRefresh.test.ts
```

结果（2026-12-23 本工作树最终复跑）：

- `node scripts/check-repo.mjs`：**PASS**（`5 structural checks, 0 violations`）
- `nsh check`：**PASS**（`No type errors in src`）
- `nsh test src/ui/checkpointDiffRepositories.test.ts`：**6 passed, 0 failed**
- `nsh test src/ui/checkpointDiffRepositories.test.tsx`：**3 passed, 0 failed**
- `nsh test src/ui/checkpointRollback.test.tsx`：**4 passed, 0 failed**（A54 回归）
- `nsh test src/ui/changesAutoRefresh.test.tsx`：**5 passed, 0 failed**（A60 回归）
- `nsh test src/ui/changesRefresh.test.ts`：**6 passed, 0 failed**

## 4. 未覆盖项与剩余依赖

1. **后端/共享契约仍待协调者或后端批次处理**：
   - 轮次越界仍由服务端夹取而非明确报错、`from_turn_count == to_turn_count` 返回合成空项的服务端语义；
   - 嵌套仓库发现深度 6、缺失/新建仓库静默跳过、pull/rebase/导入提交来源未排除、跨多仓分支检查点 ref 错配；
   - `ThreadTurnDiff`/`ThreadTurnRepositoryDiff` 共享契约与 API 未改。
2. **A66 大型差异加载**：仍为整包 512KiB 截断，无 `metadataOnly` 首屏、按文件/分组按需加载、指纹缓存或截断后续读入口；本批只保证分仓补丁与截断提示不被隐藏。
3. **检查点/仓库差异批注**：现有行批注仍仅支持 working/staged/unstaged 文件差异；未为 branch/commit/checkpoint/多仓差异启用行批注，也未移植上游 `reviewTurnDiffText` 的跨仓路径重写与 composer 定位。
4. **真实服务端与浏览器端到端**：未启动隔离 `cgear-server` 或 Chromium 浏览器验证真实多仓仓库快照、展开仓库选择器像素布局与读屏播报；仅完成 NSH 无头测试。
5. **未运行全量套件**：只运行上述对应检查与测试，未运行全量 `nsh test`、Web 打包或 Rust 测试；路线图/矩阵状态仍由协调者统一更新。
