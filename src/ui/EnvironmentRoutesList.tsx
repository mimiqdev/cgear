import { computed, signal, Text, View } from "nsh";
import { Badge, Input } from "nsh-shadcn";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import { routeKindLabel } from "../runtime/routes";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiButton } from "./primitives";

export function EnvironmentRoutesList(props: { registry: ClientRegistry; server: SavedEnvironment }) {
  const id = () => props.server.environmentId;
  const routes = () => props.server.routes;
  const active = computed(() => props.registry.getStore(id())?.activeRoute()?.url);
  const editing = signal(false);
  const url = signal("");
  const label = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);

  function close() {
    editing.set(false);
    error.set(null);
    url.set("");
    label.set("");
  }

  async function save(operation: () => Promise<void>) {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await operation();
    } catch (e) {
      error.set(describeError(e));
    } finally {
      busy.set(false);
    }
  }

  function add() {
    void save(async () => {
      await props.registry.addEnvironmentRoute(id(), url(), label());
      close();
    });
  }

  function move(index: number, offset: number) {
    const order = routes().map(r => r.url);
    order.splice(index + offset, 0, ...order.splice(index, 1));
    void save(() => props.registry.reorderEnvironmentRoutes(id(), order));
  }

  return (
    <View class="gap-2 border-t border-border/60 pt-3">
      <Text class="text-xs font-medium text-muted-foreground">Routes · preferred first</Text>
      <Each of={routes()} key={route => route.url}>
        {(route, index) => (
          <View class="flex-row items-center gap-1 py-1">
            <View class="flex-1 gap-0.5 min-w-0">
              <View class="flex-row items-center gap-2">
                <Text class="truncate text-sm font-medium text-foreground">
                  {routeKindLabel[route().kind]}{route().label === routeKindLabel[route().kind] ? "" : " · " + route().label}
                </Text>
                <If when={active() === route().url}>
                  <Badge label="In use" variant="secondary" />
                </If>
              </View>
              <Text class="text-xs select-text text-muted-foreground truncate">
                {route().url}{route().source === "learned" ? " · found automatically" : ""}
              </Text>
            </View>
            <UiIconButton testID={`route-up-${id()}-${index()}`} icon="arrowUp" accessibilityLabel={`Move up ${route().url}`}
              disabled={busy() || index() === 0} onPress={() => move(index(), -1)} />
            <UiIconButton testID={`route-down-${id()}-${index()}`} icon="arrowDown" accessibilityLabel={`Move down ${route().url}`}
              disabled={busy() || index() === routes().length - 1} onPress={() => move(index(), 1)} />
            <UiIconButton testID={`route-remove-${id()}-${index()}`} icon="trash" accessibilityLabel={`Remove ${route().url}`}
              disabled={busy() || routes().length === 1}
              onPress={() => void save(() => props.registry.removeEnvironmentRoute(id(), route().url))} />
          </View>
        )}
      </Each>
      <If when={editing()} else={
        <UiButton class="self-start" size="sm" variant="ghost" label="Add route"
          leading={<UiIcon name="plus" class="size-3.5" />} onPress={() => editing.set(true)} />
      }>
        <View class="gap-2">
          <Input value={url()} onChange={e => url.set(e.value)} accessibilityLabel="Route URL"
            placeholder="https://server.example.com" testID={`route-url-${id()}`} onSubmit={add} />
          <Input value={label()} onChange={e => label.set(e.value)} accessibilityLabel="Route label"
            placeholder="Label (optional)" onSubmit={add} />
          <View class="flex-row items-center gap-2">
            <UiButton size="sm" variant="primary" label="Save route" disabled={busy() || !url().trim()} onPress={add} />
            <UiButton size="sm" variant="ghost" label="Cancel" disabled={busy()} onPress={close} />
          </View>
        </View>
      </If>
      <If when={error()}><Text class="text-xs text-destructive">{error()}</Text></If>
    </View>
  );
}
