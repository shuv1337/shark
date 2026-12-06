import type { AppDto } from "@hark/contracts";

/**
 * Pure helpers for SHark web apps: launch URL resolution, the JavaScript bridge
 * injected into the web view, bridge message parsing, and the per-user
 * generation-scoped in-memory app cache. Kept free of React Native imports so
 * they stay unit-testable.
 */

/** Name of the hidden resolver the native side calls to settle `getToken()`. */
const RESOLVER = "__harkBridgeResolve";

export type BridgeMessage =
  | { type: "getToken"; id: string }
  | { type: "close" }
  | { type: "menu" }
  | { type: "theme"; color: string | null; background: string | null }
  | { type: "viewport"; cover: boolean };

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** "grafana.example.com": the host every app row shows for an app or its link. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export type WebViewNavigationDecision = "allow-in-view" | "exit";

/**
 * Classifies a top-frame navigation or `window.open` target inside a web app.
 *
 * Allows in-view navigation ONLY for valid `http:` or `https:` URLs whose
 * origin matches `appOrigin`. Non-HTTP(S) schemes (`blob:`, `about:`, `data:`,
 * `javascript:`, `file:`, custom app schemes) and cross-origin HTTP(S) URLs
 * never stay in-view — they return `"exit"` so callers route them through
 * `openWebExitLink` (which blocks dangerous schemes/self-links and confirms
 * external HTTP(S) and app schemes).
 */
export function classifyWebViewNavigation(
  rawUrl: string,
  appOrigin: string,
): WebViewNavigationDecision {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlCharacter(trimmed)) return "exit";
  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(trimmed);
    expected = new URL(appOrigin);
  } catch {
    return "exit";
  }
  const protocol = parsed.protocol.toLowerCase();
  const expectedProtocol = expected.protocol.toLowerCase();
  if (
    (protocol !== "http:" && protocol !== "https:") ||
    (expectedProtocol !== "http:" && expectedProtocol !== "https:")
  ) {
    return "exit";
  }
  return parsed.origin === expected.origin ? "allow-in-view" : "exit";
}

export function isAppOrigin(url: string, origin: string): boolean {
  return classifyWebViewNavigation(url, origin) === "allow-in-view";
}

/** Schemes that web-app content must never navigate the host device to. */
const BLOCKED_WEB_EXIT_SCHEMES = new Set(["javascript:", "data:", "file:", "blob:", "about:"]);

/** Schemes pointing back into SHark or the Expo dev launcher. */
const WEB_EXIT_SELF_SCHEMES = new Set([
  "shark:",
  "hark:",
  "dev.shuv.shark:",
  "exp+shark:",
  "exp+shark-shuv:",
  "exp+hark:",
  "exp:",
  "exps:",
]);
const WEB_EXIT_DEV_LAUNCHER_HOST = "expo-development-client";

export interface WebExitDestination {
  url: string;
  isHttp: boolean;
  /** Destination host (for HTTP/HTTPS) or scheme + target (for app schemes like mailto:/tel:/sshuv:). */
  label: string;
}

/**
 * Classifies a top-frame navigation leaving a web app's origin.
 * Blocks `javascript:`, `data:`, `file:`, `blob:`, `about:`, and SHark/Hark/Expo
 * self-links. Allows HTTP(S) and external app schemes (`mailto:`, `tel:`,
 * `sms:`, `sshuv:`, etc.) — all of which MUST be confirmed before opening.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function classifyWebExitUrl(rawUrl: string): WebExitDestination | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlCharacter(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (BLOCKED_WEB_EXIT_SCHEMES.has(protocol)) return null;
  if (
    WEB_EXIT_SELF_SCHEMES.has(protocol) ||
    parsed.hostname.toLowerCase() === WEB_EXIT_DEV_LAUNCHER_HOST
  ) {
    return null;
  }
  if (protocol === "http:" || protocol === "https:") {
    if (!parsed.hostname) return null;
    return { url: parsed.toString(), isHttp: true, label: parsed.host };
  }
  const scheme = protocol.slice(0, -1);
  const label = parsed.host
    ? `${scheme}://${parsed.host}`
    : parsed.pathname
      ? `${protocol}${parsed.pathname}`
      : protocol;
  return { url: trimmed, isHttp: false, label };
}

export interface OpenWebExitRuntime {
  openUrl: (url: string) => Promise<unknown>;
  confirm: (destination: WebExitDestination) => Promise<boolean>;
}

/**
 * Dedicated link policy for top-frame exits from untrusted web-app content.
 * Blocks dangerous schemes and SHark/Hark self-links, and ALWAYS confirms
 * everything else — including SSHuv (no SSHuv exemption from web content) and
 * `mailto:` / `tel:` / `sms:` / other external app schemes.
 */
