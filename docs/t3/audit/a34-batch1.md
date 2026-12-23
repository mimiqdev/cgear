# A34 模型选项（Batch 1）

## 2026-12-23 主线接线与复测

对照 T3 `739704f1` 的 `apps/web/src/composerDraftStore.ts` 中 `stickyOptionsByModelByProvider` 和 `components/chat/TraitsPicker.tsx`。主线补齐下方独立分支记录的模型切换和本地持久化。

- ChatComposer 在 threadUpdate 被接受且仍为同一连接时记录选项。切换时优先使用目标模型记忆，首次切换可从同实例当前模型继承合法同名值。过滤未声明或失效值，应用目录默认值及 fastMode 缺省关闭规则。
- NSH Storage 使用 `cgear.modelPreferences.<environmentId>`，按实例与模型分别匹配。与最近 8 条列表独立，忘记环境时移除。偏好仅在本机保存。
- `nsh check` 和 `nsh test` 136 项通过。校验跨环境隔离、超过 8 个最近模型后重开、忘记环境清理、布尔值和失效选项。隔离 Web 包配合模拟 Pi 和真实本地测试服务器验证 Alpha High、Beta Low、刷新后 Beta Low、切回 Alpha High，草稿保留且未发送。证据 `2026-12-23T12-34-08-842Z-00c99456-a1e6-4f02-93c8-06df7b708f41`。输入框 22 步，审批 6 步、交接 6 步、重配对 7 步、API 18 步均通过。
- 未验证真实服务商执行参数、跨设备同步、ultrathink 提示词与左右键导航。

## 独立分支记录

日期：2026-12-23
分支：`mmq/d2d6aaf6`（基线 `021a7ab`）
上游参照：`/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
审计项：[delivery-matrix.md](delivery-matrix.md) 阶段 2 · [A34 模型选项](review-ui.md#L46)

## 上游与本地依据

### 上游实现（`T/` = `/tmp/t3code` @ `739704f1`）

- `T/apps/web/src/components/chat/TraitsPicker.tsx`
  - `DefaultBadge`：为默认选项显示 `Default` 徽标
  - `buildUnavailableModelOptionDescriptors`：模型不可用时保留已保存选项为只读展示，不用过期选项覆盖
  - `getSelectedTraits` / `getTraitsSectionVisibility` / `useTraitsSelection`：按模型能力动态组织 select/boolean 选项
  - `readPromptUltrathink` / `ULTRATHINK_IN_BODY_NOTE`：`ultrathink` 提示词前缀与正文联动（本批因 `ChatComposer.tsx` 只读未接入，见剩余依赖）
- `T/apps/web/src/providerModels.ts`
  - `isRuntimeModelDefaultAlias` / `keepsUnavailableModelOptions` / `getProviderModelCapabilities`：区分运行时默认别名与缺失模型
- `T/packages/shared/src/model.ts`
  - `resolveDescriptorChoiceValue`：默认值与无效已保存值解析
  - `withImplicitFastModeDefault`：`fastMode` 无显式选择且无默认值时默认关闭（`false`）
- `T/apps/web/src/components/chat/ProviderModelPicker.tsx`
  - 打开选择器刷新模型目录、保留锁定/不可用模型、按环境隔离偏好

### 本地基线（`C/` @ `021a7ab`）问题定位

1. **选项逻辑散落在组件内，缺少统一纯函数解析与守卫**
   - `C/src/ui/ModelPicker.tsx` 原先内联处理布尔/枚举判断、默认值与已保存值格式化，没有独立的选项辅助模块，也没有面向作用域切换的回调校验。
2. **默认值与失效/未知选项处理缺陷**
   - 选项列表未标注 `Default` 徽标；未校验 `option.default` 是否仍在 `option.values` 内。
   - `fastMode` 布尔选项在 `values` 为 `[true, false]` 且无 `default` 时，会误取 `values[0]`（`true`）而非关闭（`false`）。
   - `toBooleanValue("turbo")` 通过 `Boolean("turbo")` 将任意非法字符串静默误判为 `true`。
   - 已保存的失效枚举值被直接前置进可点击选项按钮，与有效值混淆；重复选项 ID 或重复值未去重；`values: []` 会渲染空区域且未保留已保存值。
   - `model` 从目录消失（非 `default` / `antigravity-default`）时，`hasAuthoritativeModelOptions` 为 `false`，会错误回退到调用方可能过期的 `props.effortValues` / `props.modelOptions` 并展示可编辑按钮。
   - Rust 侧 `crates/cgear-contracts/src/provider.rs:116` 对 `ProviderModelInfo.options` 使用 `#[serde(default, skip_serializing_if = "Vec::is_empty")]`，服务端模型清空选项时 JSON 会省略 `options` 字段；原逻辑仅判断 `activeModelInfo()?.options !== undefined`，会在精确命中目录模型时错误回退到旧 `props.effortValues`。
   - `effortSuffix` 忽略了 `effort` 和 `variant` 选项 ID，且在已保存值为 `""` 或无效值时会展示错误后缀。
