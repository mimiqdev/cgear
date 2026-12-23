# A65 同环境跨页面已确认批注实时合并与删除传播

- **日期**：2026-12-24
- **本地基线**：`0651f63086fc2fa661eb0e9bf0c59cad182bc690`（`0651f63`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，2026-12-22）
- **改动范围**：
  - `src/ui/reviewSession.ts`
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewSession.test.ts`
  - `src/ui/reviewCommitAnnotations.fixture.tsx`
  - `src/ui/reviewCommitAnnotations.test.tsx`
  - `docs/t3/audit/a65-sync.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、共享契约/schema/runtime、依赖、共用文档（`docs/t3/audit/a65-storage.md`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/coverage.md` 等）、`.agents/skills/verify/` 及其他模块。未接触线上服务、真实配置、真实数据库，未重启服务，未再委派子代理，未访问网络。未改 Rust crate，未运行 cargo；如需运行 cargo，本仓库约定为 `cargo test --offline ... -- --test-threads=1`。

## 1. 上游源码核对与本地持久化差异

上游 `/tmp/t3code` 工作树干净，当前提交 `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`perf(server): narrow inherited fork handoff projection reads (#62973)`）。对照如下（`T/` = `/tmp/t3code` @ `739704f1`）：

| 上游位置 | 核对到的事实 | 与本批关系 |
| --- | --- | --- |
| `T/apps/web/src/composerDraftStore.ts:135-173, 184-240, 244-322, 4906-4940, 5053` | 审阅批注存在线程草稿记录 `reviewComments` 中，随整个 composer 草稿以键常量 `COMPOSER_DRAFT_STORAGE_KEY`、版本 `9` 保存到浏览器存储；`createDeferredStorage` 300ms 防抖、`beforeunload` flush；`mergeDraftRecord` / `mergeComposerDraftStates` 按本页相对上次加载/写入的基线合并其他标签页写入；`clearComposerDraftsEnvironment` 按环境清理。未在 `composerDraftStore` 上监听跨页 `storage` 事件做实时同步。 | 本批保留本地每个环境一个键 `cgear.review.session.<encodeURIComponent(environmentId)>` 的紧凑格式（版本 `1`、按线程分桶、只存结构化锚点与草稿，不存完整 diff），保留既有基线合并、环境隔离、容量裁剪和 Web Lock 串行写；在此外新增 `Storage.on("change")` 对**已确认批注**做实时合并/删除传播，草稿不随远程事件写入页面编辑态。 |
| `T/apps/web/src/composerDraftStore.ts:4468-4708` | `addReviewComment` / `setReviewComments` / `removeReviewComment` 对当前线程目标按批注 `id` 替换、批量设置或删除，未持有跨页实时订阅。 | 对应本地 `saveReviewSessionAnnotation` / `removeReviewSessionAnnotations` 及事件合并的三方基线逻辑。删除传播由事件值缺项驱动，并使用删除墓碑阻止迟到快照复活。 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx:220-302, 382-390` | 批注读取自 `useComposerDraftStore` 的线程草稿；刷新时用 `relocateDiffReviewComment` 重定位，提交/删除只改当前线程目标。 | 保留本地 `ChangesTab` 的确认批注/草稿分离、`resolveReviewAnnotations` 安全重定位、显式发送与删除约束；实时事件只刷新 `annotations` 信号，不改 `commentDraft`、`commentTarget`、`activeDraftAnchor` 或 `detachedDraft`。 |
| 本地既有实现（`0651f63` 的 `src/ui/reviewSession.ts` 与 `a65-storage.md`） | 已有按环境/线程/上下文/仓库隔离、`baseline` 合并、Web Locks 跨页写队列、容量上限、损坏容错、预水合删除墓碑；但未注册 `Storage.on("change")`，远端事件不会更新当前页，写入时读取实时 `state.baseline` 而非快照，也没有持续删除墓碑或写入屏障。 | 本批补实时事件订阅、订阅通知、跨页合并与删除传播、迟到事件墓碑、写入快照基线，并保持原有容量/隔离/锚点/发送路径。 |

## 2. 本批改动

### 2.1 `src/ui/reviewSession.ts`

- **实时订阅**：
  - 新增惰性 `ensureStorageSubscription()`，在首次水合、保存/删除或订阅时注册一次 `Storage.on("change", ...)`；`resetReviewSessionStore()` 释放该订阅；宿主没有 `Storage.on` 或注册抛错时安静降级，不影响内存与会话。
  - 事件只处理 `cgear.review.session.<encodeURIComponent(environmentId)>` 键；规范化环境键解码避免冒号/编码碰撞；`key === null`（全局清理）对已加载环境按空状态应用删除；损坏/错误版本/错误身份的事件载荷忽略，不会清空当前页。
  - 通过 `subscribeReviewSessionAnnotations(environmentId, listener)` 暴露环境级订阅；只有确认批注集合实际变化时通知，通知异常被隔离。
- **已确认批注实时合并与删除传播**：
  - 以本页 `baseline`、内存 `local` 和远端 `remote` 做按线程/批注 `id` 的三方合并：本页相对基线有修改或删除的记录保留本地变更；本页未改动的记录接受远端新增/更新/删除；远端删除会更新内存并记录墓碑。
  - 草稿从不从事件值写入内存，也不因事件覆盖当前页打开中的编辑；事件处理会把当前页本地草稿视为待写变更（清除其对应旧基线），下一次本地写入时继续保留本地草稿，不被缺失/不同的远端草稿快照抹去；其他作用域的远端草稿仍按既有草稿合并规则保留。
  - 本地删除与远端接受的删除都会写入按线程/ID 的有界删除墓碑（每环境最多 `16 * 100 = 1600` 条）；墓碑阻止迟到/旧快照事件重新加入已删除批注，直到显式本地保存同 ID（清除该 ID 墓碑）、忘记环境或重置内存。写入合并时额外过滤墓碑记录，避免下一次本地写回把已删除批注重新落盘。
  - 事件处理只更新内存和 `baseline`，不调用 `persistEnvironment` / `Storage.setItem` / `Storage.removeItem`，因此不会形成跨页回写循环。
- **写入并发与既有约束**：
  - `writeReviewChanges` 在快照时捕获 `baseline` 与 `local`，写入后仅把本次 `baseline -> local` 的差异应用到当前 `baseline`（`applyWrittenChanges`），保留写入期间其他页面事件更新的记录，也不再覆盖未落盘的本地草稿/批注编辑。
  - 保留 `MAX_REVIEW_THREADS_PER_ENVIRONMENT = 16`、`MAX_REVIEW_ANNOTATIONS_PER_THREAD = 100`、`MAX_REVIEW_DRAFTS_PER_THREAD = 20`、单条备注/草稿/记录/环境字符上限、环境/线程/上下文/仓库/target/base 隔离、无完整 diff/源文件落盘约束。
  - 记住环境 `forgotten` 标志：忘记环境后忽略旧页面迟到事件，显式本地保存/删除会恢复该环境的本地写入能力。
  - 原有 `parseReviewEnvironmentState`、`pruneReviewEnvironmentState`、`resolveReviewAnnotations` 入口与导出签名不变；`listReviewSessionAnnotations` 仍返回防御性拷贝。

### 2.2 `src/ui/ChangesTab.tsx`

- 新增按环境/线程的实时订阅 effect：调用 `subscribeReviewSessionAnnotations(env, refresh)`，事件到达时在 mounted、环境、线程仍匹配时执行 `annotations.set(listReviewSessionAnnotations(env, tid))`，并在 effect 清理/组件卸载时取消订阅。
- 订阅只刷新已确认批注信号，不触碰 `commentDraft`、`commentTarget`、`activeDraftAnchor`、`detachedDraft` 或草稿存储；当前打开的组合草稿、范围选区和“Draft kept”提示保持原样。发送只取当前 `activeReviewAnnotations()`，发送成功后仍只移除本次 `pendingIds`，不会误删其他页面新写入的批注；锚点解析、键盘/焦点、源码回跳和发送约束沿用原实现。

### 2.3 测试与 fixture

- `src/ui/reviewSession.test.ts`（13 项 = 原 10 + 新 3）：新增本地模拟跨实例 `Storage.on("change")` 的假存储事件层（记录监听器、写入/删除次数、远端写入与仅事件载荷），覆盖：
  1. `merges remote annotation events and propagates deletions without writing back`：远端新增/删除实时合并，环境 B 不串扰，事件不触发任何写/删调用且写状态保持 idle。
  2. `preserves uncommitted edits and blocks late events from resurrecting deleted annotations`：写入前本地待提交批注与远端新增并存；本地草稿不被远端草稿覆盖且下一次保存继续保留；删除后迟到旧快照不能复活，下一次本地保存过滤墓碑后落盘正确。
  3. `late remote events cannot resurrect annotations deleted by another page`：远端页面删除后迟到事件不复活，后续本地保存只含仍存在与新加的批注。
- `src/ui/reviewCommitAnnotations.fixture.tsx`：在 fixture 层拦截 `Storage.on` 与 `Storage.setItem/removeItem`，新增 `fix-remote-add`、`fix-remote-delete`、`fix-remote-stale` 按钮和 `fix-review-writes` 计数显示；远端写入绕过本地计数后发出与另一个页面写入相同形状的存储事件，用于在无头 NSH UI 测试中模拟多实例事件。
- `src/ui/reviewCommitAnnotations.test.tsx`（19 项 = 原 17 + 新 2）：
  1. `live storage events merge and delete annotations without overwriting an open draft or writing back`：页面 A 保存本地批注并打开未保存草稿；模拟页面 B 新增、删除批注；当前页实时出现/移除批注，草稿输入值和目标位置保持，事件期间审查存储写入计数不增加。
  2. `a late storage event cannot resurrect a deleted annotation or rewrite storage`：本页删除批注后重放旧远端事件载荷，批注不复活、存储不重写、下一状态仍正确。
  - 原有 17 项（提交/基点/多仓/过期响应/范围/键盘/源码回跳/标签/线程/环境/重载/损坏恢复）全部继续通过。

## 3. 验证命令与结果（隔离工作树内）

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewSession.test.ts src/ui/reviewCommitAnnotations.test.tsx` | **32 passed, 0 failed**（`reviewSession` 13、`reviewCommitAnnotations` 19） |
| `node scripts/check-repo.mjs` | 通过（`5 structural checks, 0 violations`） |
| `git diff --check` | 通过（无空白错误） |

