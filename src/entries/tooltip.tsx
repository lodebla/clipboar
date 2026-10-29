import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { mountDesktopTooltip } from "../../src-electron/renderer/tooltip-entry";
import "../css/app.css";

function TooltipEntry() {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => host.current ? mountDesktopTooltip(host.current) : undefined, []);
  return <div ref={host} class="desktop-overlay-root" />;
}
render(<TooltipEntry />, document.getElementById("app")!);
