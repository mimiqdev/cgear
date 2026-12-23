# A66 大差异视口渲染 · 2026-12-23

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/diffs/StyledDiffCodeView.tsx`、`styledDiffCodeView.css`、`useReviewFilePatches.ts` 以及 `packages/contracts/src/review.ts`。上游按来源和选项管理请求，按需查询文件组，使用 Pierre 虚拟化视图。

C-Gear 的 ChangesTab 在统一与左右对比模式使用 NSH List。滚动时复用可视区域附近的行，行号、批注和左右配对仍从整份已返回补丁计算。首轮 Chromium 测试切换 A64 仓库后发现嵌套仓库同一文本出现两个节点。按仓库键重建列表后，原严格单节点检查通过。

- `nsh test src/ui/changesAutoRefresh.test.tsx` 测试 6,000 行补丁，滚动后点选批注核对路径与行号，切换视图保持一次补丁请求。
- `node .agents/skills/verify/scripts/drive.mjs --approval` 在隔离 Git 仓库追加 6,000 行，统一、左右对比各首次挂载 18 行样本文本，两者均可滚至最后一行。证据目录 `2026-12-23T15-27-29-687Z-f2e9c198-364c-4def-8e56-7b92b828f3dc`。挂载数随视口和调度变化，断言为少于 200 行。

范围仅覆盖渲染。仍需元数据首屏、最多 32 文件成组读取、指纹缓存、超大单行读屏验证和服务端截断续读。6,000 行用例在服务端补丁上限内。