未修改 Rust/schema/共享契约/依赖；未运行 cargo，未启动或连接线上服务/真实数据库，未重启服务，未做真实 Chromium 运行（Chromium 复测步骤见下节）。

## 4. Chromium 复测步骤（隔离环境，不触碰线上服务）

1. **准备隔离产物与服务**（沿用 `.agents/skills/verify/SKILL.md` 的隔离规则，不触碰 `0.0.0.0:7319` 或 `~/.local/share/cgear/cgear.db`）：
   - 在独立工作树打包：`nsh package . --target web -o .nsh/out/web`。
   - 若需要启动隔离服务，使用临时数据目录和空闲回环端口：`DATA_DIR="$(mktemp -d /tmp/cgear-review-sync-XXXXXX)"`，`./target/release/cgear --data-dir "$DATA_DIR" serve --host 127.0.0.1 --port <空闲端口> --web-dir .nsh/out/web/c-gear --project "$PWD" --max-permission full-access`；记录临时 PID 并在结束后只清理该 PID 和临时目录。也可复用现有隔离审批驱动，但不要连接/改写线上服务或真实库。
2. **打开两个同源页面**：在同一隔离 Chromium 用户上下文打开两个标签页，均配对到上述隔离实例并选中同一环境、同一线程、同一 commit/branch diff（`Changes`）。确认两页都显示相同 diff 行和空白审查面板。
3. **实时新增与草稿保护**：
   - 标签页 A 在某行添加确认批注 `Local note`。
   - 不刷新标签页 B，确认 B 实时出现 `Local note`。
   - 在 B 打开另一行的批注输入框，输入但不要提交 `Unsaved draft`（保持输入框聚焦）。
   - 在 A 再添加一条批注；确认 B 实时出现新批注，且 B 的输入框仍为 `Unsaved draft`、目标行标签未变、未触发表单重置。
