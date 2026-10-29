import { render } from "preact";
import FirstRunPage from "../pages/FirstRunPage";
import { SurfaceRoot } from "./SurfaceRoot";

render(<SurfaceRoot><FirstRunPage /></SurfaceRoot>, document.getElementById("app")!);
