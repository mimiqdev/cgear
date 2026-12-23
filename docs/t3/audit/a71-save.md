# A71 文件冲突与再次确认

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/files/fileSaveSessions.ts` 231–253 与 `apps/server/src/workspace/WorkspaceFileSystem.ts` 682–711。

Files 面板保存时使用打开文件时的 SHA-256。首次冲突后，Overwrite disk 只提交刚展示的磁盘版本的 SHA-256。如果此时磁盘又被修改，重新展示最新内容并保留编辑器草稿。二进制文件和截断文件不提供可确认的冲突正文，禁用覆盖操作。保存过程中继续输入时，保存回包提示仍有未保存的编辑。

本地协议只比较单个文件摘要。外部进程仍可能在服务端比较完成与写文件之间修改磁盘，未提供跨进程事务。T3 多版本列表、相同正文重发确认、结构化选区引用及跨重载草稿仍待推进。

- `nsh check && nsh test` 通过 436 项。
- `cargo test --offline -p cgear-workspace --test a70_files --test workspace_integration -- --test-threads=1` 通过 26 项，覆盖二进制冲突、截断保护和小文件写入。
- 隔离 Chromium `node .agents/skills/verify/scripts/drive.mjs --approval` 通过 75 项。file-review-conflict 在临时工作区连续写入两次外部改动，第一次确认保留第二次外部改动与编辑器草稿，再次确认才落盘。
