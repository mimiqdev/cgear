import { mount, signal, Text } from "nsh";
import { bindHostWakeups } from "./hostWakeups";

function WakeupFixture() {
  const events = signal("ready");
  bindHostWakeups(reason => events.update(value => value + "/" + reason));
  return <Text>{events()}</Text>;
}

mount(WakeupFixture);
