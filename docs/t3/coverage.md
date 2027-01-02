# Active NSH `DELAY` Items & Known Gaps

Live tracker of current NSH framework limitations (`DELAY`) and open product gaps. Historical audit logs and completed parity milestones live in `git log`.

## Active NSH Framework `DELAY` Items

| ID | Affected Behavior | NSH Version | Current Workaround | Upstream Ref |
| --- | --- | --- | --- | --- |
| **A19** | Client pairing credential protection | `0.12.0` | Plaintext NSH `Storage` with risk notice on Pairing screen | `t3code@739704f1` `credentialStore.ts` |
| **A29** | Native terminal text selection range | `0.12.0` | Manual line-range selection from `TerminalRef.text()` snapshot | `t3code@739704f1` `terminalContext.ts` |
| **A72** | Native terminal clickable links & live search reveal/highlight | `0.12.0` | Frozen snapshot find + workspace-relative path click in find results | `t3code@739704f1` `ThreadTerminalDrawer.tsx` |
| **A74** | Terminal keyboard focus-exit key | `0.12.0` | Toolbar `Prev`/`Next` focus transfer; `Tab` passes through to PTY | `t3code@739704f1` `handleBeforeKey` |
| **A38 / `preview_*`** | `<WebView>` direct DOM automation & dynamic sandbox | `0.12.0` | Server-managed headless Chromium + CDP (`PreviewBrowserManager`) | `t3code@739704f1` `PreviewBrowserHost.ts` |
| **#335** | Nested `w-fit` + `max-w-[80%]` bubble vertical overflow | `0.12.0` (`7b4d3a7`) | Single `<View class="self-end max-w-[80%] min-w-0 overflow-hidden">` in `UserMessageRow` | `nsh-shadcn` 0.1.9 `Bubble` |
| **#227** | Web `CanvasOp::SetTransform` HiDPI DPR overwrite | `0.12.0` | Relative `CanvasOp::Transform` delta patch in `vendor/kubai-icons-nsh/src/draw.rs` | `nsh-platform-web` `replayCanvas` |
| **A31** | Headless `OffscreenCanvas` pixel export & image clipboard assertions | `0.11.0+` | Verified via isolated Chromium / real browser | `nsh` `test.d.ts` |

### `DELAY` Details & Retest Conditions

- **A19 (Client keyring, DELAY)**. Pair a client without an OS-protected credential store and reload. The pairing token remains in plaintext storage. NSH `Storage` (`index.d.ts`) exposes plaintext storage only, with no Linux Secret Service / KWallet / macOS Keychain API. **Proposed fix**: Expose OS keyring read/write/delete, capability probe, and locked-keyring errors. **Retest**: Verify pairing, reload, rotation, and revocation across available, absent, and locked keyrings without plaintext writes.
- **A29 (Terminal selection)**: `TerminalRef.text()` (`base.d.ts`) returns the entire screen + scrollback without selection coordinates, so duplicate lines cannot be mapped reliably. **Proposed fix**: Add `TerminalRef.getSelection()` returning selected text, logical line range, and scrollback anchor. **Retest**: Duplicate lines, wide chars, and cross-scrollback quote-to-composer.
- **A72 (Terminal links & live search)**: `TerminalRef` exposes snapshot text only, with no link hit-testing, logical-line metadata, match highlighting, or scroll-to-match reveal. **Proposed fix**: Expose logical lines, link hit ranges/activation events, match highlight ranges, and `reveal()`. **Retest**: Soft-wrapped paths, zoom, permission revocation, and live streaming search.
- **A74 (Terminal focus exit)**: `TerminalRef` has `focus()` only, with no `blur()` or configurable focus-exit key intercept. **Proposed fix**: Allow declaring an optional focus-exit key that moves focus out without sending bytes to PTY. **Retest**: Focus return to toolbar while preserving normal keys, IME, and `Ctrl+D`.
- **A38 / `preview_*` (`<WebView>` automation)**: Web `<WebView>` is a sandboxed `<iframe>` where `evaluate()` throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`, and desktop `WebViewRef` lacks `screenshot()` and cross-platform input dispatch. **Proposed fix**: Controlled cross-platform `evaluate()` / `captureScreenshot()` / `dispatchInput()` + strict sandbox isolation. **Retest**: Direct in-panel preview automation as a potential replacement for server CDP.
- **#335 (Bubble `taffy` `fit-content`)**: In `taffy-0.16.1/src/compute/flexbox.rs` (`determine_hypothetical_cross_size`), nested `w-fit` (`Dimension::fit_content()`) inside `flex-col` + `max-w-[80%]` resolves to unclipped `cross_stretch_size`, causing 250+ unbreakable chars to overflow `MessageFooter` by 64–110 px. **Proposed fix**: Preserve `transferred_max_cross` clipping (or propagate ancestor `max_size.width` into `fit_content_width`). **Retest**: Restore `<Bubble>` + `<BubbleContent>` in `UserMessageRow` and run `src/ui/userMessageBubble.test.tsx`.
- **#227 (Web `CanvasOp::SetTransform`)**: `nsh.js` `replayCanvas` calls HTML5 `cx.setTransform(...args)` directly, wiping the `(ratio, 0, 0, ratio, 0, 0)` DPR matrix on HiDPI displays. **Proposed fix**: Left-multiply by the base DPR matrix in `replayCanvas`. **Retest**: Remove the relative-transform patch in `vendor/kubai-icons-nsh/src/draw.rs` and verify 1x/2x/3x Web rendering.
- **A31 (Headless canvas/image clipboard)**: `OffscreenCanvas.convertToBlob` is unsupported in the headless test host and `clipboard()` returns `string | null` only. **Proposed fix**: Support offscreen pixel export and image clipboard assertions in the headless runner. **Retest**: Re-enable automated image clipboard tests.

## Server secret providers

The server portion of A19 is implemented for macOS Keychain and Linux Secret Service. Provider environment references also support 1Password and both Bitwarden CLIs. See [Server secret providers](architecture.md#server-secret-providers). Comparison used `t3code@ac5b1a90`, `apps/web/src/components/settings/SecretsSettings.tsx` and `packages/secret-provider-onepassword/src/server/driver.ts`. Tests cover simulated managers, process injection, E2E scopes, redaction and single-server UI state. Live vault access and desktop unlock prompts remain unverified.

## Topic memory consolidation

[Auto-Dreaming](../topic-lead.md#auto-dreaming-231) is C-Gear-specific. No corresponding feature was found at `t3code@ac5b1a90c1f54f702863aa65dd91047645248774`. Offline tests cover trigger gates, concurrency, anchors, locked entries, history, promotion decisions, repository-specific pruning, isolated Pi environment filtering and disabling Pi between Topics. NSH tests exercise the Overview controls. Real model judgments about contradictions, dates and relevance remain unverified.

## Current Known Gaps & Roadmap

- **LayerFS multi-host storage** would extend single-host SQLite with shared PostgreSQL stores (`StoreKind::Postgres`).
- **Native Desktop `libghostty` terminal**: Unlocks A29, A72, and A74 natively on desktop builds.
- **Mobile client parity**: Dedicated mobile approval, notification, and offline recovery workflows.
