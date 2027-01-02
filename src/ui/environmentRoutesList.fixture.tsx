import { mount, signal, Text, View } from "nsh";
import type { ClientRegistry } from "../runtime";
import { manualRoute } from "../runtime/routes";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";

function Fixture() {
  const local = manualRoute("http://localhost:7319");
  const remote = { ...manualRoute("https://box.ts.net"), source: "learned" as const };
  const server = signal({
    environmentId: "box", displayName: "Office", host: "localhost", port: 7319, useTls: false,
    token: "", sessionId: "", maxRuntimeMode: "auto" as const, routes: [local, remote],
  });
  const registry = {
    getStore: () => ({ activeRoute: () => remote }),
    reorderEnvironmentRoutes: async (_id: string, urls: string[]) =>
      server.update(s => ({ ...s, routes: urls.map(url => s.routes.find(r => r.url === url)!) })),
    addEnvironmentRoute: async (_id: string, url: string) =>
      server.update(s => ({ ...s, routes: [...s.routes, manualRoute(url)] })),
    removeEnvironmentRoute: async (_id: string, url: string) =>
      server.update(s => ({ ...s, routes: s.routes.filter(r => r.url !== url) })),
  } as unknown as ClientRegistry;
  return (
    <View class="p-6">
      <EnvironmentRoutesList registry={registry} server={server()} />
      <Text testID="order">{server().routes.map(r => r.kind).join(",")}</Text>
    </View>
  );
}

mount(() => <Fixture />);
