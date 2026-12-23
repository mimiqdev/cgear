# A62 分支选择（批 1）：本地只读刷新、远程遮蔽、排序与 Unicode 检索

2026-12-23 集成补记（原提交 `e8d5848`）。复核上游 `739704f1` 的 `packages/shared/src/git.ts:refSearchMatcher`，改用离线依赖 `unicode-normalization` 0.1.26，先做 NFD 再转小写，并保留原文字面匹配。对照 JS normalize 修正组合标记重排断言，增加韩文、越南语和多调希腊文用例。保留引用末尾合法空白字符，避免二次去重和分页复制。复跑 `cargo test --offline -p cgear-workspace --test vcs_branch_refs --test workspace_integration -- --test-threads=1`，6 + 19 项通过。下文记录独立批次，手写分解表已移除。

- **日期**：2026-12-23
- **本地基线**：`834aa6d`（`docs/t3/audit/delivery-matrix.md` 阶段 4 · `docs/t3/audit/review-workspace.md#L16` A62）
- **上游参考提交**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **改动范围**：
  - `crates/cgear-workspace/src/vcs.rs`
  - `crates/cgear-workspace/tests/vcs_branch_refs.rs`（新增，6 项专属测试）
  - `crates/cgear-workspace/tests/workspace_integration.rs`（仅更新受 A62 语义影响的既有分支列表断言）
  - `docs/t3/audit/a62-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`schema.sql`、`crates/cgear-server`、`src/`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md` 及其他任务文件。未接触线上服务或数据库，未重启，未委派子代理，未使用网络；测试只使用隔离临时目录、本地裸仓库与假/现有模拟数据。