4. **实时删除传播**：在 A 删除 B 刚看到的一条批注；确认 B 不刷新即移除该批注，B 中 `Unsaved draft` 仍保留。再在 B 提交该草稿；确认 A 不刷新即出现对应批注。
5. **无回写循环检查**：在被动页 B 的 DevTools Console 先记录对含 `cgear.review.session.` 的 `localStorage` 键的写入计数（可临时包装 `Storage.prototype.setItem/removeItem` 只计数，不改值），然后在 A 新增/删除批注；确认 B 收到实时变化且 B 的审查存储写入计数在接收事件本身时保持为 0，页面标题栏不出现持续的 `Saving locally…` 循环。
6. **迟到/旧快照事件与删除墓碑**：
   - 在 B 的 Console 读取当前含 `cgear.review.session.` 的键和值，保存为 `oldRaw`。
   - 在 A 删除该批注；确认 B 实时移除。
   - 在 B 的 Console 用 `localStorage.setItem(key, oldRaw)` 模拟另一旧页面迟到写回；确认 A/B 界面都不再显示已删除批注（墓碑拦截旧快照）。
   - 在 B 正常新增另一条批注并等待 `Saving locally…` 消失；检查 `localStorage` 中该键不再包含被删除批注的旧 ID/文本；刷新或新开同源页面确认只恢复仍存在的批注。
