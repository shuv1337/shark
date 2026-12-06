import { type Href, router, useNavigationContainerRef } from "expo-router";
import { CommonActions, StackActions } from "expo-router/react-navigation";
import { useEffect } from "react";
import { Dimensions } from "react-native";
import { isPad } from "./layout";

/**
 * Navigation helpers shared by every screen. The root layout reports the
 * current path, so these work outside React components too.
 */

let currentPath = "/";

/** Called by the root layout whenever the pathname changes. */
export function setCurrentPath(path: string): void {
  currentPath = path;
}

/**
 * Opens a web app. From inside a web app it replaces the open one (⌘1–9,
 * Switch App), so the stack never piles up apps; anywhere else it pushes.
 * Never inside a sheet: closes the sheet first and opens once it is gone.
 */
export function openWebApp(id: string, url?: string): void {
  goTo({ pathname: "/web/[id]", params: { id, url } });
}

/**
 * Goes back (closes a sheet or web app, pops a screen). When there is
 * nothing to go back to, e.g. after a reload restored the URL, `fallback`
 * replaces it instead, so Close never does nothing.
 */
export function backOr(fallback: Href): void {
  if (router.canGoBack()) router.back();
  else router.replace(fallback);
}

/**
 * Closes the sheet this is called from, then opens `destination` from the
 * screen underneath, once the sheet is gone.
 */
export function leaveSheetThenPush(destination: Destination): void {
  goTo(destination);
}

/**
 * Advances the root `<Stack>` remount epoch only when a previously signed-in
 * user leaves (`A -> null`) or switches (`A -> B`). Transitions from
 * `null`/`undefined` to a user (cold launch or sign-in) keep the epoch so
 * `SignInScreen` stays mounted through Apple's native-token exchange and its
 * error state survives.
 */
export function nextStackEpoch(
  prevUserId: string | null | undefined,
  nextUserId: string | null | undefined,
  epoch: number,
): number {
  if (nextUserId === undefined) return epoch;
  if (prevUserId && prevUserId !== nextUserId) return epoch + 1;
  return epoch;
}

/**
 * Leaves the signed-in app for Sign In (`/`) or Set Up (`/home`): closes the
 * sheet or web app on top, then replaces the tabs, so nothing signed-in stays
 * mounted underneath.
 */
export function leaveAppTo(href: "/" | "/home"): void {
  cancelPendingNavigation();
  if (router.canDismiss()) router.dismissAll();
  router.replace(href);
}

/** The parts of a navigator's state that navigation helpers read. */
interface NavigatorState {
  key: string;
  type?: string;
  index?: number;
  routes: { key?: string; name?: string; params?: object; state?: unknown }[];
  preloadedRoutes?: unknown[];
}

/** Root routes presented as sheets (`app/_layout.tsx`). */
export const SHEET_ROUTES: ReadonlySet<string> = new Set([
  "apps/[id]",
  "pages/[id]",
  "join/[code]",
  "reply/[id]",
  "settings",
]);

/** The root Stack's state: expo-router nests it under its own `__root` route. */
function rootStack(): NavigatorState | undefined {
  const container = navigationRef?.getRootState() as NavigatorState | undefined;
  return container?.routes?.[0]?.state as NavigatorState | undefined;
}

/** The root stack's top route when it is a sheet. */
function topSheet(): { key: string; name: string; stackKey: string } | null {
  const stack = rootStack();
  const top = stack?.routes[stack.index ?? stack.routes.length - 1] as
    | { key?: string; name?: string }
    | undefined;
  if (!stack || !top?.key || !top.name || !SHEET_ROUTES.has(top.name)) return null;
  return { key: top.key, name: top.name, stackKey: stack.key };
}

/** Closes the sheet on top of the app, if any. */
export function closeTopSheet(): boolean {
  const sheet = topSheet();
  if (!sheet || !navigationRef) return false;
  navigationRef.dispatch({ ...StackActions.pop(), target: sheet.stackKey });
  return true;
}

