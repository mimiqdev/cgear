# A72 终端字号缩放、重置与本机偏好

- **日期**：2026-12-24
- **本地基线**：`b881ec2d02b069639e9eb5e806f518ef67d0f7dc`（`b881ec2`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **工作树/分支**：独立任务工作树（`mmq/a7d90339`）；本文件随实现提交，提交 SHA 见最终交付报告
- **改动范围**：
  - `src/ui/TerminalTab.tsx`（终端字号/行高响应式接入、紧凑底部控制栏、边界/重置、本机偏好读写、移动端意图清理）
  - `src/ui/terminalFont.ts`（新增纯逻辑：字号边界与步进、行高推演、本机存储容错读写）
  - `src/ui/terminalFont.test.ts`（新增 6 项纯逻辑测试）
  - `src/ui/terminalFont.fixture.tsx`、`src/ui/terminalFont.test.tsx`（新增专属隔离无头 UI 夹具与 3 项测试）
  - `docs/t3/audit/a72-font.md`（本记录）
- **未改动范围**：`src/ui/terminalTheme.ts`（调色板无需调整）、`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、其他 UI 模块（含 `SettingsDialog.tsx`、`ChatComposer.tsx`、`RightPanel.tsx`、`workspaceLayout.ts`）、共享键位配置、验证脚本、依赖与共享文档（`docs/t3/coverage.md`、`docs/t3/architecture.md`、`docs/t3/audit/ROADMAP.md` 等）。未引入旧版本垫片或兼容分支；保留 Direct-IP 配对、现有终端业务与 A29/A72/A73/A74 既有交互。未触碰线上服务、真实配置或数据库，未重启、未再委派子代理。

## 1. 上游与 NSH 能力核对

| 依据 | 关键语义 | 本批对齐方式 |
| --- | --- | --- |
| `/tmp/t3code/packages/contracts/src/settings.ts:210-218,562-566`；`/tmp/t3code/apps/web/src/appearanceFonts.ts:22-39`；`/tmp/t3code/apps/web/src/components/settings/TypographySettings.tsx:185-223,465-474` | 独立终端字号 `fontSizeTerminal` 为 8–20 的整数、默认 12；非高级排版模式下终端字号跟随代码字号默认 13；设置页终端字号选择器只列出整数边界，值非默认时显示重置按钮，重置回默认并持久化。 | `terminalFont.ts` 采用 T3 终端字号整数边界 `8..20`、步进 `1`，并保留下行 C-Gear 既有有效基线 `13`（对应 T3 非高级模式经代码字号得到的 13），重置回 `13` 并写入本机偏好；越界值夹到边界，非法值回退默认。 |
| `/tmp/t3code/apps/web/src/components/settings/TypographySettings.tsx:544-572`；`/tmp/t3code/apps/web/src/clientPersistenceStorage.ts:5-30`；`/tmp/t3code/apps/web/src/hooks/useSettings.ts:124-185,187-256` | 终端字号是客户端本机设置，浏览器持久化在 `localStorage`；重置写回默认值而非仅临时改 UI；客户端设置在重新加载/挂载时恢复。 | 使用 `TerminalTab` 既有同步 `TerminalStorageLike`（默认 `resolveTerminalStorage()`）在 `cgear.ui.terminalFontSize` 读写纯数值字符串；组件挂载/重挂载时读取并规范化，重置写回默认值；不修改共享契约、服务端设置或 runtime。 |
| `/tmp/t3code/apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:153-183,804-810`；`/tmp/t3code/apps/mobile/src/features/terminal/terminalPreferences.ts:1-13`；`/tmp/t3code/apps/mobile/src/lib/appearancePreferences.ts:65-128,240-246`；`/tmp/t3code/apps/mobile-nitro/src/features/terminal/ThreadTerminalScreen.tsx:519-522,575-592`；`/tmp/t3code/apps/mobile-nitro/src/state/preferences.logic.ts:42-62` | 移动终端菜单提供内联 `A- <下一字号>` / `A+ <下一字号>`，按步进限制在最小/最大值，到达边界禁用；字号为移动本机偏好（空值回退默认），持久化值需有限且规范化；`A-`/`A+` 不经过 PTY 输入。 | 底部控制栏提供 `A-`、当前字号、`A+`、`Reset`；无障碍名给出下一目标字号（如 `Decrease terminal font size to 12 px`），到达 `8`/`20` 禁用相应按钮；只改本机显示状态，不用作终端输入或快捷键。 |
| `/tmp/t3code/apps/mobile/src/features/settings/appearance/sections/TerminalAppearanceSection.tsx:18-54` | 移动外观设置可关闭自定义字号，回退到派生默认值；字号变化只更新显示偏好。 | C-Gear 只提供终端页内控制与 `Reset` 回默认（默认时禁用）；不新增设置页字号滑杆、字体族或基础字号联动，保留当前范围约束。 |
| `nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5744-5776`；只读核对 `nsh-base-0.10.1/src/term/mod.rs:49-61,638-652` 与 `nsh-base-0.10.1/tests/base/term.rs:420-495` | `Terminal` 暴露响应式 `fontSize`（默认 13）与 `lineHeight`（默认 18）；字体/行高变化触发内部 `fit_cells`，再按稳定后的网格通过 `onResize` 报告，不需要手动算 cols/rows 或重挂载终端。 | `TerminalPane` 将 `fontSize`/`lineHeight` 直接传给 `Terminal`；行高按既有基线 `13pt → 18pt` 比例推演（8→11、13→18、16→22、20→28）。字号变化沿用既有 `onResize → handleResize → registry.resizeTerminal` 路径，不直接调用 resize、不重放/改写历史、不重建终端实例。 |
| `nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5729-5742` | `TerminalRef` 仅提供 `write/reset/text/focus/clearInput`，不提供字号查询或字体设置接口。 | 字号状态由 `TerminalTab` 持有；`Terminal` 重挂载时通过同一 props 恢复。测试以输出文本 span 的 `fontSize` 验证实际生效字号；无头 `spanStyle` 不返回终端行高，行高由纯逻辑测试覆盖。 |

## 2. 本批实质改动

### 2.1 字号/行高逻辑与本机偏好（`terminalFont.ts`）

- 常量：`TERMINAL_FONT_SIZE_STORAGE_KEY = "cgear.ui.terminalFontSize"`、默认 `13`、边界 `8..20`、步进 `1`、默认行高 `18`。
- `normalizeTerminalFontSize`：缺失/空串/非数值/非有限值回退默认 `13`；数字字符串与空白字符串可解析；按步进取整后夹到 `8..20`。
- `stepTerminalFontSize`：先规范化当前值，再向目标方向步进并再次夹紧；在边界按同一方向不会越界。
- `terminalLineHeightForFontSize`：按 `round(size * 18 / 13)` 推演行高（`13→18`、`8→11`、`20→28`），非法字号按默认基线计算。
- `readTerminalFontSize`：无存储对象、无键、空串、损坏字符串（如 `{bad`、`NaN`、`Infinity`）回退默认；`999`/`0` 夹到最大/最小；读取抛错（隐私模式/存储异常）回退默认且不抛出。
- `writeTerminalFontSize`：规范化后写字符串；无存储或写入抛错时仍返回当前会话采用的字号，不阻塞 UI 或污染错误横幅。

### 2.2 终端页交互与隔离（`TerminalTab.tsx`）

- **响应式字号**：`TerminalTab` 持有 `terminalFontSize` 信号（初始从本机偏好读取）与派生 `terminalLineHeight`；通过 `TerminalPane` 传入 `Terminal` 的 `fontSize`/`lineHeight`。环境/线程切换不重置字号，因为它是本机显示偏好；重挂载时从存储恢复。
- **可访问控制栏**：终端存在时在窗格区下方、390px 移动按键栏上方渲染紧凑底部工具栏 `terminal-font-controls`（`role="toolbar"`、`aria-label="Terminal text size"`），包含 `A-`、`13 px` 状态文本（`role="status"`、`aria-live="polite"`）、`A+`、`Reset`。按钮带明确无障碍名（含下一目标字号），边界处禁用 `A-`/`A+`，默认值处禁用 `Reset`。控制栏不随窄布局换行溢出，位于网格之后、移动按键栏之前，不遮挡按键栏。
- **不改写 Tab 顺序**：新控件在 DOM 顺序中位于侧栏/终端网格之后，既有工具栏、侧栏与窗格 chrome 的 Tab 序号保持不变；既有 `terminalTab.test.tsx`/`terminalMobileKeys.test.tsx` 未修改并全部通过。未注册任何全局/常驻 `keymap` 快捷键。
- **不产生 PTY 输入/历史副作用**：字号按钮只更新本地信号与存储；若存在待定移动修饰键/在途粘贴，调用既有 `resetMobileKeyIntent()` 清理（与打开查找/切窗格一致），不调用 `sendTerminalInput`、`clearTerminalHistory`、`restartTerminal`、`deleteTerminal`。只读观察者/已退出终端仍可调整显示字号（不依赖 `canOperate`）；终端输出游标和 `apiRevision` 不变，故不重放/改写历史。
- **使用既有尺寸路径**：字号/行高变化由 NSH `Terminal` 自身重排并经 `onResize` 触发 `handleResize`，继续校验当前上下文与布局并用去重后的 `registry.resizeTerminal` 上报；未新增手动 resize 或伪造尺寸。
- **视觉与布局**：控制栏为 `shrink-0` 单行/可换行紧凑布局，使用 `border-t` 与窗格区/移动栏分隔；390px 下网格、控制栏、移动按键栏自上而下不重叠，按钮与状态均在视口内。

### 2.3 专属测试与夹具

- `src/ui/terminalFont.test.ts`（6 项）：
  1. 默认 13、边界 8/20、步进 1、默认行高 18 与存储键；
  2. 规范化：有效/边界/小数/数字字符串与空白、非法值回退；
  3. 步进：上/下边界、非整数当前值与非法当前值；
  4. 行高推演：8/13/16/20、越界与非法值；
  5. 存储读取：缺失、合法、空白、越界夹紧、损坏字符串；
  6. 存储写入规范化、无存储及读/写抛错容错。
- `src/ui/terminalFont.fixture.tsx`：独立内存注册表/网络 stub/单环境与单线程、内存布局/字号存储（可切读写失败与注入损坏/越界原始值）、终端输出/颜色输出/退出/观察权限切换、重挂载、日志与 PTY 输入日志，不连接线上服务、真实配置或 DB。
- `src/ui/terminalFont.test.tsx`（3 项）：
  1. 可访问控制与持久化：初始 13/18、按钮无障碍名与禁用态；放大到 14 后输出文本实际 `fontSize` 14、行高纯逻辑对应、本机存储 `14`、既有 `resize|` 日志新增、PTY 输入不变、输出只出现一次且无 `clear`/`restart`/`delete`；递减到最小 8 禁用 `A-`，递增后 `Reset` 回到 13 且存储写回；递增到最大 20 禁用 `A+`，再次验证无 PTY 输入、无历史改写、无重复输出。
  2. 390px 窄布局与只读/修饰隔离：网格、字号栏、移动按键栏均位于 390px 视口内且自上而下不重叠，四个字号控件可点且无溢出；锁存 `ctrl` 后点 `A+` 不产生任何 PTY 输入并清除锁存；切只读观察者后按键栏隐藏但字号控件仍可用，连续调整字号不产生 PTY 输入、不触发 `clear`/`restart`/`delete`、输出仍只一份。
  3. 重挂载与偏好容错：调到 16 后重挂载恢复 16 与实际字体；`Reset` 到 13 后重挂载仍 13；注入 `{bad` 后重挂载回退 13 并可被下一次递增写回 14 修复；注入 `999` 重挂载夹到 20（`A+` 禁用）；注入 `0` 重挂载夹到 8（`A-` 禁用）；开启写失败后内存仍可调到 14 而存储保持 13 且不出现错误文案，恢复写后再递增持久化 15；开启读失败重挂载回退 13 且不覆盖仍为 15 的存储，关闭读失败重挂载恢复 15。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存假 registry/网络 stub、固定终端方法、内存存储与 NSH 无头引擎；未连接线上服务、真实配置或数据库，未重启、未委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalFont.test.ts src/ui/terminalFont.test.tsx src/ui/terminalTab.test.tsx src/ui/terminalMobileKeys.test.ts src/ui/terminalMobileKeys.test.tsx src/ui/terminalPanes.test.ts src/ui/terminalContext.test.ts src/ui/terminalFind.test.ts` | 通过：**62 passed, 0 failed**（6 + 3 + 18 + 9 + 3 + 11 + 6 + 6） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

既有回归：`terminalTab.test.tsx` 原 18 项（工具栏/窗格/侧栏固定 Tab 顺序、窄 390px 四窗格、拖拽与键盘比例、A29 上下文、A72 查找、A73 重连/清屏/只读）未修改且全部通过；`terminalMobileKeys.test.tsx` 3 项与 `terminalMobileKeys.test.ts` 9 项、`terminalPanes.test.ts` 11 项、`terminalContext.test.ts` 6 项、`terminalFind.test.ts` 6 项全部通过。

## 4. 未覆盖项、差异与剩余依赖

1. **仅终端页显示控制**：未接入 `SettingsDialog`/`AppearanceSettings` 的终端字体族、独立终端字号设置行或高级排版开关；本批仅实现终端页内 `A-`/`A+`/`Reset` 与单一本机字号偏好。T3 桌面把终端字号放在设置页并区分独立/跟随代码字号，T3 移动端放在终端菜单；C-Gear 的底部紧凑栏是适配现有单页工具栏与窄布局的实现，未做逐像素视觉复刻。
2. **边界/默认与 T3 的显式差异**：采用 T3 桌面终端字号的整数边界 `8..20`、步进 `1`，但保留 C-Gear 既有 `13` 作为默认与重置目标（T3 高级终端设置默认 12，非高级经代码字号得到 13）；未采用移动端 `6..14`、`0.5` 步进与默认 10.5，也未实现随基础字号派生的自定义开关。若后续产品要求与 T3 移动端完全一致，可在共享外观设置落地后调整常量与步进。
3. **本机偏好同步范围**：字号偏好只在 `TerminalTab` 挂载/重挂载时从 `TerminalStorageLike` 读取，未监听跨窗口 `storage` 事件，也未使用 NSH 异步 `Storage` 或服务端设置同步；另一标签页/窗口修改字号需重挂载/刷新本页才生效。未验证浏览器禁用 `localStorage`、配额写满、隐私模式或原生存储异常下的真实宿主表现（纯逻辑与 UI 无头已覆盖抛错路径）。
4. **只读与退出测试边界**：只读通过观察权限验证；未单独在已退出终端上重复字号调整测试，也未用真实 PTY 验证字号变化后的服务端窗口尺寸（`resize|` stub 日志已证明沿用既有 `onResize` 路径）。无头 `spanStyle` 不暴露终端行高，故行高只由纯逻辑测试覆盖，未做像素行高/截图断言。
5. **验证边界**：仅运行上述定向 NSH 无头测试、类型检查、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium 隔离驱动、Rust `cargo test` 或真实 PTY/物理键盘/IME/触屏/屏幕阅读器验收。未修改共享文档，待协调者合并后补充全局覆盖矩阵与路线图。

### 2026-12-24 主线集成验证

NSH 0.11.0 全量 602 项通过，Web 打包和隔离 Chromium drive.mjs --approval 127 项通过。13 px → 14 px → 重置时，同一终端的 WebSocket terminalResize 先后报告 65×40、60×37、65×40。检查按终端 ID 和实际列数变化筛选，避免把重复的初始上报当成缩放结果。
