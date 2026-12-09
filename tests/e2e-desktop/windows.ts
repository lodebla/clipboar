import { spawnSync } from "node:child_process";
import { win32Agent } from "../windows/win32-agent-client";
import { expect } from "@playwright/test";
import { Key, type TransformElement, type TransformReturn } from "webdriverio";
import type { DesktopApp } from "./desktop-app";
import type { WindowBounds, WindowLabel } from "./control";

export type RoleName = string | RegExp;
export type WebElement = WebdriverIO.Element;

const specialKeys: Record<string, string> = {
  ArrowDown: Key.ArrowDown,
  ArrowLeft: Key.ArrowLeft,
  ArrowRight: Key.ArrowRight,
  Enter: Key.Enter,
  Escape: Key.Escape,
};

/** Matches Playwright's default expect timeout; lookups retry like its locators. */
const LOCATOR_TIMEOUT_MS = 10_000;
const LOCATOR_RETRY_MS = 100;

function isStaleElement(error: unknown): boolean {
  return error instanceof Error && /stale element/i.test(`${error.name} ${error.message}`);
}

/** Title of the native `window.confirm()` dialog: the plugin's default, the product name. */
const CONFIRM_DIALOG_TITLE = "ClipBoard Manager";

const shadowHost = (route: string): string | undefined => {
  if (route === "tooltip") return "#clipboard-manager-tooltip-host";
  if (route === "armory") return "#clipboard-manager-quick-armory-host";
  return undefined;
};

const roleSelectors: Record<string, string> = {
  alert: '[role="alert"]',
  button: 'button, summary, [role="button"]',
  checkbox: 'input[type="checkbox"], [role="checkbox"]',
  combobox: 'select, input[role="combobox"], [role="combobox"]',
  dialog: 'dialog, [role="dialog"]',
  form: 'form, [role="form"]',
  heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  link: 'a, [role="link"]',
  option: 'option, [role="option"]',
  radio: 'input[type="radio"], [role="radio"]',
  radiogroup: '[role="radiogroup"]',
  searchbox: 'input[type="search"], [role="searchbox"]',
  tab: '[role="tab"]',
  textbox: 'textarea, input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"], [role="textbox"]',
};

