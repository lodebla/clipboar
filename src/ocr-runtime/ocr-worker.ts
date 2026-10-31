/**
 * Entry of the hidden `ocr-runtime` page. It exposes one frozen function for Rust to call through
 * `WebviewWindow::eval` and reports only through the private `ocr_complete` command: no events,
 * no other commands, no remote URLs.
 */
import { invoke } from "@tauri-apps/api/core";
import { createWorker, OEM } from "tesseract.js";
import { OCR_RUNTIME_GLOBAL } from "./protocol";
import { createOcrRuntime } from "./runtime";

const runtime = createOcrRuntime({ createWorker, lstmOnly: OEM.LSTM_ONLY, invoke });

Object.defineProperty(window, OCR_RUNTIME_GLOBAL, {
  value: Object.freeze({ submit: runtime.submit }),
  enumerable: false,
  writable: false,
  configurable: false,
});

// Dropping the page must also drop the engine and its worker.
window.addEventListener("pagehide", runtime.dispose);