export async function openWebExitLink(url: string, runtime: OpenWebExitRuntime): Promise<boolean> {
  const destination = classifyWebExitUrl(url);
  if (!destination) return false;
  const approved = await runtime.confirm(destination);
  if (!approved) return false;
  await runtime.openUrl(destination.url).catch(() => {});
  return true;
}

/**
 * Revokes SHark sign-in for a web app and closes only after `revokeApp`
 * succeeds (matching App Info); failures stay open and surface a retryable error.
 */
export async function revokeWebApp(params: {
  appId: string;
  origin: string;
  generation: number;
  getGeneration: () => number;
  isMounted: () => boolean;
  revokeApp: (appId: string) => Promise<{ app: AppDto }>;
  clearWebsiteData: (origin: string) => Promise<void>;
  refreshDirectory: () => Promise<unknown>;
  onSuccess: (app: AppDto) => void;
  onError: (error: unknown) => void;
}): Promise<boolean> {
  try {
    const result = await params.revokeApp(params.appId);
    if (!params.isMounted() || params.generation !== params.getGeneration()) return false;
    cacheApps([result.app], params.generation);
    await params.clearWebsiteData(params.origin).catch(() => {});
    void params.refreshDirectory().catch(() => {});
    params.onSuccess(result.app);
    return true;
  } catch (error) {
    if (!params.isMounted() || params.generation !== params.getGeneration()) return false;
    params.onError(error);
    return false;
  }
}

const APP_ID_PATTERN = /^app_[A-Za-z0-9_-]{8,64}$/;

/**
 * Extracts the web app a push tap should open. The URL is kept only as a hint;
 * the web view re-checks it against the app origin before loading it.
 */
export function webAppFromNotificationData(data: unknown): { appId: string; url?: string } | null {
  if (!data || typeof data !== "object") return null;
  const value = data as { appId?: unknown; url?: unknown };
  if (typeof value.appId !== "string" || !APP_ID_PATTERN.test(value.appId)) return null;
  return {
    appId: value.appId,
    ...(typeof value.url === "string" && /^https?:/.test(value.url) ? { url: value.url } : {}),
  };
}

/** Opens a requested deep URL only when it belongs to the app; otherwise its launch URL. */
export function resolveLaunchUrl(app: Pick<AppDto, "url" | "origin">, requested?: string): string {
  if (requested && isAppOrigin(requested, app.origin)) return requested;
  return app.url;
}

export interface WebViewSource {
  uri: string;
  method?: "POST";
  body?: string;
  headers?: Record<string, string>;
}

/**
 * The web view's first request. A page on SHark's own origin (the board) is
 * gated by a SHark browser session the web view lacks, so the pass is posted
 * to `/apps/enter`, which sets that session and redirects to the page. The
 * pass travels in the body, never the URL. Other origins load directly.
 */
export function webViewSource(
  launchUrl: string,
  appOrigin: string,
  sharkOrigin: string | null,
  pass: string | null,
): WebViewSource {
  if (!pass || sharkOrigin === null || appOrigin !== sharkOrigin) return { uri: launchUrl };
  const target = new URL(launchUrl);
  if (target.origin !== sharkOrigin) return { uri: launchUrl };
  return {
    uri: `${sharkOrigin}/apps/enter`,
    method: "POST",
    // A header no HTML form can send: the server refuses entry without it.
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Shark-Entry": "1" },
    body: `pass=${encodeURIComponent(pass)}&next=${encodeURIComponent(`${target.pathname}${target.search}`)}`,
  };
}

