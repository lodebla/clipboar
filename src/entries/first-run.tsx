import { installDesktopBridge } from "../desktop-bridge/install";
import { render } from "preact";
import FirstRunPage from "../pages/FirstRunPage";
import { SurfaceRoot } from "./SurfaceRoot";

installDesktopBridge();

render(<SurfaceRoot><FirstRunPage /></SurfaceRoot>, document.getElementById("app")!);
