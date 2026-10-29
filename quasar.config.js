import { configure } from "quasar/wrappers";
import { cpSync } from "node:fs";
import { dirname, resolve } from "node:path";

export default configure(function (/* ctx */) {
  return {
    boot: ['spa-mock'],
    css: ["app.scss"],
    extras: ["roboto-font", "material-icons"],
    build: {
      target: {
        browser: ["es2020", "chrome100", "safari15"],
        node: "node18",
      },
      vueRouterMode: "hash",
      extendViteConf(viteConf) {
        if (!viteConf.esbuild) viteConf.esbuild = {};
        viteConf.esbuild.jsxFactory = "h";
        viteConf.esbuild.jsxFragment = "Fragment";
        viteConf.esbuild.jsxImportSource = "preact";
        // Vite 7 (rolldown/oxc) ignores the esbuild JSX options and emits the
        // automatic React runtime; route it to Preact's JSX runtime.
        viteConf.resolve = viteConf.resolve || {};
        viteConf.resolve.alias = {
          ...(viteConf.resolve.alias || {}),
          "react/jsx-runtime": "preact/jsx-runtime",
          "react/jsx-dev-runtime": "preact/jsx-dev-runtime",
        };
      },
    },
    devServer: {
      open: true,
    },
    framework: {
      config: {},
      plugins: ["Notify"],
    },
    animations: [],
    ssr: {
      pwa: false,
    },
    pwa: {
      workboxMode: "generateSW",
      injectPwaMetaTags: true,
      swFilename: "sw.js",
      manifest: {
        name: "ClipBoard Manager",
        short_name: "ClipBoard Manager",
        description: "A unified clipboard history manager",
        display: "standalone",
        orientation: "portrait",
        background_color: "#ffffff",
        theme_color: "#027be3",
        icons: [
          {
            src: "icons/icon-128x128.png",
            sizes: "128x128",
            type: "image/png",
          },
        ],
      },
    },
    cordova: {},
    capacitor: {
      hideCheck: true,
    },
    electron: {
      inspectPort: 5858,
      extendElectronMainConf(conf) {
        conf.plugins = conf.plugins || [];
        conf.plugins.push({
          name: "local-ocr-assets",
          setup(build) {
            build.onEnd(() => cpSync(resolve("vendor/ocr-desktop"), resolve(dirname(conf.outfile), "ocr"), { recursive: true }));
          },
        });
      },
      extendPackageJson(pkg) {
        // OCR runs from self-contained bundled workers, not installed Node modules.
        delete pkg.dependencies["tesseract.js"];
      },
      // Per-user NSIS installer (plan Task 17): `npm run build:electron`.
      bundler: "builder",
      packager: {},
      builder: {
        appId: "clipboard-manager",
        productName: "ClipBoard Manager",
        directories: { buildResources: "build" },
        files: ["**/*", "!ocr/**"],
        // Releases are uploaded by hand after the Windows gates; never publish from a build.
        publish: null,
        // Native executables and browser registration ids, built by prebuild:electron.
        extraResources: [
          { from: "dist/native-host/clipboard-manager-host.exe", to: "native-host/clipboard-manager-host.exe" },
          { from: "dist/native-host/extension-ids.json", to: "native-host/extension-ids.json" },
          { from: "dist/win-helper/clipboard-win-helper.exe", to: "win-helper/clipboard-win-helper.exe" },
          { from: resolve("vendor/ocr-desktop"), to: "ocr" },
        ],
        win: {
          target: [{ target: "nsis", arch: ["x64"] }],
          icon: "src-electron/icons/icon.ico",
          // Include extra-resource executables in the app's standard signing pass.
          signExecutable: true,
          signExts: [".exe"],
          // Code signing: set WIN_CSC_FILE (PFX path) and WIN_CSC_KEY_PASSWORD in
          // the release environment; unsigned builds are for testing only.
          ...(process.env.WIN_CSC_FILE
            ? { signtoolOptions: { certificateFile: process.env.WIN_CSC_FILE, certificatePassword: process.env.WIN_CSC_KEY_PASSWORD } }
            : {}),
        },
        nsis: {
          // One-click per-user install: no "all users" choice, no elevation,
          // always %LOCALAPPDATA%\Programs\<app>.
          oneClick: true,
          perMachine: false,
          allowElevation: false,
          createDesktopShortcut: false,
          createStartMenuShortcut: true,
          runAfterFinish: true,
          // Keep %APPDATA%\ClipBoard Manager (the encrypted profile) on uninstall.
          deleteAppDataOnUninstall: false,
          include: "build/installer.nsh",
        },
      },
    },
    bex: { extraScripts: ["ocr-offscreen.ts"] },
  };
});
