# A26 模型目录（Batch 1）

**2026-12-23 主线校正**　对照 T3 739704f1 的 modelSelection.ts 和 ChatComposer.tsx。输入框和选择器共用严格按实例的查找。重配、全量刷新清除旧目录，重连和手动刷新按同一请求顺序处理，失效连接的响应不得覆盖当前目录。nsh check、nsh test 共 90 项通过。隔离打包 Web 的 Chromium --composer 共 17 步通过，含 503、重试成功与草稿保留。截图见本机 verify 记录 2026-12-23T11-55-56-742Z-e9f18cd7-f04b-4a41-be60-40e72d00cb2f/model-picker-recovered.png。以下为独立分支记录。

日期：2026-12-23
分支：`mmq/4d492db1`（基线 `ca2c5d5`）
上游参照：`/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
审计项：[delivery-matrix.md](delivery-matrix.md) 阶段 2 · [A26 模型目录](review-runtime.md#L26)

## 上游与本地依据

### 上游实现（`T/` = `/tmp/t3code` @ `739704f1`）

- `T/apps/web/src/components/chat/ProviderModelPicker.tsx`
  - 打开选择器时触发目录刷新（`refreshModelCatalog`）
  - 保留被禁用或锁定服务商的已选模型
- `T/apps/web/src/components/chat/ProviderModelPicker.logic.ts`
  - `retainedModelWhileProviderLocked`
- `T/apps/web/src/components/chat/ModelPickerContent.tsx`
  - 按环境读取/切换收藏（`useEnvironmentModelPreferences`、`useToggleEnvironmentModelFavorite`）
  - 按实例区分模型选项、展示 `Unavailable` 徽标
- `T/apps/web/src/components/chat/ModelListRow.tsx`
  - 不可用模型行展示 `Unavailable` 徽标
- `T/apps/web/src/components/chat/modelPickerKeys.ts`
  - `modelPickerModelKey` 使用长度前缀 `model:${instanceId.length}:${instanceId}${slug}`，防止 `instanceId`/`modelId` 含分隔符时碰撞
- `T/apps/web/src/hooks/useSettings.ts`
  - 收藏偏好按 `environmentId` 隔离（`useToggleEnvironmentModelFavorite`、`useEnvironmentModelPreferences`）

### 本地基线（`C/` @ `ca2c5d5`）与问题定位

1. **跨环境与跨实例隔离缺失**
   - `C/src/ui/ModelPicker.tsx` 原先使用全局存储键 `cgear.ui.favoriteModels` 和简单拼接键 `${instanceId}:${modelId}`，切换环境会串收藏，含 `:` 的实例/模型 ID 会发生键碰撞。
   - `C/src/ui/ModelPicker.tsx` 原先调用 `C/src/ui/logic.ts` 的 `modelsForInstance`（当 `modelsByProvider[id]` 为显式 `[]` 时仍回退旧 `provider.models`）和 `modelLabelForSelection`（内部 `findModelInfo` 会跨服务商扫描同名模型，造成标签泄漏）。
   - `C/src/runtime/registry.ts` 原先在 `refreshProviders` 中未同步空模型数组与已移除实例的 `modelsByProvider` 缓存；`refreshProvider` 未校验返回 `descriptor.instanceId` 是否匹配目标实例；返回对象未深拷贝，调用方修改可能污染 store。
2. **刷新后能力与可选参数不同步**
   - `C/src/runtime/registry.ts` 的 `loadModels` 原先仅调用 `store.setModels(id, models)`，未同步更新 `store.providers()` 中该实例的 `models` 字段。
   - `C/src/ui/ModelPicker.tsx` 原先仅信任 `props.modelOptions`，当刷新更新或清空模型 `options` 后不能直接同步 active store 中该 `(instanceId, model)` 的最新可选参数，且 `options: []` 时会错误回退到旧 `props.effortValues`。
3. **旧响应覆盖新选择/新目录状态**
   - `C/src/runtime/registry.ts` 的 `refreshProviders`、`refreshProvider`、`loadModels` 原先缺少请求序号与环境 epoch 守卫，并发/乱序响应或旧错误会覆盖较新的能力、模型与状态。
   - `C/src/runtime/registry.ts` 的 `recordModelUsage` 原先在 `await recordRecentModel(...)` 后无条件写回 `recentModelsByEnv` 并执行 `saveLastModelForProject`，旧选择晚返回会覆盖新选择，且可能在 `forgetEnvironment` 后重新写入。
4. **加载失败与重试缺失**
   - `C/src/runtime/registry.ts` 原先没有按环境/实例跟踪模型目录加载状态、错误和刷新时间。
   - `C/src/ui/ModelPicker.tsx` 原先打开时不触发刷新、无手动刷新按钮、无加载提示、无失败横幅或重试按钮；加载失败且无缓存时会误报 `No matching models`。

## 本批改动

仅修改以下文件（未改审批、输入框、共享契约、schema、其他任务文件或路线图）：

- `src/runtime/registry.ts`
  - 新增 `ModelCatalogPhase`、`ModelCatalogStatus` 类型与响应式 `modelCatalogStatuses` signal。
  - 新增 `getModelCatalogStatus(environmentId, instanceId?)`、`getProviderModels(environmentId, instanceId)`（严格按 `(env, instance)` 查询，显式 `[]` 不回退旧 `provider.models`）和 `refreshModelCatalog(environmentId, instanceId?)`。
  - 新增深拷贝辅助（`cloneProviderDescriptor`、`cloneProviderModelInfo`、`cloneProviderModelOption`），且返回值与 store 内部对象分离。
  - 新增 `environmentStateEpoch`、全局递增 `catalogRequestSeq` 与环境/实例请求及已应用序列映射；在 `forgetEnvironment`、`clearEnvironmentCredential` 和 re-pair 时重置对应环境状态（`resetEnvironmentCatalogState`）。
  - `refreshProviders`：跟踪 `loading`/`ready`/`error` 状态与 `refreshing` 标记；忽略过期或被重连/遗忘替代的响应和错误；合并时保留更新的每实例 `refreshProvider`/`loadModels` 结果；对未被更新覆盖的实例同步 `modelsByProvider`（含空数组 `[]` 和已移除实例清理），并把已生效且无更新飞行请求的实例状态更新为 `ready` 或移除。
  - `refreshProvider`：校验返回 `descriptor.instanceId === instanceId`，忽略被更新实例请求或已生效 `refreshProviders` 替代的响应和错误，成功时通过 `store.upsertProvider` 原子同步能力、状态与模型。
  - `loadModels`：同上序列与 epoch 守卫；若实例描述符已存在则调用 `store.upsertProvider({ ...existing, models })`，使 `providers` 与 `modelsByProvider` 同步。
  - `recordModelUsage`：按环境与 `(env, projectId)` 递增写序号并校验 epoch，防止旧选择晚返回覆盖 `recentModelsByEnv` 或 `saveLastModelForProject`。
- `src/ui/ModelPicker.tsx`
  - 收藏存储改为按 `environmentId` 隔离（`cgear.ui.favoriteModels.${encodeURIComponent(environmentId)}` + 按环境 `Map` 内存回退），切换环境即时刷新收藏且无遗留迁移 shim（符合 `AGENTS.md`）。
  - 模型键改为长度前缀 `model:${instanceId.length}:${instanceId}${modelId}`，消除含 `:` ID 的碰撞。
  - 新增严格本地 lookup `modelsForInstanceStrict` 与 `activeModelInfo`，`triggerLabel` 不再跨实例回退。
  - 新增 `hasAuthoritativeModelOptions` / `effectiveModelOptions` / `effectiveSelectedOptions`：当 active store 中当前模型明确声明 `options`（含 `[]`）时优先使用最新目录参数，不回退到旧 `props.effortValues`；已保存但不再受支持的参数继续在 `Saved:` 中展示，不静默丢弃。
  - 为不可用/已禁用/错误服务商模型及刷新后消失的当前已选模型显示 `Unavailable` 徽标，保留用户当前选择。
  - 切换 `environmentId` 时重置搜索词、服务商筛选为 `all` 及高亮索引；打开弹窗时触发后台 `refreshModelCatalog(envId)`。
  - 搜索栏增加刷新按钮（`model-picker-refresh`），筛选具体实例时调用 `refreshModelCatalog(envId, instanceId)`（`POST /api/providers/:id/refresh`），否则刷新全部。
  - 增加加载条（`model-picker-loading`）、错误条及重试按钮（`model-picker-error`、`model-picker-retry`）和空错误态重试按钮（`model-picker-empty-retry`）；刷新失败时保留已缓存模型列表。
- 专属测试（隔离假 fetch / NSH `network` stub，未接触线上服务、DB 或真实 CLI）：
  - `src/runtime/modelCatalog.test.ts`
  - `src/ui/modelPicker.fixture.tsx`
  - `src/ui/modelPicker.test.tsx`

## 验证命令与实际结果

| 命令 | 结果 |
|---|---|
| `nsh check` | 通过（`✓ No type errors in src`） |
| `node scripts/check-repo.mjs` | 通过（`✓ check-repo passed (5 structural checks, 0 violations)`） |
| `nsh test src/runtime/modelCatalog.test.ts` | 通过（`4 passed, 0 failed`） |
| `nsh test src/ui/modelPicker.test.tsx` | 通过（`1 passed, 0 failed`） |
| `nsh test src/runtime/rePair.test.ts` | 通过（`7 passed, 0 failed`） |
| `nsh test src/runtime/smoke.test.ts` | 通过（`25 passed, 0 failed`） |
| `nsh test src/ui/logic.test.ts` | 通过（`6 passed, 0 failed`） |

说明：首次运行 `modelCatalog.test.ts` 捕获到两处真实缺陷并已修复：
1. 返回的描述符/模型数组与 store 共享内部对象引用，调用方修改会污染 store；已改为返回独立深拷贝。
2. `refreshProviders` 生效后未同步更新已被其覆盖实例的旧 `loading` 状态，导致更早发起的 `refreshProvider` 被丢弃后该实例卡在 `loading`；已改为在 `refreshProviders` 原子更新时同步更新/清理被覆盖实例状态。

## 未覆盖项与剩余依赖（供协调者跟进）

以下内容超出本批文件边界（`src/runtime/registry.ts`、`src/ui/ModelPicker.tsx` 及专属测试），未修改：

1. **共享逻辑 `src/ui/logic.ts` 仍有跨服务商回退**
   - `findModelInfo`（约 L224–L234）在目标 `instanceId` 找不到模型时会遍历其他 `provider.models`；`modelsForInstance` 在 `modelsByProvider[id]` 为显式 `[]` 时会回退 `provider.models`。本批已在 `ModelPicker.tsx` 与 `registry.ts` 内部绕开，但 `ChatComposer.tsx` 的 `modelInfo` / `changeModel` 仍调用 `logic.ts` 辅助函数，需后续单批修复 `logic.ts`（并同步调整 `ChatComposer.tsx`）。
2. **`src/runtime/environmentStore.ts` 的 `setProviders`**
   - `setProviders` 仅在 `provider.models.length > 0` 时写 `modelsByProvider`。本批已在 `ClientRegistry.refreshProviders` 中显式补写 `setModels(..., [])`，若 `supervisor.ts` 的 `refreshMetadata` 也需要空目录清理与序列防覆盖，需协调者统一协调 `environmentStore.ts` 与 `supervisor.ts`。
3. **A26 上游其余能力（需共享契约/schema/服务端改动）**
   - 自定义模型定义/编辑/删除与持久化（`customModels`）
   - 模型隐藏、排序与项目/线程作用域可用范围（`hiddenModels`、`modelOrder`）
   - 服务商强调色/图标（`ProviderAccentColorPicker`）与多实例动态增删、凭据重载（与 A52 联动）
   - 收藏偏好服务端持久化（目前按环境保存在客户端 `localStorage` / 内存回退，跨设备不同步）
4. **未实测项**
   - 未运行 `cargo test`（本批未修改 Rust crates）。
   - 未在真实打包 Web UI / 浏览器或真实 `cgear-server` 上进行手工交互与键盘焦点实测（`modelPicker.test.tsx` 覆盖了 NSH 测试运行时下的渲染与点击交互）。
   - 未修改 `docs/t3/audit/delivery-matrix.md` 与路线图，由协调者统一更新。