/**
 * Defines `window.hark` at document start in the main frame, but only while
 * the page is on the app origin. The pass itself is never embedded in the
 * script: each `getToken()` asks native code, which re-checks the origin of
 * the requesting frame before answering.
 */
export function buildBridgeScript(origin: string): string {
  return `(function () {
  var ORIGIN = ${JSON.stringify(origin)};
  if (window.location.origin !== ORIGIN || window.hark) return;
  var pending = {};
  var sequence = 0;
  // Whether the page asked for viewport-fit=cover; null until first read.
  var cover = null;
  function send(message) {
    var bridge = window.ReactNativeWebView;
    if (bridge) bridge.postMessage(JSON.stringify(message));
    else window.webkit.messageHandlers.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  Object.defineProperty(window, ${JSON.stringify(RESOLVER)}, {
    value: function (id, error, token) {
      var entry = pending[id];
      if (!entry) return;
      delete pending[id];
      if (error) entry.reject(new Error(error));
      else entry.resolve(token);
    },
  });
  Object.defineProperty(window, "hark", {
    value: Object.freeze({
      version: 1,
      getToken: function () {
        return new Promise(function (resolve, reject) {
          var id = String(++sequence);
          pending[id] = { resolve: resolve, reject: reject };
          send({ hark: 1, type: "getToken", id: id });
        });
      },
      close: function () {
        send({ hark: 1, type: "close" });
      },
      // True while the page opted into edge to edge (viewport-fit=cover):
      // SHark then draws it under the status bar and home indicator, and
      // env(safe-area-inset-*) reports the real insets.
      get edgeToEdge() {
        return cover === true;
      },
    }),
  });
  // A still two-finger hold opens the SHark menu. Movement or a changing
  // spread (pinch zoom, two-finger scroll) cancels it.
  var hold = null;
  function touchPair(event) {
    var a = event.touches[0];
    var b = event.touches[1];
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
  }
  function cancelHold() {
    if (hold) clearTimeout(hold.timer);
    hold = null;
  }
  document.addEventListener("touchstart", function (event) {
    cancelHold();
    if (event.touches.length !== 2) return;
    hold = { start: touchPair(event), timer: setTimeout(function () {
      hold = null;
      send({ hark: 1, type: "menu" });
    }, 450) };
  }, { capture: true, passive: true });
  document.addEventListener("touchmove", function (event) {
    if (!hold) return;
    if (event.touches.length !== 2) return cancelHold();
    var now = touchPair(event);
    if (Math.abs(now.x - hold.start.x) > 14 || Math.abs(now.y - hold.start.y) > 14 || Math.abs(now.d - hold.start.d) > 14) cancelHold();
  }, { capture: true, passive: true });
  document.addEventListener("touchend", cancelHold, { capture: true, passive: true });
  document.addEventListener("touchcancel", cancelHold, { capture: true, passive: true });
  function reportTheme() {
    var meta = null;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length && !meta; i++) {
      var media = metas[i].getAttribute("media");
      if (!media || window.matchMedia(media).matches) meta = metas[i];
    }
    var background = document.body ? window.getComputedStyle(document.body).backgroundColor : null;
    send({ hark: 1, type: "theme", color: meta ? meta.getAttribute("content") : null, background: background });
  }
  // Safari's opt-in for drawing under the status bar and home indicator.
  function reportViewport() {
    if (typeof document.querySelector !== "function") return;
    var meta = document.querySelector('meta[name="viewport"]');
    var content = meta ? meta.getAttribute("content") || "" : "";
    var next = /(^|[,;\\s])viewport-fit\\s*=\\s*cover(?![\\w-])/i.test(content);
    if (next === cover) return;
    cover = next;
    send({ hark: 1, type: "viewport", cover: next });
  }
  function start() {
    reportTheme();
    reportViewport();
    // Pages (and frameworks) can add or edit the viewport meta later.
    if (typeof MutationObserver === "function" && document.documentElement) {
      new MutationObserver(reportViewport).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["content", "name"],
      });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  window.addEventListener("load", reportTheme);
  // Pages restyle live on an appearance change without reloading, so the strip follows.
  var scheme = window.matchMedia("(prefers-color-scheme: dark)");
  if (scheme.addEventListener) scheme.addEventListener("change", reportTheme);
  else if (scheme.addListener) scheme.addListener(reportTheme);
})();
true;`;
}