3. **实例能力与回调/切换隔离不足**
   - 未向用户提示 `capabilities.sessions.supportsModelSwitchInSession === false`、`supportsRuntimeModeSwitchInSession === false` 或服务商禁用/不可用/错误状态。
   - `handleRuntimeModeChange` 未校验 `allowedRuntimeModes`，且选项开关/按钮/选择回调未校验 `props.disabled` 与渲染时捕获的作用域键（环境 + 实例 + 模型）。
   - 弹窗保持打开时若切换 `environmentId`，未对新环境触发 `refreshModelCatalog`。

## 本批改动

严格限定在 `src/ui/ModelPicker.tsx`、独立选项辅助模块、专属测试与本记录（未修改 `ChatComposer.tsx`、`src/runtime/`、`verify`、共享契约、schema、Rust crates、其他任务文件或路线图）：

- 新增 `src/ui/modelPickerOptions.ts`
  - 提供纯函数选项解析 `resolveModelOptionsState`：按 `(environmentId, instanceId, model)` 生成长度前缀 `scopeKey`（防止分隔符碰撞），区分精确目录模型、运行时默认别名（`default` / `antigravity-default`）与已移除/不可用模型。
  - 处理 Rust serde 省略空 `options`：精确命中目录模型时即视为权威声明（`options ?? []`），阻止过期 `props.effortValues` / `props.modelOptions` 泄漏。
  - 选项与选项值去重（保留顺序）；校验 `option.default` 有效性；`fastMode` 无显式选择且无有效默认值时默认 `false`（对齐 T3 `withImplicitFastModeDefault`）。
  - 严格布尔解析 `parseBooleanOptionValue`（仅接受 `boolean` 或大小写不敏感 `"true"`/`"false"`），避免把 `"turbo"` 等非法字符串 coerce 为 `true`。
  - 失效已保存值标记 `savedValueInvalid` / `savedValueDisplay`：枚举选项不误高亮任何有效按钮，主 `effortSuffix` 返回 `null`，允许点击有效项（含默认项）修复；`values: []`、未知选项与不可用模型已保存选项统一汇总到 `savedUnknownOptions`（含原因分类）。
  - 支持 `effort` 与 `variant` 作为主 effort 后缀来源；重复 `selection.options` 沿用后写覆盖，与 `ChatComposer.tsx:661-667` 一致。
  - 解析实例状态与能力提示：`providerNotice`（禁用/不可用/错误）、`modelSwitchRequiresRestart`、`runtimeModeSwitchRequiresRestart`。
  - 新增回调守卫 `validateModelOptionChange`、`validateLegacyEffortChange`、`validateRuntimeModeChange`：校验 `scopeKey` 一致、模型可用、值合法、布尔/字符串规范类型及 `allowedRuntimeModes` 上限。
- 修改 `src/ui/ModelPicker.tsx`
  - 接入 `modelPickerOptions.ts`，移除重复内联选项逻辑；保留 A26 全部能力（按环境隔离收藏、长度前缀模型键、严格实例查找、打开/手动刷新、`Unavailable` 徽标、错误横幅与重试）。
  - 选项列展示服务商状态提示、不可用模型只读提示（`model-picker-model-unavailable-notice`）、会话重启能力提示（`model-picker-model-switch-note`、`model-picker-runtime-switch-note`）、默认值徽标（`Default` / `Def: Off|On`）、失效选项警告（`Saved: <val> (unsupported)`）以及 `Saved options` 标题（保留既有 `Saved: <key>=<display>` 文本格式）。
  - 所有交互控件与回调绑定 `props.disabled` 与行级捕获 `scopeKey`，切换环境且弹窗保持打开时自动刷新新环境目录。
- 专属测试（全部使用隔离假 fetch / NSH `network` stub，未接触线上服务、DB 或真实 CLI）
  - 新增 `src/ui/modelPickerOptions.test.ts`（10 项单元测试）
  - 扩展 `src/ui/modelPicker.fixture.tsx` 与 `src/ui/modelPicker.test.tsx`（保留全部 A26 断言，新增默认值徽标随刷新变化、选项修改与规范回调类型、刷新缩窄选项导致失效告警与点击默认项修复、能力提示显隐、不可用模型只读且不泄漏旧 `effortValues`、省略 `options` 模型不泄漏旧 `effortValues`、碰撞实例/模型选项隔离、禁用触发器拒绝点击）

## 验证命令与实际结果

