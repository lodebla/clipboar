import { render } from "preact";
import App from "../App";
import { applyTheme, DEFAULT_THEME } from "../themes";
import { SurfaceRoot } from "./SurfaceRoot";

applyTheme(DEFAULT_THEME);
render(<SurfaceRoot><App /></SurfaceRoot>, document.getElementById("app")!);