/** Script that settles one pending `getToken()` call, guarded by origin again. */
export function buildResolveScript(
  origin: string,
  id: string,
  result: { token: string } | { error: string },
): string {
  const error = "error" in result ? result.error : null;
  const token = "token" in result ? result.token : null;
  return `(function () {
  if (window.location.origin !== ${JSON.stringify(origin)}) return;
  var resolve = window[${JSON.stringify(RESOLVER)}];
  if (resolve) resolve(${JSON.stringify(id)}, ${JSON.stringify(error)}, ${JSON.stringify(token)});
})();
true;`;
}

export function parseBridgeMessage(data: string): BridgeMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.hark !== 1) return null;
  if (record.type === "getToken" && typeof record.id === "string" && record.id.length <= 32) {
    return { type: "getToken", id: record.id };
  }
  if (record.type === "close") return { type: "close" };
  if (record.type === "menu") return { type: "menu" };
  if (record.type === "viewport" && typeof record.cover === "boolean") {
    return { type: "viewport", cover: record.cover };
  }
  if (record.type === "theme") {
    return {
      type: "theme",
      color: typeof record.color === "string" ? record.color.slice(0, 64) : null,
      background: typeof record.background === "string" ? record.background.slice(0, 64) : null,
    };
  }
  return null;
}

/**
 * Picks the status-strip color from the page: `theme-color` first, then the
 * body background, ignoring transparent values. Only simple hex and rgb()
 * forms are accepted so arbitrary CSS never reaches native styles.
 */
export function pickStripColor(color: string | null, background: string | null): string | null {
  for (const candidate of [color, background]) {
    if (!candidate) continue;
    const value = candidate.trim();
    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value;
    const rgb = value.match(/^rgba?\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})(?:,\s*([\d.]+))?\)$/i);
    if (rgb) {
      if (rgb[4] !== undefined && Number(rgb[4]) < 1) continue;
      return `rgb(${rgb[1]}, ${rgb[2]}, ${rgb[3]})`;
    }
  }
  return null;
}

/** Relative luminance check used to choose a light or dark status bar. */
export function isDarkColor(color: string): boolean {
  let r: number;
  let g: number;
  let b: number;
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex?.[1]) {
    const digits =
      hex[1].length === 3
        ? hex[1]
            .split("")
            .map((digit) => digit + digit)
            .join("")
        : hex[1];
    r = Number.parseInt(digits.slice(0, 2), 16);
    g = Number.parseInt(digits.slice(2, 4), 16);
    b = Number.parseInt(digits.slice(4, 6), 16);
  } else {
    const rgb = color.match(/^rgb\((\d{1,3}), (\d{1,3}), (\d{1,3})\)$/);
    if (!rgb) return false;
    r = Number(rgb[1]);
    g = Number(rgb[2]);
    b = Number(rgb[3]);
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 140;
}

const FALLBACK_TINTS = [
  { background: "#171713", foreground: "#FAFAF9" },
  { background: "#E7F0ED", foreground: "#035B49" },
  { background: "#2F55D4", foreground: "#FFFFFF" },
  { background: "#F3C53C", foreground: "#171713" },
  { background: "#E7E5E0", foreground: "#171713" },
] as const;

/** Deterministic letter-tile colors for apps without an icon. */
export function fallbackTint(name: string): (typeof FALLBACK_TINTS)[number] {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return FALLBACK_TINTS[hash % FALLBACK_TINTS.length] ?? FALLBACK_TINTS[0];
}

/**
 * Upstream 0450441 Apps-scroll rule: with `contentInsetAdjustmentBehavior="automatic"`,
 * calling `scrollTo({ y: 0 })` scrolls past the negative resting offset and tucks
 * `"Yours"` and the new team under the navigation bar and stacked search field.
 * Skip scrolling unless the joined team's section actually starts below the top area.
 */
export const APPS_TEAM_SCROLL_THRESHOLD = 120;

export function teamSectionScrollTarget(sectionY: number, headerHeight: number): number | null {
  const target = sectionY - headerHeight;
  return target > APPS_TEAM_SCROLL_THRESHOLD ? target : null;
}