/**
 * A sheet with unsaved work (e.g. a reply draft) that has to ask before it
 * closes. `ask` resolves true once the sheet has closed, false when the person
 * keeps editing. `cancel` closes the prompt as Keep Editing.
 */
export interface LeaveGuard {
  ask(): Promise<boolean>;
  cancel(): boolean;
}

let leaveGuard: { routeKey: string; guard: LeaveGuard } | null = null;

/** Registers a close guard for the currently open sheet. Returns the removal. */
export function setLeaveGuard(routeKey: string, guard: LeaveGuard): () => void {
  const entry = { routeKey, guard };
  leaveGuard = entry;
  return () => {
    if (leaveGuard === entry) leaveGuard = null;
  };
}

function guardOfTopSheet(): LeaveGuard | null {
  const sheet = topSheet();
  return sheet && leaveGuard?.routeKey === sheet.key ? leaveGuard.guard : null;
}

/** Esc and ⌘W with a sheet up: close the sheet's prompt or close the sheet. */
export function escapeTopSheet(): boolean {
  if (guardOfTopSheet()?.cancel()) return true;
  return closeTopSheet();
}

/** The three tabs' stacks (`app/(tabs)`). */
export type TabName = "(inbox)" | "(apps)" | "(teams)";

const TAB_ROOT_SCREEN: Record<TabName, string> = {
  "(inbox)": "inbox",
  "(apps)": "apps/index",
  "(teams)": "teams/index",
};

/** Where a link into a tab goes: the tab, optional root-screen params, and the screen above its root. */
export interface TabLink {
  tab: TabName;
  params?: Record<string, string>;
  screen?: { name: string; params: Record<string, string> };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** "a=1&b=two" → { a: "1", b: "two" } (React Native has no full URLSearchParams). */
function queryParams(query: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? "" : pair.slice(eq + 1);
    params[safeDecode(key.replace(/\+/g, " "))] = safeDecode(value.replace(/\+/g, " "));
  }
  return params;
}

/**
 * Normalizes incoming system URLs for SHark:
 * - accepts legacy `hark://` links alongside `shark://`;
 * - rewrites the legacy `/projects` route to `/inbox` (both cold and warm).
 */
