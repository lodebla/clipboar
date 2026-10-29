import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { mountDesktopArmory } from "../../src-electron/renderer/armory-entry";
import "../css/app.css";

function ArmoryEntry() {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => host.current ? mountDesktopArmory(host.current) : undefined, []);
  return <div ref={host} class="desktop-overlay-root" />;
}
render(<ArmoryEntry />, document.getElementById("app")!);