/**
 * Per-user, generation-scoped in-memory app cache so the web view opens without
 * waiting on the list request, while stale requests from a prior account or
 * before sign-out can never refill the cache or be read by another account.
 */
interface CachedAppEntry {
  app: AppDto;
  userId: string;
  generation: number;
}

let activeCacheUserId: string | null = null;
let activeCacheGeneration = 0;
const cache = new Map<string, CachedAppEntry>();

/**
 * Per-app visual hints remembered across opens (`viewport-fit=cover` and
 * scheme-keyed strip colors). Cleared on sign-out and account switch.
 */
const edgeToEdgeApps = new Set<string>();
const stripColors = new Map<string, string>();

/**
 * Updates the active account scope for the web-apps cache and drops all entries
 * from any previous account or generation.
 */
export function setAppCacheScope(userId: string | null, generation: number): void {
  activeCacheUserId = userId;
  activeCacheGeneration = generation;
  cache.clear();
  edgeToEdgeApps.clear();
  stripColors.clear();
}

export function getAppCacheScope(): { userId: string | null; generation: number } {
  return { userId: activeCacheUserId, generation: activeCacheGeneration };
}

/**
 * Stores apps in the active user's cache. Rejects writes while signed out
 * (`activeCacheUserId === null`) or when `expectedGeneration` does not match
 * the active account generation.
 */
export function cacheApps(apps: AppDto[], expectedGeneration?: number): boolean {
  if (activeCacheUserId === null) return false;
  if (expectedGeneration !== undefined && expectedGeneration !== activeCacheGeneration) {
    return false;
  }
  for (const app of apps) {
    cache.set(app.id, {
      app,
      userId: activeCacheUserId,
      generation: activeCacheGeneration,
    });
  }
  return true;
}

/**
 * Reads a cached app only if it belongs to the active signed-in user and
 * generation (and optional `expectedGeneration`).
 */
export function cachedApp(id: string, expectedGeneration?: number): AppDto | undefined {
  if (activeCacheUserId === null) return undefined;
  if (expectedGeneration !== undefined && expectedGeneration !== activeCacheGeneration) {
    return undefined;
  }
  const entry = cache.get(id);
  if (!entry) return undefined;
  if (entry.userId !== activeCacheUserId || entry.generation !== activeCacheGeneration) {
    return undefined;
  }
  return entry.app;
}

/** Clears cached apps and web-view visual hints immediately. */
export function clearCachedApps(): void {
  cache.clear();
  edgeToEdgeApps.clear();
  stripColors.clear();
}

/**
 * Evicts a single app from the per-user web-apps cache and its visual hints
 * (e.g. after an authoritative 404). Respects `expectedGeneration` so a stale
 * 404 from another account cannot evict the active user's entry.
 */
export function evictCachedApp(id: string, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== activeCacheGeneration) {
    return false;
  }
  const deleted = cache.delete(id);
  edgeToEdgeApps.delete(id);
  stripColors.delete(`light:${id}`);
  stripColors.delete(`dark:${id}`);
  return deleted;
}

export function isEdgeToEdgeApp(id: string): boolean {
  return activeCacheUserId !== null && edgeToEdgeApps.has(id);
}

export function setEdgeToEdgeApp(id: string, cover: boolean, expectedGeneration?: number): boolean {
  if (activeCacheUserId === null) return false;
  if (expectedGeneration !== undefined && expectedGeneration !== activeCacheGeneration) {
    return false;
  }
  if (cover) edgeToEdgeApps.add(id);
  else edgeToEdgeApps.delete(id);
  return true;
}

export function getCachedStripColor(id: string, scheme: "light" | "dark"): string | undefined {
  if (activeCacheUserId === null) return undefined;
  return stripColors.get(`${scheme}:${id}`);
}

export function setCachedStripColor(
  id: string,
  scheme: "light" | "dark",
  color: string,
  expectedGeneration?: number,
): boolean {
  if (activeCacheUserId === null) return false;
  if (expectedGeneration !== undefined && expectedGeneration !== activeCacheGeneration) {
    return false;
  }
  stripColors.set(`${scheme}:${id}`, color);
  return true;
}