export function normalizeSystemPath(url: string): string {
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/(\/?)([^?#]*)(.*)$/i.exec(url);
  if (schemeMatch) {
    const [, rawScheme = "", extraSlash = "", path = "", rest = ""] = schemeMatch;
    const scheme = rawScheme.toLowerCase() === "hark" ? "shark" : rawScheme;
    const route = path.replace(/^\/+|\/+$/g, "");
    const rewritten = route === "projects" ? "inbox" : path;
    return `${scheme}://${extraSlash}${rewritten}${rest}`;
  }
  const pathMatch = /^([^?#]*)(.*)$/.exec(url);
  if (!pathMatch) return url;
  const [, path = "", rest = ""] = pathMatch;
  const route = path.replace(/^\/+|\/+$/g, "");
  if (route === "projects") return `/inbox${rest}`;
  return url;
}

/**
 * The tab and screen a link opens, for every route that lives in a tab's
 * stack: Inbox (`/inbox`, `/inbox-detail`, `/notification-detail`, legacy
 * `/projects`, `/project/…`, `/notification/…`), Apps (`/apps`), Teams
 * (`/teams`, `/teams/…`, `/oncall`). Null for root screens, sheets, web apps,
 * and unknown links, which Expo Router handles directly.
 */
export function tabLinkOf(path: string): TabLink | null {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/\/?)?\/*([^?#]*)(?:\?([^#]*))?/i.exec(path);
  if (!match) return null;
  const segments = (match[1] ?? "").split("/").filter(Boolean).map(safeDecode);
  const query = queryParams(match[2] ?? "");
  const [first, second, third] = segments;
  if (third !== undefined) return null;
  const screen = (name: string, extra: Record<string, string> = {}) => ({
    name,
    params: { ...query, ...extra },
  });
  const root = (tab: TabName): TabLink =>
    Object.keys(query).length > 0 ? { tab, params: query } : { tab };
  switch (first) {
    case "inbox":
    case "projects":
      return second ? null : root("(inbox)");
    case "history":
      return second ? null : { tab: "(inbox)", screen: screen("history") };
    case "activity":
      return second ? null : { tab: "(inbox)", screen: screen("activity") };
    case "inbox-detail":
      return second ? null : { tab: "(inbox)", screen: screen("inbox-detail") };
    case "notification-detail":
      return second ? null : { tab: "(inbox)", screen: screen("notification-detail") };
    case "project":
      return second
        ? { tab: "(inbox)", screen: screen("project/[project]", { project: second }) }
        : null;
    case "notification":
      return second
        ? { tab: "(inbox)", screen: screen("notification/[id]", { id: second }) }
        : null;
    case "apps":
      return second ? null : root("(apps)");
    case "teams":
      return second
        ? { tab: "(teams)", screen: screen("teams/[id]", { id: second }) }
        : root("(teams)");
    case "oncall":
      return second ? null : { tab: "(teams)", screen: screen("oncall") };
    default:
      return null;
  }
}

function sameParams(a: object | undefined, b: Record<string, string>): boolean {
  const left = (a ?? {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(b)]);
  return [...keys].every((key) => String(left[key] ?? "") === String(b[key] ?? ""));
}

/**
 * Opens a link into a tab the same way every time: whatever was above the tabs
 * (e.g. a web app) goes, the tab is selected, and its stack becomes
 * [root, target] with Back to the root.
 */
function openTabLink(path: string): boolean {
  const link = tabLinkOf(path);
  const root = rootStack();
  if (!link || !root || !navigationRef) return false;
  const tabsIndex = root.routes.findIndex((route) => route.name === "(tabs)");
  const tabs = root.routes[tabsIndex]?.state as NavigatorState | undefined;
  const stack = tabs?.routes.find((route) => route.name === link.tab)?.state as
    | NavigatorState
    | undefined;
  if (!tabs) return false;
  const above = root.routes.length - 1 - tabsIndex;
  if (above > 0) navigationRef.dispatch({ ...StackActions.pop(above), target: root.key });
  const home = stack?.routes[0];
  const rootParams = link.params;
  if (!stack || !home) {
    const target = link.screen;
    navigationRef.dispatch({
      ...CommonActions.navigate(
        target
          ? {
              name: link.tab,
              params: { screen: target.name, params: target.params, initial: false },
            }
          : rootParams
            ? {
                name: link.tab,
                params: { screen: TAB_ROOT_SCREEN[link.tab], params: rootParams },
              }
            : { name: link.tab },
      ),
      target: tabs.key,
    });
    return true;
  }
  navigationRef.dispatch({ ...CommonActions.navigate({ name: link.tab }), target: tabs.key });
  const top = stack.routes[stack.routes.length - 1];
  const target = link.screen;
  const homeMatches = !rootParams || sameParams(home.params, rootParams);
  const showing =
    target &&
    stack.routes.length === 2 &&
    top?.name === target.name &&
    sameParams(top.params, target.params);
  if (showing || (!target && stack.routes.length === 1 && homeMatches)) return true;
  const nextHome = rootParams
    ? {
        ...home,
        params: { ...(home.params as Record<string, unknown> | undefined), ...rootParams },
      }
    : home;
  const routes = target ? [nextHome, { name: target.name, params: target.params }] : [nextHome];
  navigationRef.dispatch({
    ...CommonActions.reset({
      ...stack,
      index: routes.length - 1,
      routes,
      preloadedRoutes: [],
    } as never),
    target: stack.key,
  });
  return true;
}

/**
 * Every link that arrives while the app runs (called by
 * `app/+native-intent.tsx`). Closes any open sheet first, opens tab links
 * inside their tab stack, and hands root screens/sheets/unknown paths to Expo
 * Router.
 */
export function followLink(path: string): string | null | Promise<string | null> {
  const normalized = normalizeSystemPath(path);
  const open = () =>
    outsideApp() && tabLinkOf(normalized) ? null : openTabLink(normalized) ? null : normalized;
  const ready = whenSheetsGone();
  return ready === true ? open() : ready.then((go) => (go ? open() : null));
}

function closeSheet(sheet: { key: string }): Promise<boolean> {
  const guard = guardOfTopSheet();
  const closing = guard ? guard.ask() : Promise.resolve(closeTopSheet());
  return closing.then((closed) => {
    if (!closed) return false;
    const gone: Promise<void> = sheetGone(sheet.key).then(() => {
      if (sheetLeaving === gone) sheetLeaving = null;
    });
    sheetLeaving = gone;
    return gone.then(() => true);
  });
}

/** Runs `open` immediately if no sheet is up, or after the top sheet finishes closing. */
export function afterSheets(open: () => void): void {
  const ready = whenSheetsGone();
  if (ready === true) open();
  else
    void ready.then((go) => {
      if (go) open();
    });
}

let latestRequest = 0;
let sheetLeaving: Promise<void> | null = null;

/** Invalidates any deferred `afterSheets` navigation waiting for a sheet to close. */
export function cancelPendingNavigation(): void {
  latestRequest += 1;
}

function whenSheetsGone(): true | Promise<boolean> {
  const request = ++latestRequest;
  const sheet = topSheet();
  const waiting = sheet ? closeSheet(sheet) : sheetLeaving?.then(() => true);
  if (!waiting) return true;
  return waiting.then((go) => go && request === latestRequest);
}

/** A route as a path or in the router's object form (`/pages/[id]` + params). */
export type Destination =
  | string
  | { pathname: string; params?: Record<string, string | undefined> };

/** The path of a destination: `[param]` segments filled in, the rest as a query. */
export function destinationPath(destination: Destination): string {
  if (typeof destination === "string") return destination;
  const params: Record<string, string | undefined> = { ...destination.params };
  const path = destination.pathname.replace(/\[([^\]]+)\]/g, (_, name: string) => {
    const value = params[name] ?? "";
    delete params[name];
    return encodeURIComponent(value);
  });
  const query = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return query ? `${path}?${query}` : path;
}

/**
 * The single entry point into the app from outside the current screen:
 * notification taps (detail, page, join, on-call, web app), keyboard
 * shortcuts, the pages accessory, sheet actions, and resumed invites.
 */
export function goTo(destination: Destination, options?: { shouldProceed?: () => boolean }): void {
  const path = normalizeSystemPath(destinationPath(destination));
  afterSheets(() => {
    if (options?.shouldProceed && !options.shouldProceed()) return;
    if (outsideApp() && tabLinkOf(path)) return;
    if (openTabLink(path)) return;
    const href = path as Href;
    if (path.startsWith("/web/") && topRouteName() === "web/[id]") router.replace(href);
    else router.push(href);
  });
}

function outsideApp(): boolean {
  return currentPath === "/" || currentPath === "/home";
}

function topRouteName(): string | undefined {
  const stack = rootStack();
  if (!stack) return currentPath.startsWith("/web/") ? "web/[id]" : undefined;
  return stack.routes[stack.index ?? stack.routes.length - 1]?.name;
}

const leaving = new Map<string, () => void>();
const SHEET_DISMISS_MS = 1000;

function sheetGone(routeKey: string): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(fallback);
      leaving.delete(routeKey);
      resolve();
    };
    const fallback = setTimeout(done, SHEET_DISMISS_MS);
    leaving.set(routeKey, done);
  });
}

