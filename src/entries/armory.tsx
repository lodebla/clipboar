import { installDesktopBridge } from "../desktop-bridge/install";
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { mountDesktopArmory } from "../desktop/armory-entry";
import "../css/app.css";

installDesktopBridge();

function ArmoryEntry() {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => host.current ? mountDesktopArmory(host.current) : undefined, []);
  return <div ref={host} class="desktop-overlay-root" />;
}
render(<ArmoryEntry />, document.getElementById("app")!);
