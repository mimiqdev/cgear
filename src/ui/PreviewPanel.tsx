import { cleanup, computed, signal, Text, View, WebView } from "nsh";
import { Input } from "nsh/base";
import type { ClientRegistry } from "../runtime";
import { UiButton } from "./primitives";
import { resolvePreviewTarget, type PreviewTarget } from "./previewTarget";

export function PreviewPanel(props: { registry: ClientRegistry }) {
  const context = computed(() => {
    const registry = props.registry;
    const env = registry.activeEnvironmentId();
    const thread = registry.activeThreadId();
    const profile = registry.environments().find(p => p.environmentId === env);
    if (!thread || !env || !profile) return { message: "Select a thread.", rows: [] };
    const allowed = registry.hasSessionScope(env, "preview:operate");
    if (registry.getStore(env)?.connectionState() !== "connected")
      return { message: "Preview disconnected. Reconnect to open a page.", rows: [] };
    if (!allowed) return { message: "Preview requires preview:operate permission.", rows: [] };
    const { host, port, sessionId } = profile;
    return { message: "", rows: [{ env, thread, host, port, key: JSON.stringify([env, thread, host, port, sessionId]) }] };
  });
  return (
    <View class="flex-1 min-h-0">
      <If when={!!context().message}><Text class="p-3 text-sm text-muted-foreground">{context().message}</Text></If>
      <Each of={context().rows} key={row => row.key}>
        {row => {
          const { env, thread, host, port } = row();
          const controller = new AbortController();
          cleanup(() => controller.abort());
          const address = signal("");
          const error = signal("");
          const compact = signal(false);
          const choices = signal<string[]>([]);
          const scriptsError = signal(false);
          const history = signal<PreviewTarget[]>([]);
          const index = signal(-1);
          const loading = signal(false);
          const frames = signal<Array<PreviewTarget & { id: number }>>([]);
          let generation = 0;
          const resolve = (raw: string) => resolvePreviewTarget(raw, host, port);
          void props.registry.listProjectScripts(env, thread, controller.signal).then(result => {
            if (controller.signal.aborted) return;
            const urls = result.scripts.flatMap(script => {
              const target = script.previewUrl && resolve(script.previewUrl);
              return target ? [target.url] : [];
            });
            choices.set([...new Set(urls)]);
          }).catch(() => { if (!controller.signal.aborted) scriptsError.set(true); });
          function navigate(position: number) {
            const target = history()[position];
            if (!target || controller.signal.aborted) return;
            index.set(position);
            address.set(target.url);
            error.set("");
            loading.set(true);
            frames.set([{ ...target, id: ++generation }]);
          }
          function open(raw: string) {
            const target = resolve(raw);
            if (!target) {
              error.set("Use localhost:port or the paired private IP and a different port from C-Gear.");
              return;
            }
            const entries = history().slice(0, index() + 1);
            if (entries[entries.length - 1]?.url !== target.url) entries.push(target);
            history.set(entries.slice(-50));
            navigate(history().length - 1);
          }
          function close() {
            generation++;
            frames.set([]);
            history.set([]);
            index.set(-1);
            loading.set(false);
            address.set("");
            error.set("");
          }
          return (
            <View class="flex-1 min-h-0 gap-2 p-2">
              <View class="flex-row items-center gap-1">
                <Input class="flex-1" testID="preview-address" placeholder="localhost:3000"
                  value={address()} onChange={({ value }) => address.set(value)} onSubmit={() => open(address())} />
                <UiButton testID="preview-go" label="Go" onPress={() => open(address())} />
              </View>
              <If when={index() >= 0}>
                <View class="flex-row gap-1 items-center">
                  <UiButton size="xs" label="←" accessibilityLabel="Previous address" disabled={index() <= 0} onPress={() => navigate(index() - 1)} />
                  <UiButton size="xs" label="→" accessibilityLabel="Next address" disabled={index() + 1 >= history().length} onPress={() => navigate(index() + 1)} />
                  <UiButton size="xs" label="Reload" onPress={() => navigate(index())} />
                  <UiButton size="xs" label={compact() ? "Fit" : "390 px"} onPress={() => compact.set(!compact())} />
                  <UiButton size="xs" testID="preview-close" label="Close" onPress={close} />
                </View>
              </If>
              <If when={!!error()}><Text role="alert" class="text-xs text-destructive">{error()}</Text></If>
              <If when={loading()}><Text class="text-xs text-muted-foreground">Loading…</Text></If>
              <If when={index() < 0}>
                <Text class="text-sm text-muted-foreground">Open a trusted development server on {host}. Pages may use browser cookies.</Text>
                <If when={scriptsError()}><Text class="text-xs">Project addresses unavailable.</Text></If>
                <Each of={choices()} key={url => url}>
                  {url => <UiButton label={url()} onPress={() => open(url())} />}
                </Each>
              </If>
              <Each of={frames()} key={frame => frame.id}>
                {frame => {
                  const target = frame();
                  return <WebView testID="preview-page" class="flex-1 w-full self-center"
                    style={compact() ? { maxWidth: 390 } : {}} incognito allowOrigin={target.origin} src={target.url}
                    onLoad={() => { if (target.id === generation) loading.set(false); }}
                    onError={() => {
                      if (target.id !== generation) return;
                      loading.set(false);
                      error.set("Page unavailable. Check the server and browser permissions.");
                    }} />;
                }}
              </Each>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
