# A18 会话权限与 A13 设置 · 2026-12-24

上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。核对 `apps/web/src/state/session.ts` 的 useEnvironmentScope、`packages/contracts/src/auth.ts` 的授权定义及 `apps/web/src/components/preview/PreviewPanel.tsx` 的能力与权限分离。

配对成功时将服务端返回的 scopes 写入对应 EnvironmentStore。重新加载后，只凭保存的运行模式无法判断授权。POST /api/ws-ticket 现在返回 ticket、expiresAt 与当前会话的 scopes。客户端校验字段并在检查连接代次后替换该环境的权限。expiresAt 属于单次票据，不能用作会话到期时间。没有写入本地资料或添加旧格式读取路径。

- ClientRegistry.hasSessionScope 订阅连接替换及权限变更。无连接、缺少权限、撤销或遗忘时返回 false。临时网络故障保留已知权限。服务端继续对每次调用独立鉴权。
- MCP 设置绑定 access:write，缺少时禁止修改，保留读取与明确拒绝提示。FullAccess 运行模式不能授予修改配置的权限。模拟不可用网络改用 503，401 专测凭据失效。
- B50 仍需独立的 preview:operate 授权、宿主能力、预览会话和远端转发。此批没有将现有其他权限隐式提升为预览权限。

验证通过。Rust 的 a18_access_control_integration 4 项与 server_integration 1 项核对受限及默认会话票据和撤销。nsh check、nsh test 480 项通过，包括重配后权限收窄、重载、忘记环境与只读 MCP 切换。补充鉴权失败清除断言后重跑 smoke.test.ts 27 项通过。

隔离 Chromium 的 drive.mjs --approval 通过 84 项，含重新加载页面后的 MCP 表单验证、临时配置保存与删除确认。
