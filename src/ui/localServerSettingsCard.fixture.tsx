import { mount, signal, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  LocalBackendLogEntry,
  LocalBackendManager,
  LocalBackendStatus,
} from "../runtime/localBackendManager";
import { LocalServerSettingsCard } from "./LocalServerSettingsCard";

const INITIAL_LOGS: readonly LocalBackendLogEntry[] = [
  { seq: 1, timestamp: "2027-01-01T12:00:00Z", stream: "system", text: "Starting cgear-server" },
  { seq: 2, timestamp: "2027-01-01T12:00:01Z", stream: "stdout", text: "Listening on 127.0.0.1:4242" },
  { seq: 3, timestamp: "2027-01-01T12:00:02Z", stream: "stderr", text: "WARN slow disk probe" },
];

function LocalServerSettingsCardFixture() {
  const status = signal<LocalBackendStatus>("running");
  const pid = signal<number | null>(12345);
  const adopted = signal(false);
  const lastError = signal<string | null>(null);
  const keepRunningOnQuit = signal(true);
  const logs = signal<readonly LocalBackendLogEntry[]>(INITIAL_LOGS);

  const manager = {
    host: "127.0.0.1",
    port: 4242,
    status,
    pid,
    adopted,
    lastError,
    keepRunningOnQuit,
    logs,
    start: async () => {
      status.set("running");
    },
    stop: async () => {
      status.set("stopped");
    },
    restart: async () => {
      status.set("running");
    },
    setKeepRunningOnQuit: async (value: boolean) => {
      keepRunningOnQuit.set(value);
    },
    clearLogs: () => {
      logs.set([]);
    },
  } as unknown as LocalBackendManager;

  return (
    <View class="flex-1 bg-background p-6">
      <LocalServerSettingsCard manager={manager} />
      <Toaster />
    </View>
  );
}

mount(LocalServerSettingsCardFixture);