| 命令 | 结果 |
|---|---|
| `nsh check` | 通过（`✓ No type errors in src`） |
| `node scripts/check-repo.mjs` | 通过（`✓ check-repo passed (5 structural checks, 0 violations)`） |
| `nsh test src/ui/modelPickerOptions.test.ts` | 通过（`10 tests: 10 passed, 0 failed`） |
| `nsh test src/ui/modelPicker.test.tsx` | 通过（`1 test: 1 passed, 0 failed`） |

说明：
- 首轮 `nsh check` 捕获到 `ModelPicker.tsx` 误删 `ModelPickerProps` 所需的 `ProviderModelOption` 类型导入，已恢复。
- 首轮 `nsh test src/ui/modelPicker.test.tsx` 全部业务断言通过，仅末尾禁用态断言因 `nsh/test` 对 disabled 按钮执行 `app.press` 直接抛错（`id:model-picker-trigger is disabled`），已改为捕获并断言错误信息包含 `"disabled"` 且弹窗保持关闭。

## 持久化接线缺口（只读核查，供协调者排期）

以下问题位于禁止修改的 `ChatComposer.tsx`、`src/runtime/` 及契约/服务端文件，本批仅如实报告：

1. **模型切换丢失非 effort 选项与新模型默认值**
   - `src/ui/ChatComposer.tsx:1730-1752`（`changeModel`）仅通过 `logic.ts::primaryEffortOption` 处理单个主 effort 选项，且调用 `withModelOption` 后覆盖其他所有选项（如 `fastMode`、`serviceTier`、`contextWindow`），也未应用新模型声明的其它选项默认值。
2. **缺少按 `(environmentId, instanceId, model)` 的粘性选项持久化**
   - `src/ui/ChatComposer.tsx:1764-1781`（`changeModelOption`）会将当前线程更新提交 `threadUpdate` 并调用 `registry.recordModelUsage`，而 `src/runtime/registry.ts:1463-1513` 仅持久化：
     - `cgear.recentModels.<env>`（`src/runtime/storage.ts:109`、`885-894`）：只保存 `{ instanceId, model, usedAt }`，**不含 `options`**。
     - `cgear.projectModels.<env>`：按 `projectId` 保存单条最后使用的 `ModelSelection`，**没有** T3 风格的按 `(env, instanceId, model)` 粘性选项记录。
3. **收藏偏好仅存客户端 `localStorage`**
   - `src/ui/ModelPicker.tsx` 的收藏键 `cgear.ui.favoriteModels.<env>` 仅在浏览器 `localStorage`（含内存回退）中保存，未接服务端 settings API 同步，跨设备不共享。
4. **Rust serde 省略空 `options` 造成协议歧义**
   - `crates/cgear-contracts/src/provider.rs:116` 使用 `skip_serializing_if = "Vec::is_empty"`，`src/ui/ChatComposer.tsx:660`、`3051` 又将空数组转为 `undefined`（`modelOptions().length > 0 ? modelOptions() : undefined`）。本批已在 `ModelPicker` 内部通过“精确命中目录模型即权威”规避，但建议协调者在后续契约/UI 清理中明确 `options` 空数组语义。
5. **契约缺少选项描述与选择项元数据**
   - `crates/cgear-contracts/src/provider.rs:83-99` 与 `src/contracts.ts:95-108` 已定义 `ProviderOptionChoice`（含 `label`、`description`、`isDefault`），但 `ProviderModelOption` 仍只有 `{ id, values, default? }`，缺少选项描述、类型及 `promptInjectedValues`。

## 未覆盖项与剩余依赖

1. **`ultrathink` 提示词联动**（`review-ui.md` A34 核心差距）
   - 需要 `ChatComposer.tsx` 传入 `promptUltrathink` 与 `onPromptEdit`，并在 `ModelPickerProps` 扩展对应回调与 `chromatic frame` 视觉表现；同时需契约或供应商层明确哪些模型支持 prompt 注入 effort。
2. **模型选项键盘导航与滚动可见性**
   - 当前弹窗内模型列表已支持方向键高亮，但选项列（开关/枚举按钮）未做专门的左右方向键切换（如 T3 `onFocusEffort` / `ArrowLeft` 回搜索框）与滚动入视口联动；待 `ChatComposer` 与弹窗焦点域统一批次补齐。
3. **未运行项**
   - 未运行 `cargo test`（本批未修改 Rust crates）。
   - 未运行未触及模块的其他 `nsh test` 文件；未在真实打包 Web UI / Chromium 或真实 `cgear-server` 上进行手工实机验证（本批验证范围是 NSH 测试运行时 + 隔离假 `network` stub）。
   - 未修改 `docs/t3/audit/delivery-matrix.md` 与 `docs/t3/audit/ROADMAP.md`，由协调者统一更新。
