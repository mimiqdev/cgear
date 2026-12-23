# B50 右栏直连预览 · 2026-12-24

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/preview/PreviewPanel.tsx`、`PreviewPanelShell.tsx`、`useDiscoveredLocalServers.ts`、`apps/web/src/browser/browserTargetResolver.ts`、`packages/contracts/src/{auth,preview}.ts` 和 `apps/server/src/preview/PreviewTunnel.ts`。

右栏 + → Preview，手动输入 localhost:端口 或选择项目脚本 previewUrl。连接必须在线且持有 preview:operate。默认新配对包含该权限，已签发会话的 scopes 保持原样。这里的权限决定客户端是否提供预览入口内的操作。页面由宿主直接加载，无服务端代理接口，也不代表开发服务本身具备访问控制。

- 仅处理指定端口的 HTTP(S) 地址，拒绝管理端口、用户信息及其他主机。将 localhost 和通配监听地址映射到当前环境的回环或私网 IP。服务只监听远端回环时，直连可能失败，不回退到本机。
- 只将解析后的 origin 授予 NSH WebView，不注入配对凭据。手动地址历史最多 50 条。390 px 模式限制最大宽度。断线、撤权、切换线程或离开预览时销毁页面及地址历史，取消脚本列表请求。关闭预览不会停止进程。
- NSH 0.11.0 Web 宿主 `~/.nsh/runtime/web/nsh.js` 的 op_web 使用 iframe。仅打开可信开发页面。浏览器可共享站点 Cookie 和存储，页面内部导航和重定向不受地址栏校验保证。嵌入限制、混合内容或连接失败可能只显示空白。A38 仍使用静态清洗路径。
- 待补服务发现与进程归属、停止、端口隧道、服务器会话、迷你窗口、浏览器资料和跨机实测。

隔离验证采用 previewTarget、previewPanel 和 verify 的 preview-direct。后者在 Chromium 拦截第二个 origin 并返回测试 HTML，验证 Go、Enter 切换、两个请求无 Authorization 头及关闭卸载。无头夹具另验断线、撤权、换线程后不自动重开。真实开发服务与原生宿主待验。

本批 nsh check、nsh test 483 项、Web 打包、release 构建、a18_access_control_integration 4 项、server_integration 1 项及隔离 Chromium --approval 85 项通过。

## 2026-12-24 重连验收

隔离 Chromium --approval 共 132 项通过，证据 `2026-12-23T20-06-16-272Z-f8942373-f052-4b5d-8bbd-c286909fc141` 的 preview-disconnect。预览页打开时主动关闭主客户端与隔离服务的 WebSocket。原 iframe 卸载，建立新连接并恢复地址栏后，没有自动重新加载预览页。页面由 Playwright 的独立 origin 夹具提供，未验证真实跨机网络。
