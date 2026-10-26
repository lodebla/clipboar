import { createApp } from "vue";
import { Quasar } from "quasar";
import router from "./router";
import { createPinia } from "pinia";
import App from "./App.vue";
import { applyTheme } from "./themes";
import { useClipboardStore } from "./stores/clipboard";

// Import icon libraries
import "@quasar/extras/material-icons/material-icons.css";

// Import Quasar css
import "quasar/src/css/index.sass";

// Import custom css
import "./css/app.scss";

async function bootstrap() {
  // Load browser API mock in SPA mode for easier debugging
  if (process.env.MODE === "spa") {
    try {
      await import("./mock/browser-api");
    } catch (err) {
      console.error("[Main] Failed to load browser API mock:", err);
    }
  }

  const myApp = createApp(App);

  myApp.use(Quasar, {
    plugins: {}, // import Quasar plugins and add here
  });

  myApp.use(createPinia());
  myApp.use(router);

  const store = useClipboardStore();
  applyTheme(store.settings.themeName);
  myApp.mount("#q-app");
}

bootstrap();