function normalized(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function matchesName(actual: string, wanted: RoleName, exact: boolean): boolean {
  const name = normalized(actual);
  if (wanted instanceof RegExp) {
    wanted.lastIndex = 0;
    return wanted.test(name);
  }
  return exact ? name === normalized(wanted) : name.includes(normalized(wanted));
}

export class TauriWindow {
  readonly app: DesktopApp;
  readonly handle: string;
  readonly route: string;
  readonly windowLabel: WindowLabel;
  private readonly rootHost: string | undefined;

  constructor(app: DesktopApp, handle: string, route: string, label: WindowLabel) {
    this.app = app;
    this.handle = handle;
    this.route = route;
    this.windowLabel = label;
    this.rootHost = shadowHost(route);
  }

  /** Selects the WebDriver context; native visibility and focus remain owned by DesktopControl. */
  async activate(): Promise<void> {
    await this.app.driver.switchToWindow(this.handle);
  }

  async find(selector: string, within?: WebElement): Promise<WebElement> {
    return this.locate(async () => {
      await this.activate();
      const element = within
        ? await within.$(selector)
        : this.rootHost
          ? await (await this.app.driver.$(this.rootHost)).shadow$(selector)
          : await this.app.driver.$(selector);
      return (await element.isExisting()) ? element : undefined;
    }, () => `No element matched ${selector} in Tauri window "${this.windowLabel}" (#/${this.route})`);
  }

  async all(selector: string, within?: WebElement): Promise<WebElement[]> {
    await this.activate();
    if (within) return Array.from(await within.$$(selector));
    if (this.rootHost) return Array.from(await (await this.app.driver.$(this.rootHost)).shadow$$(selector));
    return Array.from(await this.app.driver.$$(selector));
  }

  async testId(id: string, within?: WebElement): Promise<WebElement> {
    const escaped = id.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return this.find(`[data-testid="${escaped}"]`, within);
  }

  async label(name: RoleName, options: { exact?: boolean; within?: WebElement } = {}): Promise<WebElement> {
    return this.locate(async () => {
      const controls = await this.all("input, textarea, select, button, [role]", options.within);
      for (const element of controls) {
        if (!matchesName(await this.accessibleName(element), name, options.exact ?? false)) continue;
        if (!(await this.isVisible(element))) continue;
        return element;
      }
      return undefined;
    }, () => `No visible labelled control matched ${String(name)} in Tauri window "${this.windowLabel}" (#/${this.route})`);
  }

  async role(
    role: string,
    name?: RoleName,
    options: { exact?: boolean; within?: WebElement } = {},
  ): Promise<WebElement> {
    const selector = roleSelectors[role];
    if (!selector) throw new Error(`Unsupported accessible role in desktop E2E: ${role}`);
    return this.locate(async () => {
      const candidates = await this.all(selector, options.within);
      for (const element of candidates) {
        if (name !== undefined && !matchesName(await this.accessibleName(element), name, options.exact ?? false)) {
          continue;
        }
        if (!(await this.isVisible(element)) || !(await this.isExposedToAccessibility(element))) continue;
        return element;
      }
      return undefined;
    }, () => {
      const named = name === undefined ? "" : ` named ${String(name)}`;
      return `No visible ${role}${named} matched in Tauri window "${this.windowLabel}" (#/${this.route})`;
    });
  }

  async text(value: RoleName, options: { exact?: boolean; within?: WebElement } = {}): Promise<WebElement> {
    return this.locate(async () => {
      const candidates = await this.all("[data-testid], button, label, p, span, li, h1, h2, h3, h4, [role]", options.within);
      for (const element of candidates) {
        if (matchesName(await this.liveText(element), value, options.exact ?? false)) return element;
      }
      return undefined;
    }, () => `No text matched ${String(value)} in Tauri window "${this.windowLabel}" (#/${this.route})`);
  }

  /**
   * Retries a lookup like a Playwright locator: controls render after asynchronous IPC
   * replies, and virtualized or re-keyed subtrees can replace a candidate mid-lookup.
   */
  private async locate(attempt: () => Promise<WebElement | undefined>, failure: () => string): Promise<WebElement> {
    const deadline = Date.now() + LOCATOR_TIMEOUT_MS;
    for (;;) {
      try {
        const element = await attempt();
        if (element) return element;
      } catch (error) {
        if (!isStaleElement(error)) throw error;
      }
      if (Date.now() >= deadline) {
        if (process.platform !== "win32") throw new Error(failure());
        // A lookup in a hidden or unfocused window fails the same way as a missing element.
        const native = await this.app.control.windowInfo(this.windowLabel).catch((error: unknown) => String(error));
        throw new Error(`${failure()}; native window: ${JSON.stringify(native)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, LOCATOR_RETRY_MS));
    }
  }

  async matching(selector: string, text: RoleName, within?: WebElement): Promise<WebElement[]> {
    const candidates = await this.all(selector, within);
    const matches: WebElement[] = [];
    for (const element of candidates) {
      if (matchesName(await this.liveText(element), text, false)) matches.push(element);
    }
    return matches;
  }

  async count(selector: string, within?: WebElement): Promise<number> {
    return (await this.all(selector, within)).length;
  }

  /** Returns DOM rendered text; WebDriver's getText is empty for some WebKit shadow descendants. */
  async innerText(element: WebElement): Promise<string> {
    return this.execute((rawNode) => {
      const node = rawNode as HTMLElement;
      return typeof node.innerText === "string" ? node.innerText : node.textContent ?? "";
    }, element);
  }

  /** Whitespace-normalized rendered text, matching Playwright's `toHaveText` comparison. */
  async renderedText(element: WebElement): Promise<string> {
    return normalized(await this.innerText(element));
  }

  /**
   * Playwright `fill` semantics: sets the value and dispatches `input`. WebDriver's
   * `clearValue` empties a field without an `input` event, and `setValue("")` is rejected.
   */
  async fill(element: WebElement, value: string): Promise<void> {
    await this.execute((rawNode, next) => {
      const control = rawNode as HTMLInputElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), "value")?.set?.call(control, next);
      control.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }, element, value);
  }

  /**
   * Focuses a text field. WebKit hit-tests a text field inside an open shadow root as its
   * host, so a WebDriver click on the Tooltip search field reports "element click intercepted".
   */
  async focus(element: WebElement): Promise<void> {
    await this.execute((rawNode) => (rawNode as HTMLElement).focus(), element);
  }

  /** The screen point at the element's centre; only meaningful for frameless windows. */
  async screenPoint(element: WebElement): Promise<{ x: number; y: number }> {
    const bounds = await this.bounds();
    if (!bounds) throw new Error(`Tauri window "${this.windowLabel}" has no native bounds`);
    const centre = await this.execute((rawNode) => {
      const rect = (rawNode as Element).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, element);
    return { x: Math.round(bounds.x + centre.x), y: Math.round(bounds.y + centre.y) };
  }

  /**
   * Clicks a control that asks `window.confirm()` and answers like a user. In the app
   * `tauri-plugin-dialog` backs it with a modal native message dialog outside the webview, so
   * WebDriver's alert commands never see it. On Linux it is a GTK dialog and XTEST answers it
   * (Escape cancels, OK is the right half of GTK's bottom button row); on Windows it is the
   * app's `#32770` message box and SendInput answers it (Escape cancels, Enter takes the
   * default OK button). The dialog is activated first: neither the window manager nor Windows
   * need focus it, and keys go to the focused window.
   */
  async clickAndConfirm(element: WebElement, answer: "ok" | "cancel" = "ok"): Promise<void> {
    if (process.platform === "win32") {
      await this.clickAndConfirmWindows(element, answer);
      return;
    }
    const before = new Set(confirmDialogs());
    await element.click();
    let dialog: string | undefined;
    await expect.poll(() => {
      dialog = confirmDialogs().find((id) => !before.has(id));
      return dialog !== undefined;
    }).toBe(true);
    xdotool(["windowactivate", "--sync", dialog!]);
    if (answer === "cancel") {
      xdotool(["key", "Escape"]);
    } else {
      const geometry = Object.fromEntries(
        xdotool(["getwindowgeometry", "--shell", dialog!]).split("\n").map((line) => line.split("=")),
      );
      xdotool([
        "mousemove", "--window", dialog!, String(Math.round(Number(geometry.WIDTH) * 0.75)),
        String(Number(geometry.HEIGHT) - 12), "sleep", "0.1", "click", "1",
      ]);
    }
    await expect.poll(() => confirmDialogs().includes(dialog!)).toBe(false);
  }

  private async clickAndConfirmWindows(element: WebElement, answer: "ok" | "cancel"): Promise<void> {
    const agent = await win32Agent();
    const { pid } = await this.app.control.runtimeStatus();
    const dialogs = async (): Promise<string[]> => (await agent.windows(pid))
      .filter((window) => window.Visible && window.ClassName === "#32770" && window.Title === CONFIRM_DIALOG_TITLE)
      .map((window) => window.Hwnd);
    const before = new Set(await dialogs());
    await element.click();
    let dialog: string | undefined;
    try {
      await expect.poll(async () => {
        dialog = (await dialogs()).find((hwnd) => !before.has(hwnd));
        return dialog !== undefined;
      }).toBe(true);
    } catch (error) {
      throw new Error(`No new "${CONFIRM_DIALOG_TITLE}" #32770 dialog of process ${pid}; its windows: ${JSON.stringify(await agent.windows(pid))}`, { cause: error });
    }
    const activation = await agent.activate(dialog!);
    if (!activation.Ok) throw new Error(`The confirmation dialog did not take the foreground: ${JSON.stringify(activation)}`);
    await agent.keys(answer === "cancel" ? "escape" : "enter");
    await expect.poll(async () => (await dialogs()).includes(dialog!)).toBe(false);
  }

  /** Rendered text of a candidate, or "" once a virtualized re-render has removed it. */
  private async liveText(element: WebElement): Promise<string> {
    try {
      return await this.innerText(element);
    } catch (error) {
      if (isStaleElement(error)) return "";
      throw error;
    }
  }

  /**
   * Matches Playwright's DOM visibility semantics, which do not require viewport intersection.
   * An element removed from the DOM (stale reference) is not visible.
   */
  async isVisible(element: WebElement): Promise<boolean> {
    try {
      if (!(await element.isExisting())) return false;
      return await this.execute((rawNode) => {
        if (!(rawNode instanceof Element)) return false;
        const node = rawNode as HTMLElement;
        const style = node.ownerDocument.defaultView?.getComputedStyle(node);
        const bounds = node.getBoundingClientRect();
        return Boolean(
          style &&
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            bounds.width > 0 &&
            bounds.height > 0
        );
      }, element);
    } catch (error) {
      if (isStaleElement(error)) return false;
      throw error;
    }
  }

  async scrollIntoView(element: WebElement): Promise<void> {
    if (!(await element.isExisting())) {
      throw new Error(`Cannot scroll a missing element in Tauri window "${this.windowLabel}" (#/${this.route})`);
    }
    await this.execute((rawNode) => {
      (rawNode as Element).scrollIntoView({ block: "center", inline: "nearest" });
    }, element);
  }

  private async isExposedToAccessibility(element: WebElement): Promise<boolean> {
    return this.execute((rawNode) => {
      let node = rawNode as Element | null;
      while (node) {
        if (
          node.hasAttribute("hidden") ||
          node.hasAttribute("inert") ||
          node.getAttribute("aria-hidden") === "true"
        ) {
          return false;
        }
        const root = node.getRootNode();
        node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return true;
    }, element);
  }

  async press(key: string): Promise<void> {
    await this.activate();
    await this.app.driver.keys(specialKeys[key] ?? key);
  }

  /** UI script execution always uses this window's real WebDriver session. */
  async execute<Args extends unknown[], Result>(
    script: (...args: TransformElement<Args>) => Result | Promise<Result>,
    ...args: Args
  ): Promise<TransformReturn<Awaited<Result>>> {
    await this.activate();
    return this.app.driver.execute(script, ...args);
  }

  async url(): Promise<string> {
    await this.activate();
    return this.app.driver.getUrl();
  }

  async reload(): Promise<void> {
    await this.activate();
    await this.app.driver.refresh();
  }

  async bounds(): Promise<WindowBounds | null> {
    return (await this.app.control.windowInfo(this.windowLabel)).bounds;
  }

  async workArea(): Promise<WindowBounds> {
    const { workArea } = await this.app.control.windowInfo(this.windowLabel);
    if (!workArea) throw new Error(`No native monitor work area for ${this.windowLabel}`);
    return workArea;
  }

  private async accessibleName(element: WebElement): Promise<string> {
    return this.execute((rawNode) => {
      const node = rawNode as HTMLElement;
      const control = node as HTMLInputElement;
      const domText = (element: Element): string => {
        const text = (element as HTMLElement).innerText;
        return typeof text === "string" ? text : element.textContent ?? "";
      };
      const ariaLabel = node.getAttribute("aria-label");
      if (ariaLabel) return ariaLabel;
      const labelledBy = node.getAttribute("aria-labelledby");
      if (labelledBy) {
        const root = node.getRootNode();
        const getLabel = (id: string): string => {
          if (!(root instanceof Document) && !(root instanceof ShadowRoot)) return "";
          const label = root.getElementById(id);
          return label ? domText(label) : "";
        };
        return labelledBy.split(/\s+/).map(getLabel).join(" ");
      }
      if (control.labels?.length) return Array.from(control.labels).map(domText).join(" ");
      const alt = node.getAttribute("alt");
      if (alt) return alt;
      if (
        node instanceof HTMLInputElement &&
        ["button", "submit", "reset"].includes(node.type) &&
        node.value
      ) {
        return node.value;
      }
      const content = domText(node);
      if (content) return content;
      return node.getAttribute("title") ?? "";
    }, element);
  }
}

async function findRoute(app: DesktopApp, route: string, label: WindowLabel, timeoutMs: number): Promise<TauriWindow> {
  const expiresAt = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < expiresAt) {
    const handles = await app.driver.getWindowHandles().catch(() => [] as string[]);
    for (const handle of handles) {
      try {
        await app.driver.switchToWindow(handle);
        const url = await app.driver.getUrl();
        if (url.includes(`#/${route}`)) return new TauriWindow(app, handle, route, label);
      } catch (error) {
        lastError = error;
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 100);
    await promise;
  }
  throw new Error(`WebDriver did not expose Tauri window #/${route} within ${timeoutMs} ms${lastError ? `: ${String(lastError)}` : ""}`);
}

export function windowAt(app: DesktopApp, route: string, label: WindowLabel, timeoutMs = 30_000): Promise<TauriWindow> {
  return findRoute(app, route, label, timeoutMs);
}

/**
 * Windows only: gives the foreground to the taskbar, so an overlay opens the way the shortcut opens
 * it, from another application. The E2E target adapter reports the app itself as the target while
 * one of its windows has focus (then the Tooltip shows «Solo copia»), and in run 48406583349 a
 * Tooltip reopened while focused ended up hidden. Linux keeps its unchanged path.
 */
export async function leaveApp(app: DesktopApp): Promise<void> {
  const agent = await win32Agent();
  const taskbar = (await agent.windows(0)).find((window) => window.ClassName === "Shell_TrayWnd");
  if (!taskbar) throw new Error("No Shell_TrayWnd window to take the foreground");
  const activation = await agent.activate(taskbar.Hwnd);
  if (!activation.Ok) throw new Error(`The taskbar did not take the foreground: ${JSON.stringify(activation)}`);
  await expect.poll(async () => {
    const states = await Promise.all((["tooltip", "armory", "settings"] as const).map((label) =>
      app.control.windowInfo(label).then((info) => info.focused, () => false)));
    return states.some(Boolean);
  }).toBe(false);
  await delay(300);
}

/**
 * Windows only: brings the app window `label` to the foreground through the Win32 agent, as a
 * user's click would. In run 48406583349 the control channel's `focus` did not focus Settings
 * while an OLE drag was running. The window is matched by its native bounds.
 */
export async function focusNatively(app: DesktopApp, label: WindowLabel): Promise<void> {
  const agent = await win32Agent();
  const { pid } = await app.control.runtimeStatus();
  const { bounds } = await app.control.windowInfo(label);
  if (!bounds) throw new Error(`${label} has no native bounds`);
  const windows = await agent.windows(pid);
  const window = windows.find((candidate) => candidate.Visible && candidate.Left === bounds.x && candidate.Top === bounds.y
    && candidate.Width === bounds.width && candidate.Height === bounds.height);
  if (!window) throw new Error(`No native window of ${label} at ${JSON.stringify(bounds)}: ${JSON.stringify(windows)}`);
  const activation = await agent.activate(window.Hwnd);
  if (!activation.Ok) throw new Error(`${label} did not take the foreground: ${JSON.stringify(activation)}`);
}

export async function openTooltip(app: DesktopApp): Promise<TauriWindow> {
  if (process.platform === "win32") await leaveApp(app);
  await app.control.openTooltip();
  return windowAt(app, "tooltip", "tooltip");
}

export async function openArmory(app: DesktopApp): Promise<TauriWindow> {
  if (process.platform === "win32") await leaveApp(app);
  await app.control.openArmory();
  return windowAt(app, "armory", "armory");
}

export async function openSettings(app: DesktopApp): Promise<TauriWindow> {
  await app.control.openSettings();
  return windowAt(app, "desktop-settings", "settings");
}

export async function openOnboarding(app: DesktopApp): Promise<TauriWindow> {
  return windowAt(app, "onboarding", "settings");
}

export async function openFirstRun(app: DesktopApp): Promise<TauriWindow> {
  return windowAt(app, "first-run", "first-run");
}

export async function isOverlayVisible(app: DesktopApp, route: "tooltip" | "armory"): Promise<boolean> {
  const label: WindowLabel = route === "tooltip" ? "tooltip" : "armory";
  return (await app.control.windowInfo(label)).visible;
}

export async function overlayBounds(app: DesktopApp, route: "tooltip" | "armory"): Promise<WindowBounds | null> {
  const label: WindowLabel = route === "tooltip" ? "tooltip" : "armory";
  return (await app.control.windowInfo(label)).bounds;
}

export async function captureTexts(app: DesktopApp, window: TauriWindow, texts: readonly string[]): Promise<void> {
  for (const text of texts) {
    await app.control.writeClipboardText(text);
    const captured = expect.poll(async () => (await window.matching(".clipboard-item", text)).length, { timeout: 15_000 }).toBeGreaterThan(0);
    if (process.platform !== "win32") {
      await captured;
      continue;
    }
    try {
      await captured;
    } catch (error) {
      const agent = await win32Agent();
      const seen = { clipboard: await agent.clipboard(), foreground: await agent.foreground(), runtime: await app.control.runtimeStatus() };
      throw new Error(`${text} was not captured; ${JSON.stringify(seen)}`, { cause: error });
    }
  }
}

export async function clickTrayItem(app: DesktopApp, id: string): Promise<void> {
  await app.control.clickTrayItem(id);
}

/**
 * Real input outside the webview: WebKitWebDriver and msedgedriver synthesize pointer and key
 * actions inside the webview, so native drag-and-drop, window-manager moves and native dialogs
 * never receive them. Linux uses X11 XTEST (`xdotool`), Windows SendInput through the Win32 agent.
 */
function xdotool(args: string[]): string {
  const result = spawnSync("xdotool", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`xdotool ${args.join(" ")} failed: ${result.stderr || result.error}`);
  return result.stdout.trim();
}

/** Visible X windows titled exactly like the native confirmation dialog (none: exit 1). */
function confirmDialogs(): string[] {
  const result = spawnSync("xdotool", ["search", "--onlyvisible", "--name", `^${CONFIRM_DIALOG_TITLE}$`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}

/**
 * Moves the real pointer onto `element` from the screen corner, so it receives a fresh
 * `mouseenter`: hover-revealed controls (shown on pointer highlight, which an action resets)
 * then appear as for a user even when the pointer already rested on the element.
 */
export async function nativeHover(window: TauriWindow, element: WebElement): Promise<void> {
  const point = await window.screenPoint(element);
  if (process.platform === "win32") {
    const agent = await win32Agent();
    await agent.move(0, 0);
    await delay(30);
    await agent.move(point.x, point.y);
    await delay(50);
    return;
  }
  xdotool([
    "mousemove", "0", "0", "sleep", "0.03",
    "mousemove", String(point.x), String(point.y), "sleep", "0.05",
  ]);
}

/** Presses the left button on `element`, moves by (dx, dy) in steps, and optionally releases. */
export async function nativePointerDrag(
  window: TauriWindow,
  element: WebElement,
  dx: number,
  dy: number,
  release = true,
): Promise<void> {
  const start = await window.screenPoint(element);
  const steps = 10;
  const points = Array.from({ length: steps }, (_, step) => ({
    x: Math.round(start.x + (dx * (step + 1)) / steps),
    y: Math.round(start.y + (dy * (step + 1)) / steps),
  }));
  if (process.platform === "win32") {
    const agent = await win32Agent();
    await agent.move(start.x, start.y);
    await delay(100);
    await agent.button(false);
    await delay(120);
    for (const point of points) {
      await agent.move(point.x, point.y);
      await delay(30);
    }
    if (release) await agent.button(true);
    return;
  }
  xdotool([
    "mousemove", String(start.x), String(start.y), "sleep", "0.1",
    "mousedown", "1", "sleep", "0.12",
    ...points.flatMap((point) => ["mousemove", String(point.x), String(point.y), "sleep", "0.03"]),
    ...(release ? ["mouseup", "1"] : []),
  ]);
}

/** Moves the real pointer to the screen corner, away from every overlay. */
export async function parkNativePointer(): Promise<void> {
  if (process.platform === "win32") await (await win32Agent()).move(0, 0);
  else xdotool(["mousemove", "0", "0"]);
}

export async function nativePointerUp(): Promise<void> {
  if (process.platform === "win32") await (await win32Agent()).button(true);
  else xdotool(["mouseup", "1"]);
}

/** One key by its xdotool name (`Escape`); the Win32 agent takes the same name in lower case. */
export async function nativeKey(key: string): Promise<void> {
  if (process.platform === "win32") await (await win32Agent()).keys(key.toLowerCase());
  else xdotool(["key", key]);
}

async function delay(milliseconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  await promise;
}
