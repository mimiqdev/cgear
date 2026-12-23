# A71 文件冲突与再次确认

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/files/fileSaveSessions.ts` 231–253 与 `apps/server/src/workspace/WorkspaceFileSystem.ts` 682–711。

Files 面板保存时使用打开文件时的 SHA-256。首次冲突后，Overwrite disk 只提交刚展示的磁盘版本的 SHA-256。如果此时磁盘又被修改，重新展示最新内容并保留编辑器草稿。二进制文件和截断文件不提供可确认的冲突正文，禁用覆盖操作。保存过程中继续输入时，保存回包提示仍有未保存的编辑。

本地协议只比较单个文件摘要。外部进程仍可能在服务端比较完成与写文件之间修改磁盘，未提供跨进程事务。T3 多版本列表、相同正文重发确认、结构化选区引用及跨重载草稿仍待推进。

- `nsh check && nsh test` 通过 436 项。
- `cargo test --offline -p cgear-workspace --test a70_files --test workspace_integration -- --test-threads=1` 通过 26 项，覆盖二进制冲突、截断保护和小文件写入。
- 隔离 Chromium `node .agents/skills/verify/scripts/drive.mjs --approval` 通过 75 项。file-review-conflict 在临时工作区连续写入两次外部改动，第一次确认保留第二次外部改动与编辑器草稿，再次确认才落盘。

## 2026-12-24 选区、引用与草稿恢复

核对 T3 Code `739704f1` 的 `apps/web/src/components/files/FilePreviewPanel.tsx` 选区、行范围与编辑器恢复行为。接续中断工作树的改动，整合 A40 的独立行号参数、带范围的路径和从聊天草稿引用返回文件。选区用 UTF-16 偏移，行范围含首尾，选择结尾恰好位于下一行开头时不把下一行算入引用。

- NSH Storage 按环境和线程保存最后打开的文件、选区、引用备注和未保存正文。保留原始比较摘要，重开时不会以新磁盘版本替代旧基准。与环境清理共用串行写入，水合前卸载不覆盖历史。忘记环境时清理对应文件草稿。
- 每个上下文最多保留 25 个文件视图，每文件草稿 1,048,576、合计 1,500,000 个 JS 字符单元。超过预算会裁剪较旧草稿，存储失败时只能依赖当前内存，不能替代保存。引用仍按文本格式发送。未验证原生窗口、跨窗口并写与超大草稿性能。
- `nsh check && nsh test` 全量 450 项通过，包括 `filesSelection.test.ts` 6 项和 `filesTab.test.tsx` 10 项。隔离 Web 验证新增 `file-draft-restore`，切换右栏后核验真实 textarea 的内容及选区，再次运行 `file-review-conflict`，两项均通过。

## 2026-12-24 多版本写入与外部删除

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/project.ts`、`apps/server/src/workspace/WorkspaceFileSystem.ts` 682–711 和 `apps/web/src/components/files/{fileSaveSessions.ts,FilePreviewPanel.tsx}`。

- `ifRevisions` 是 C-Gear 原始文件字节的 SHA-256 列表。省略时允许普通写，空列表只允许目标已有相同文本。已删除文件即使原先为空也返回 `conflict` 和 `missing`。同内容重试返回当前摘要并保留文件与 BOM。版本条件和排他新建互斥。服务器拒绝未知请求字段，客户端和服务端须配套发布。
- Files 和计划覆盖只提交刚查看的一个版本。不可核对的磁盘正文禁止覆盖。删除后保留编辑器草稿，用户点击 Recreate file 才用 createOnly 发布。若其他客户端先创建同名文件，重新展示冲突。
- 同一服务进程按解析后的路径分配固定数量的写锁，覆盖检查到发布，外部程序不参与锁。跨进程比较后仍有写入窗口。编辑上限保持 1 MiB，尚无上游自动保存队列。

NSH 0.11.0 类型检查、全量 586 项和 Web 打包通过。隔离 Chromium `drive.mjs --approval` 124 项通过，覆盖同内容重试保持 inode、外部删除、抢先创建保护和显式重建。随后补充进程内写锁并运行 `cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1`，159 项通过，包括四路并写同一初始版本仅一次成功。浏览器未对锁调度单独施压。