## 1. 上游引用与语义核对

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/packages/contracts/src/git.ts:151-162` (`VcsListRefsInput`) | `refKind` 可选 `all/local/remote`、`query` 最大 4096、游标分页、`includeMatchingRemoteRefs`、`refresh` | 保持现有共享结构与函数签名不变；在 `vcs.rs` 内对齐行为 |
| `T/packages/contracts/src/git.ts:85-95` (`VcsRef`) | `current`、`isRemote`、`remoteName`、`upstreamRef`、`isDefault`、`worktreePath` | 现有 `GitBranchInfo` 仅覆盖部分字段；缺字段列为下方剩余依赖，排序内部仍计算默认分支 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10170-10312` (`listRefs`) | 分页前按 `current`/默认/其余分段；`refKind=remote` 仅远程；`refKind=local` 不返回远程；本地实时当前分支与仓库路径刷新；查询过滤发生在分段与分片之间 | 对齐分段、实时当前分支、分页计数与查询过滤顺序；保留 C-Gear 既有 `Local + query + includeMatchingRemoteRefs` 检索扩展 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9901-10028` (`readGitRefsSnapshot`) | `git for-each-ref refs/heads refs/remotes` 读取 `committerdate:unix` 与 `symref`；跳过符号引用（如 `origin/HEAD`）；读取 `git remote` 顺序及按长度匹配远程名；解析 `refs/remotes/origin/HEAD` 默认分支；无 `origin` 时回退第一个远程 | `vcs.rs` 始终读取本地与远程引用以取得本地遮蔽集合；按 `%(symref)` 跳过符号引用；按 `git remote` 长度降序解析带 `/` 的远程名；解析 `rev-parse --verify --quiet --symbolic-full-name refs/remotes/<remote>/HEAD`，无 `origin` 时回退第一远程 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10170-10312` 与 `VcsStatusBroadcaster.ts`/`VcsAutomaticFetchInterval.ts` | `refresh=true` 只刷新本地引用/路径快照和缓存，不执行网络拉取；远端更新由状态广播/自动拉取与远端轮询负责 | **删除原 `git fetch --prune` 隐式网络副作用**；每次调用直接重读本地引用，`refresh` 保持本地只读语义 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:566-633` (`partitionRemoteRefs`、`pageRefSegments`) | 混合视图隐藏与本地同名的远程全名和 `origin/<branch>` 被本地 `<branch>` 遮蔽的引用；`remote` 视图仅按 `origin` 短名遮蔽；`includeMatchingRemoteRefs=true` 关闭遮蔽；分页从同一唯一序列切片，游标基于已返回数量 | 实现 `mixed`/`remote`/`all` 遮蔽规则与 `(isRemote, name)` 去重；先遮蔽去重再查询过滤/计数/切片，避免跨页重复或漏项 |
| `T/packages/shared/src/git.ts:407-461` (`foldRefSearchText`、`refSearchMatcher`、`isOriginRefShadowedByLocal`、`dedupeRemoteBranchesWithLocalMatches`) | 小写化并把末尾 `ς` 折为 `σ`；同时比较原串与 NFD 分解串；ASCII 查询名走 ASCII 快速路径；`origin` 远程短名与本地同名分支去重 | 新增 `fold_ref_search_text`、`decompose_ref_search_text` 与 `RefSearchMatcher`；覆盖大小写、希腊词尾 sigma、组合/分解重音与 ASCII 查询匹配重音名称 |
| `T/apps/server/src/git/remoteRefs.ts:3-36`；`T/apps/server/src/vcs/GitVcsDriverCore.ts:9945-9948` | `parseRemoteNamesInGitOrder` 保留 Git 顺序，`parseRemoteNames` 按长度降序，`parseRemoteRefWithRemoteNames` 解析带 `/` 的远程名 | 新增 `list_remote_names`、`parse_remote_ref_with_remote_names`；`remote_name` 对 `team/upstream/...` 正确返回 `team/upstream` |
| `T/apps/server/src/vcs/GitVcsDriverCore.test.ts:2091-2121, 8087-8160, 8190-8205` | 希腊 sigma 查询、ASCII 对重音、混合/仅远程/全量与匹配远程、默认分支优先、`origin/HEAD` 跳过、`refresh` 本地重读 | 在专属测试覆盖相同与扩展场景；既有 `workspace_integration` 中 A62/远程列表断言同步为遮蔽后的结果 |

## 2. 本批实质改动

1. **移除隐式 `fetch --prune`**：
   - `git_list_branches_paged` 不再因 `refresh=true` 调用 `git fetch --prune`，只进行本地 `for-each-ref`、`git remote` 与本地 `rev-parse` 读取。
   - `refresh=true` 不再改变远程跟踪引用；本地新建分支、本地更新的 `refs/remotes/...` 在下一次调用立即可见（当前实现无跨请求引用缓存）。
   - 新增测试 `refresh_re_reads_local_refs_without_fetching` 用本地裸仓库 + 另一克隆推送新分支验证 `refresh=true` **不会**把未拉取的远程分支带进跟踪引用，同时验证本地分支/本地跟踪引用更新可被刷新读到。

2. **本地/远程筛选与遮蔽**：
   - 始终读取 `refs/heads` 与 `refs/remotes` 以建立本地名称集合，再按 `GitRefKind::Local/Remote/All` 选择输出段。
   - 默认混合视图（`All` 且未请求匹配远程）隐藏：
     - 与本地分支全名完全相同的远程引用（同名碰撞）；
     - `remote_name == "origin"` 且去掉首段 `/` 后的短分支名存在于本地分支集合的远程引用。
   - `Remote` 且未请求匹配远程：仅按上述 `origin` 短名规则遮蔽，保留与本地分支全名相同的非遮蔽碰撞（对齐上游 `remote` 视图）。
   - `include_matching_remote_refs=true` 时关闭遮蔽；`Local + query + include_matching_remote_refs=true` 继续包含匹配查询的远程引用（C-Gear 既有搜索行为，置于本地匹配之后）。
   - 按 `git remote` 列表长度降序解析远程名，修复 `team/upstream/feature/a` 被误解析为 `team` 的问题。
   - 解析符号引用 `%(symref)` 并跳过 `refs/remotes/*/HEAD` 等符号引用，不再仅靠名称后缀过滤。

3. **排序与默认分支**：
   - `for-each-ref` 读取 `%(committerdate:unix)`；组内按提交时间降序、名称升序稳定排序。
   - 分段顺序对齐上游：当前分支 → 默认本地分支 → 默认远程分支 → 其他本地分支 → 其他远程分支（`Local` 无远程时为当前 → 默认 → 其他；`Remote` 为默认远程 → 其他；本地搜索扩展把本地段放在远程段之前）。
   - 默认分支来源：`resolve_remote_default_branch` 用 `rev-parse --verify --quiet --symbolic-full-name refs/remotes/origin/HEAD` 解析；无 `origin` 时回退 `git remote` 顺序中的第一个远程；若 `origin` 存在但无 HEAD 则不错误回退其他远程。默认分支按 `(remoteName, branchName)` 匹配远程默认项。

4. **分页去重与边界**：
   - 收集阶段用 `(isRemote, name)` 去重（保留本地 `origin/foo` 与远程 `origin/foo` 这类同名但不同来源的合法项），分段后再按同一键二次去重。
   - 查询过滤在计数与切片前完成；`total_count` 始终为全部匹配唯一项数量，`next_cursor` 按实际返回数量推进；`limit == 0` 返回剩余全部，游标越界返回空页且 `has_more=false`、`total_count` 保持真实值。
   - 新增分页测试验证 `All` 遮蔽后的总数、过滤分页、游标推进、无重复、无漏项及越界/尾部行为。

5. **Unicode 检索**：
   - `fold_ref_search_text`：Unicode 小写化后将 `ς` 统一为 `σ`（匹配希腊词尾 sigma，例如 `feature/ΟΣ` 与 `feature/οσ` 均命中 `feature/ΟΣΑ`）。
   - `decompose_ref_search_text`：内置常用 Latin-1 补充、Latin Extended-A/B、希腊 tonos/dialytika、常见西里尔组合字母的规范化分解表；同时比较原串与分解串，支持：
     - ASCII 查询匹配带重音名称（`FEATURE/CAFE` 命中 `feature/café` 与 `Feature/Cafe-menu`）；
     - 组合/分解重音互查（`café` 与 `cafe\u{301}`、`café\u{327}` 等）；
     - 保留原串字面匹配（组合重音名称在附加组合符号时仍命中）。
   - 新增测试覆盖上述希腊 sigma、ASCII 对重音、组合/分解与字面匹配。

6. **既有测试同步**：
   - `workspace_integration.rs` 中 `git_remote_branches_commits_and_scoped_diffs` 与 `git_list_branches_paged_supports_ref_kind_pagination_and_refresh` 更新为上游遮蔽/排序/本地只读刷新语义：
     - 默认混合/仅远程列表不再列出被本地遮蔽的 `origin/...`；`includeMatchingRemoteRefs=true` 时列出并按默认远程优先排序；
     - `refresh=true` 不拉取另一克隆推到本地裸仓库的新分支，但能看到本地新建分支与本地更新跟踪引用；
     - 本地列表分页首项为当前/默认分支 `main`。
   - 其余 19 项 `workspace_integration` 既有测试保持通过，未改动其测试逻辑。

## 3. 验证命令与结果

均在独立工作树、隔离临时目录与本地路径仓库执行；未启动或连接线上服务，未访问或修改数据库，未重启服务。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test vcs_branch_refs -- --test-threads=1` | 通过：**6 passed, 0 failed**（0.33s） |
| `cargo test --offline -p cgear-workspace --test workspace_integration -- --test-threads=1` | 通过：**19 passed, 0 failed**（0.84s） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `nsh check` | 通过：**No type errors in src** |
| `nsh test src/runtime/smoke.test.ts --filter "A62"` | 通过：**1 test: 1 passed, 0 failed**（A62 & A64 客户端路由/参数模拟测试） |

专属测试文件 `crates/cgear-workspace/tests/vcs_branch_refs.rs` 覆盖：
1. `refresh_re_reads_local_refs_without_fetching`：本地裸仓库、另一克隆推送、无隐式 fetch、本地分支与本地跟踪引用更新立即重读。
2. `ref_kind_filtering_and_remote_shadowing_follow_local_matches`：`Local/Remote/All`、混合/远程遮蔽、精确同名碰撞、`includeMatchingRemoteRefs`、带 `/` 远程名、本地查询扩展、同名不同来源去重。
3. `sorting_prioritizes_current_default_and_recency_then_name`：当前分支最前、默认分支次之、默认远程位于其他本地之前、提交时间降序与同名时间按名称升序、混合视图遮蔽。
4. `default_branch_falls_back_to_first_remote_when_origin_absent`：无 `origin` 时首远程 HEAD 回退。
5. `pagination_is_unique_and_stable_across_filtered_pages`：唯一分页、过滤分页、`total_count`/`next_cursor`、越界游标、`limit=0` 尾部。
6. `unicode_search_matches_localized_case_and_composed_forms`：希腊词尾 sigma、ASCII 查询对重音、组合/分解重音与字面匹配。

## 4. 未覆盖项与剩余依赖

1. **共享契约字段缺失（需协调者统一变更 `cgear-contracts` 后再接）**：
   - `GitBranchInfo` 仍缺上游 `isDefault`、`upstreamRef`（完整 ref 而非短名）、`worktreePath`、工作树关联信息等；`GitBranchesSnapshot` 仍缺 `isRepo`、`hasPrimaryRemote`、`isAtRepositoryRoot`、`refsRevision` 等字段。本批仅在不改契约前提下内部消费默认分支用于排序/遮蔽，未伪造新增字段。
   - UI `src/ui/BranchToolbar.tsx` 无默认/当前排序提示或引用来源标注；默认分支字段透传与 UI 展示需协调者与 UI 批次完成。
2. **服务端刷新/广播链路（不属于本文件范围）**：
   - 上游 `listRefs refresh` 之外还有状态广播、远端 HEAD 刷新与自动拉取/轮询负责网络同步；本批只修正 `vcs.rs` 的只读本地语义，未实现或接入广播/poller（A60/A62 剩余部分）。
   - `git_list_branches_filtered` 旧参数 `include_remotes` 映射为 `GitRefKind::All` 且不启用匹配远程，因此默认按混合视图遮蔽；需要完整远程列表的调用方应走 `git_list_branches_paged(..., include_matching_remote_refs=true)`（HTTP/UI 调用方修改由协调者统一评估）。
3. **Unicode 规范化范围**：
   - 因不修改 `crates/cgear-workspace/Cargo.toml`，未引入 `unicode-normalization` 等依赖；当前内置分解表覆盖常见 Latin-1/Extended-A/B、希腊与西里尔字符，非完整 Unicode NFD/组合字符重排（如越南语多音调组合、Hangul、希腊扩展多调符号等）。若需与浏览器 `String.prototype.normalize("NFD")` 完全一致，需协调者批准增加规范化依赖或共享实现。
4. **工作树/分离 HEAD 场景**：
   - 未实现上游 `worktreeBranchPathsCache`、分离 HEAD 下 rebase/bisect 仍在占用分支的 `readOperationBranch` 回退、以及外部 worktree 路径与 `isAtRepositoryRoot` 返回；相关字段与读取链路涉及契约及仓库路径解析，留待后续批次。
5. **未运行的验证**：
   - 未运行全 workspace `cargo test`、未运行真实网络远端/真实 provider CLI、未运行 Web 打包或 Chromium 实测（本批未改服务端、UI 或共享契约）；NSH 仅运行 `nsh check` 与 A62 相关 smoke 过滤用例。

## 2026-12-24 仓库判定与分离 HEAD

复核 `739704f1` 的 `GitVcsDriverCore.ts` 2225–2305、10170–10272。Git 2.53 在 detached HEAD 的 bisect 和 rebase 中返回空的 `%(worktreepath)`。改用 `git worktree list --porcelain -z`，对 detached 工作树读取其私有 gitdir 的 rebase-merge、rebase-apply 或 BISECT_START，避免将正常分离状态当成分支占用。工作树路径仍按 NUL 分隔。

分支快照返回 isRepo、hasPrimaryRemote 与可判定时的 isAtRepositoryRoot。空仓库、非仓库和嵌套目录分开处理。NSH 成功读取到分离状态后不再沿用线程初始分支。分页间当前分支变化时从第一页重读。

真实临时仓库分支测试 9 项通过，含两个变基标记、二分查找标记与普通分离状态。工作区与服务集成 23 项通过。NSH 全量 499 项通过，此后增加分页切换测试并复跑 branchToolbar.test.tsx 9 项通过。release 与打包 Web 的隔离 approval 92 项通过，实际执行关联工作树的 git bisect start 和 reset。变基仅验证状态文件，未执行真实冲突解决。未验证独立 git-dir 的特殊工作目录映射、重复强制检出及非 UTF-8 路径。
