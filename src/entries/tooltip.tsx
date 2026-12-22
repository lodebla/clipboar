import { installDesktopBridge } from "../desktop-bridge/install";
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { mountDesktopTooltip } from "../desktop/tooltip-entry";
import "../css/app.css";

installDesktopBridge();

function TooltipEntry() {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => host.current ? mountDesktopTooltip(host.current) : undefined, []);
  return <div ref={host} class="desktop-overlay-root" />;
}
render(<TooltipEntry />, document.getElementById("app")!);