/** Root layout only: releases a link waiting for a closing sheet. */
export function rootTransitionEnded(routeKey: string | undefined, closing: boolean): void {
  if (!routeKey || !closing) return;
  leaving.get(routeKey)?.();
}

interface NavigationRef {
  getRootState(): unknown;
  dispatch(action: object): void;
}

let navigationRef: NavigationRef | null = null;

/** How many `(tabs)` navigators the navigation state holds (must be at most 1). */
export function tabNavigatorCount(state: unknown): number {
  return tabNavigatorPaths(state).length;
}

function tabNavigatorPaths(state: unknown): string[] {
  const paths: string[] = [];
  const walk = (node: unknown, path: string[]) => {
    const routes = (node as { routes?: { name?: string; state?: unknown }[] } | undefined)?.routes;
    for (const route of routes ?? []) {
      const here = [...path, route.name ?? "?"];
      if (route.name === "(tabs)") paths.push(here.join(" > "));
      if (route.state) walk(route.state, here);
    }
  };
  walk(state, []);
  return paths;
}

/** Root layout only: connects `navigation.ts` to the root container. */
export function setNavigationRef(ref: NavigationRef | null): void {
  navigationRef = ref;
}

export function useNavigationForLinks(): void {
  const navigation = useNavigationContainerRef();
  useEffect(() => {
    setNavigationRef(navigation as unknown as NavigationRef);
    return () => {
      setNavigationRef(null);
    };
  }, [navigation]);
  useEffect(() => {
    if (!__DEV__) return;
    let last = -1;
    return navigation.addListener("state", () => {
      const paths = tabNavigatorPaths(navigation.getRootState());
      const count = paths.length;
      if (count === last) return;
      last = count;
      const device = `${isPad ? "iPad" : "iPhone"} ${Math.round(Dimensions.get("window").width)} pt`;
      if (count > 1) {
        const root = rootStack()
          ?.routes.map((route) => route.name)
          .join(", ");
        console.warn(
          `[nav-invariant] ${device}: ${count} tab navigators mounted: ${paths.join(" | ")} (root stack: ${root})`,
        );
      } else {
        console.log(`[nav-invariant] ${device}: ${count} tab navigator${count === 1 ? "" : "s"}`);
      }
    });
  }, [navigation]);
}