7. **环境/刷新隔离复核**：切换或重载页面后确认同环境已确认批注仍按原锚点/重定位规则恢复，另一环境不出现这些批注，发送按钮仍只发送当前环境的已确认批注而不发送未提交草稿。记录通过/失败步骤和证据目录；本批未运行此项 Chromium 实测。

## 5. 剩余缺口

1. **真实 Chromium 跨标签页尚未复跑**：本批只在 NSH 0.11.0 无头测试中通过假 `Storage.on` 事件层与 fixture 模拟多实例事件验证；上述 Chromium 步骤待协调者在隔离实例执行并留证。
2. **事件载荷信任边界**：实时合并依赖 NSH `Storage.on("change")` 提供的变更值；按 NSH 0.11.0 文档该值应为事件派发时当前存储值（Web 端 `nsh.js` 也会回读 localStorage）。损坏/错误版本载荷被忽略；若宿主提供与当前存储不一致的旧快照，墓碑仅能拦截本页已登记的删除 ID，不能替代共享 schema 中的跨页删除版本号。
3. **墓碑仅内存且有界**：墓碑每环境最多 1600 条、不写入存储，重载后清空；它们用于拦截本页生命周期内的迟到事件并在下一次本地写入时从存储过滤已删批注。重载后若存储中仍被外部旧写回留下已删记录，在没有任何本地新写入前可能重新水合；后续可考虑在不改共享契约前提下增加存储内删除元数据（当前未改 schema/存储版本）。
4. **草稿仍未实时同步**：按本批范围只实时合并已确认批注；草稿事件不驱动另一页面输入框，远端同槽位草稿修改仍按既有“下一次写入/重载合并”处理，不覆盖当前页未提交编辑。无防抖/`beforeunload` flush、无 T3 主 Composer 草稿统一、无完整 diff 文本落盘。
5. **同时写入串行化仍依赖宿主**：同一环境写队列与跨页 Web Lock 沿用既有实现；缺少 Web Locks 的宿主下真正并发写入仍可能冲突。事件处理本身不写入，不产生回写循环。

## 2026-12-24 主线集成复核

对照 T3 739704f1。隔离 Chromium --approval 共 161 项通过。review-live-add 在同一浏览器配置的第二页确认批注，第一页出现新记录且保留输入中的范围草稿。review-live-delete 在第二页清空后验证第一页移除两项批注。未覆盖跨进程并发写入与宿主崩溃恢复。
