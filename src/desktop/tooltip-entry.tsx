import { h, render } from "preact";
import { DesktopTooltipShell } from "./DesktopTooltipShell";

/**
 * Desktop Tooltip renderer entry (`#/tooltip`). The shared Preact Tooltip is
 * mounted in a shadow root so the application's global styles never leak into
 * it, exactly like the browser content script hosts it on web pages.
 */
export function mountDesktopTooltip(container: HTMLElement): () => void {
  const desktop = window.clipboardDesktop;
  if (!desktop) throw new Error("Desktop bridge unavailable");
  const host = document.createElement("div");
  host.id = "clipboard-manager-tooltip-host";
  container.replaceChildren(host);
  const root = host.attachShadow({ mode: "open" });
  render(<DesktopTooltipShell desktop={desktop} />, root);
  return () => render(null, root);
}
