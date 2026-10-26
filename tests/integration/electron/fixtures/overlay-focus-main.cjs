// Minimal stand-in for the desktop overlay: a frameless, focusable,
// always-on-top BrowserWindow created hidden, exactly like the runtime
// overlays. The Windows paste smoke shows/focuses/hides it via
// electronApplication.evaluate to exercise the real foreground handoff.
const { app, BrowserWindow } = require("electron");

app.whenReady().then(() => {
  const overlay = new BrowserWindow({
    width: 420,
    height: 320,
    show: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
  });
  void overlay.loadURL("data:text/html,<title>overlay</title><input autofocus>");
});

app.on("window-all-closed", () => app.quit());
