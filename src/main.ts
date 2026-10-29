// The debug entry installs its browser mock before extension modules evaluate.
import "./mock/browser-api";
import { h, render } from "preact";
import App from "./App";
import { SurfaceRoot } from "./entries/SurfaceRoot";
import { applyTheme, DEFAULT_THEME } from "./themes";

applyTheme(DEFAULT_THEME);
render(h(SurfaceRoot, { children: h(App, {}) }), document.getElementById("app")!);
