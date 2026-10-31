import { installDesktopBridge } from "../desktop-bridge/install";
import { render } from "preact";
import DesktopSettingsPage from "../pages/DesktopSettingsPage";
import DesktopOnboardingPage from "../pages/DesktopOnboardingPage";
import ErrorNotFound from "../pages/ErrorNotFound";
import { useHashView } from "../router";
import { SurfaceRoot } from "./SurfaceRoot";

installDesktopBridge();

function SettingsEntry() {
  const view = useHashView("/desktop-settings");
  return view === "/onboarding" ? <DesktopOnboardingPage /> : view === "/desktop-settings" ? <DesktopSettingsPage /> : <ErrorNotFound />;
}
render(<SurfaceRoot><SettingsEntry /></SurfaceRoot>, document.getElementById("app")!);