function dropPreloadedRoutes(state: NavigatorState, dispatch: (action: object) => void): void {
  if (state.type === "stack" && state.preloadedRoutes?.length) {
    dispatch({
      ...CommonActions.reset({ ...state, preloadedRoutes: [] } as never),
      target: state.key,
    });
  }
  for (const route of state.routes) {
    if (route.state) dropPreloadedRoutes(route.state as NavigatorState, dispatch);
  }
}

/** Drops screens left preloaded by a dismissed `Link.Preview`. */
export function dropLeftoverPreviews(): void {
  const root = navigationRef?.getRootState() as NavigatorState | undefined;
  if (root && navigationRef) dropPreloadedRoutes(root, navigationRef.dispatch.bind(navigationRef));
}

/**
 * Rewrites links arriving while the signed-in app is running:
 * - normalizes legacy `hark://` and `/projects` -> `/inbox`;
 * - redirects launch-chain links (`shark://`, `hark://`, `/`, `/home`) straight
 *   to `/inbox` when inside the signed-in app so they never stack a second tab
 *   navigator; leaves them alone on Sign In (`/`) and Set Up (`/home`).
 */
export function linkWhileRunning(url: string): string {
  const normalized = normalizeSystemPath(url);
  if (currentPath === "/" || currentPath === "/home") return normalized;
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/\/?)([^?#]*)(.*)$/i.exec(normalized);
  if (schemeMatch) {
    const [, scheme = "", path = "", rest = ""] = schemeMatch;
    const route = path.replace(/^\/+|\/+$/g, "");
    return route === "" || route === "home" ? `${scheme}inbox${rest}` : normalized;
  }
  const pathMatch = /^([^?#]*)(.*)$/.exec(normalized);
  if (!pathMatch) return normalized;
  const [, path = "", rest = ""] = pathMatch;
  const route = path.replace(/^\/+|\/+$/g, "");
  return route === "" || route === "home" ? `/inbox${rest}` : normalized;
}
