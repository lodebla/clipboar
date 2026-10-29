/* eslint-disable */

declare namespace NodeJS {
  interface ProcessEnv {
    DESKTOP_PRELOAD_FOLDER?: string;
    DESKTOP_PRELOAD_EXTENSION?: string;
    /** Dev server only; production builds load separate renderer documents. */
    APP_URL?: string;
  }
}
