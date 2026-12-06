import { API_ERROR_CODE_CONSENT_REQUIRED, type AppDto } from "@hark/contracts";
import * as Device from "expo-device";
import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  Linking,
  Pressable,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import { ConsentView } from "../../src/components/web/consent-view";
import { HoldHint } from "../../src/components/web/hold-hint";
import { LaunchErrorView, SigningInView } from "../../src/components/web/launch-state";
import { WebBarItems, type WebChrome, webHeaderOptions } from "../../src/components/web/web-header";
import { ApiError, api } from "../../src/lib/api";
import { getDirectoryGeneration, refreshDirectory } from "../../src/lib/app-directory";
import { API_URL } from "../../src/lib/auth";
import { alertFailure, haptic } from "../../src/lib/haptics";
import { openExternalLink } from "../../src/lib/inbox-body";
import { previewApps } from "../../src/lib/inbox-preview";
import { onKeyCommand } from "../../src/lib/key-commands";
import { useLayout } from "../../src/lib/layout";
import { backOr } from "../../src/lib/navigation";
import {
  buildBridgeScript,
  buildResolveScript,
  cacheApps,
  cachedApp,
  classifyWebViewNavigation,
  getCachedStripColor,
  hostOf,
  isAppOrigin,
  isDarkColor,
  isEdgeToEdgeApp,
  openWebExitLink,
  originOf,
  parseBridgeMessage,
  pickStripColor,
  resolveLaunchUrl,
  revokeWebApp,
  setCachedStripColor,
  setEdgeToEdgeApp,
  webViewSource,
} from "../../src/lib/web-apps";
import { clearWebsiteDataForOrigin } from "../../src/lib/website-data";
import { paletteForScheme } from "../../src/ui/tokens";

type Phase = "loading" | "consent" | "ready" | "error";

interface Pass {
  token: string;
  expiresAt: number;
}

/** Reuse a prefetched pass only while it has comfortable validity left. */
const PASS_REUSE_MARGIN_MS = 30_000;
const SHARK_ORIGIN = originOf(API_URL);

/**
 * A web app, signed in with a SHark pass.
 *
 * iPhone and compact windows keep the chromeless contract web-app authors
 * build for: no header, a status strip in the page's colour, a two-finger
 * hold for the SHark menu, the left-edge swipe walking page history first.
 * The first opens teach the gesture with a Liquid Glass hint.
 *
 * iPad regular windows get the native navigation bar in the page's colour
 * with glass items: Close, Back, Forward, Reload; Open in Safari, App Info,
 * Switch App, and More (Stop Signing In).
 *
 * First-party pages on SHark's own origin post the pass to `/apps/enter` with
 * `X-Shark-Entry: 1` so the web view receives a SHark browser session without
 * leaking the pass in the URL.
 */
export default function WebAppScreen() {
  const params = useLocalSearchParams<{ id: string; url?: string }>();
  const id = String(params.id);
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const colorScheme = useColorScheme();
  const schemeKey = colorScheme === "dark" ? "dark" : "light";
  const activePalette = paletteForScheme(colorScheme);
  const simulatorPreview = __DEV__ && !Device.isDevice;
  const webView = useRef<WebView>(null);
  // The pass requested while a third-party page starts loading; the page's
  // first getToken() takes it (or a fresh one if it failed or is expiring).
  const prefetched = useRef<Promise<Pass> | null>(null);
  const currentUrl = useRef<string | null>(null);
  const mounted = useRef(true);
  const startSeq = useRef(0);
  const [app, setApp] = useState<AppDto | null>(() => cachedApp(id) ?? null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The app is gone (404): trying again can't help, only Back to SHark.
  const [removed, setRemoved] = useState(false);
  // "Signing you in…" stays over the web view until its first page has
  // loaded, so opening an app never shows a blank page.
  const [pageLoaded, setPageLoaded] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  // iPad-sized windows get the native bar instead of the hidden two-finger menu.
  const { regular } = useLayout();
  const [stripColor, setStripColor] = useState(
    () => getCachedStripColor(id, schemeKey) ?? activePalette.background,
  );
  const [reloadKey, setReloadKey] = useState(0);
  // Pass posted by the first load of an app on SHark's own origin.
  const [entryPass, setEntryPass] = useState<string | null>(null);
  // Safari's rule: a page that sets viewport-fit=cover draws under the status
  // bar and home indicator and handles the edges with env(safe-area-inset-*).
  const [edgeToEdge, setEdgeToEdge] = useState(() => isEdgeToEdgeApp(id));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Keep the default strip color in sync when appearance changes before the page reports a theme.
  useEffect(() => {
    setStripColor(getCachedStripColor(id, schemeKey) ?? paletteForScheme(schemeKey).background);
  }, [id, schemeKey]);

  const close = useCallback(() => backOr("/apps"), []);

  const issuePass = useCallback(
    async (generation: number, input: Parameters<typeof api.getAppPass>[1] = {}): Promise<Pass> => {
      if (simulatorPreview) {
        return {
          token: `preview.${Date.now().toString(36)}.pass`,
          expiresAt: Date.now() + 120_000,
        };
      }
      const result = await api.getAppPass(id, input);
      if (mounted.current && generation === getDirectoryGeneration()) {
        cacheApps([result.app], generation);
        setApp(result.app);
      }
      return { token: result.token, expiresAt: Date.parse(result.expiresAt) };
    },
    [id, simulatorPreview],
  );

  const start = useCallback(async () => {
    const seq = ++startSeq.current;
    const generation = getDirectoryGeneration();
    const isCurrent = () =>
      mounted.current && seq === startSeq.current && generation === getDirectoryGeneration();

    setPhase("loading");
    setErrorMessage(null);
    setRemoved(false);
    setPageLoaded(false);
    setEntryPass(null);
    prefetched.current = null;
    currentUrl.current = null;
    setCanGoBack(false);
    setCanGoForward(false);
    setEdgeToEdge(isEdgeToEdgeApp(id));

    try {
      let current = cachedApp(id, generation) ?? null;
      if (simulatorPreview) current = current ?? previewApps.find((item) => item.id === id) ?? null;
      else if (!current) current = (await api.getApp(id)).app;
      if (!isCurrent()) return;
      if (!current) {
        setRemoved(true);
        throw new Error("This app is no longer available.");
      }
      cacheApps([current], generation);
      setApp(current);
      if (!current.consentedAt) {
        setPhase("consent");
        return;
      }
      if (current.origin === SHARK_ORIGIN) {
        // First-party pages on SHark's own origin post the pass to `/apps/enter`
        // on initial navigation, so wait for the pass before mounting the WebView.
        const pass = await issuePass(generation);
        if (!isCurrent()) return;
        setEntryPass(pass.token);
        setPhase("ready");
      } else {
        // Third-party pages start loading while their pass is issued; a failure
        // still ends in consent or the error view below.
        const pass = issuePass(generation);
        prefetched.current = pass;
        setPhase("ready");
        await pass;
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof ApiError && error.code === API_ERROR_CODE_CONSENT_REQUIRED) {
        setPhase("consent");
        return;
      }
      if (error instanceof ApiError && error.status === 404) setRemoved(true);
      setErrorMessage(
        error instanceof ApiError && error.status === 404
          ? "This app was removed."
          : error instanceof Error
            ? error.message
            : "Couldn’t open this app.",
      );
      setPhase("error");
    }
  }, [id, issuePass, simulatorPreview]);

  useEffect(() => {
    void start();
  }, [start]);

  // Stable page actions, shared by the iPad bar, the SHark menu, and ⌘ keys.
  const goBack = useCallback(() => webView.current?.goBack(), []);
  const goForward = useCallback(() => webView.current?.goForward(), []);
  const reload = useCallback(() => webView.current?.reload(), []);
  const appId = app?.id;
  const appUrlForSafari = app?.url;
  // Safari never receives a pass, so the page opens signed out there.
  const openInSafari = useCallback(() => {
    const target = currentUrl.current ?? appUrlForSafari;
    if (target) void openExternalLink(target, undefined, { confirmHttp: false });
  }, [appUrlForSafari]);
  const showAppInfo = useCallback(() => {
    if (appId) router.push({ pathname: "/apps/[id]", params: { id: appId, from: "web" } });
  }, [appId, router]);

  // ⌘R, ⌘[, ⌘], and ⌘W from a hardware keyboard while this app is in front.
  useFocusEffect(
    useCallback(() => {
      const subscriptions = [
        onKeyCommand("reload", reload),
        onKeyCommand("back", goBack),
        onKeyCommand("forward", goForward),
        onKeyCommand("close", close),
      ];
      return () => {
        for (const unsubscribe of subscriptions) unsubscribe();
      };
    }, [close, goBack, goForward, reload]),
  );

  // The left-edge swipe walks back through the page's history first and only
  // returns to SHark once the web view is on its first page.
  useEffect(() => {
    navigation.setOptions({ gestureEnabled: !canGoBack });
  }, [canGoBack, navigation]);

  const appUrl = app?.url;
  const appOriginValue = app?.origin;
  // Keyed on primitives so refreshed app metadata never reloads the page.
  const launchUrl = useMemo(
    () =>
      appUrl && appOriginValue
        ? resolveLaunchUrl({ url: appUrl, origin: appOriginValue }, params.url)
        : null,
    [appUrl, appOriginValue, params.url],
  );
  const source = useMemo(
    () =>
      launchUrl && appOriginValue
        ? webViewSource(launchUrl, appOriginValue, SHARK_ORIGIN, entryPass)
        : null,
    [launchUrl, appOriginValue, entryPass],
  );
  const bridgeScript = useMemo(
    () => (appOriginValue ? buildBridgeScript(appOriginValue) : ""),
    [appOriginValue],
  );

  const approve = async (sharing: { shareName: boolean; shareEmail: boolean }) => {
    if (!app) return;
    const seq = ++startSeq.current;
    const generation = getDirectoryGeneration();
    const isCurrent = () =>
      mounted.current && seq === startSeq.current && generation === getDirectoryGeneration();

    setPhase("loading");
    setPageLoaded(false);
    try {
      if (simulatorPreview) {
        const approved = { ...app, ...sharing, consentedAt: new Date().toISOString() };
        cacheApps([approved], generation);
        setApp(approved);
      }
      const pass = await issuePass(generation, { consent: true, ...sharing });
      if (!isCurrent()) return;
      if (app.origin === SHARK_ORIGIN) {
        setEntryPass(pass.token);
      } else {
        prefetched.current = Promise.resolve(pass);
      }
      setPhase("ready");
    } catch (error) {
      if (!isCurrent()) return;
      setErrorMessage(error instanceof Error ? error.message : "Couldn’t sign in.");
      setPhase("error");
    }
  };

  const takePass = async (generation: number): Promise<string> => {
    const pending = prefetched.current;
    prefetched.current = null;
    const cached = pending ? await pending.catch(() => null) : null;
    if (generation !== getDirectoryGeneration()) {
      throw new Error("unavailable");
    }
    if (cached && cached.expiresAt - Date.now() > PASS_REUSE_MARGIN_MS) return cached.token;
    return (await issuePass(generation)).token;
  };

  const stopSigningIn = useCallback(() => {
    if (!app) return;
    const targetApp = app;
    Alert.alert(
      `Stop Signing In to ${targetApp.name}?`,
      `SHark will stop sending passes to ${hostOf(targetApp.origin)}. The app may keep you signed in until its own session ends.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop Signing In",
          style: "destructive",
          onPress: () => {
            const generation = getDirectoryGeneration();
            if (simulatorPreview) {
              cacheApps([{ ...targetApp, consentedAt: null }], generation);
              if (mounted.current && generation === getDirectoryGeneration()) close();
              return;
            }
            void revokeWebApp({
              appId: targetApp.id,
              origin: targetApp.origin,
              generation,
              getGeneration: getDirectoryGeneration,
              isMounted: () => mounted.current,
              revokeApp: (appIdToRevoke) => api.revokeApp(appIdToRevoke),
              clearWebsiteData: clearWebsiteDataForOrigin,
              refreshDirectory,
              onSuccess: () => {
                haptic.success();
                close();
              },
              onError: (cause) => {
                alertFailure("Couldn’t Stop Signing In", cause);
              },
            });
          },
        },
      ],
    );
  }, [app, close, simulatorPreview]);

  // The SHark menu: a two-finger hold on the page (or VoiceOver's action on
  // the status strip). On iPad the same actions live in the bar; a hold there
  // shows this sheet as a centred popover.
  const showMenu = () => {
    if (!app) return;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: app.name,
        message: `Signed in with SHark on ${hostOf(app.origin)}`,
        options: [
          "Back to SHark",
          "Reload",
          "Open in Safari",
          "App Info",
          "Stop Signing In",
          "Cancel",
        ],
        destructiveButtonIndex: 4,
        cancelButtonIndex: 5,
      },
      (index) => {
        if (index === 0) close();
        else if (index === 1) reload();
        else if (index === 2) openInSafari();
        else if (index === 3) showAppInfo();
        else if (index === 4) stopSigningIn();
      },
    );
  };

  const onMessage = (event: WebViewMessageEvent) => {
    if (!app) return;
    const message = parseBridgeMessage(event.nativeEvent.data);
    if (!message) return;
    // Only the app's own origin, in a frame that is currently on that origin, may ask.
    const topUrl = currentUrl.current ?? launchUrl;
    const fromAppOrigin =
      isAppOrigin(event.nativeEvent.url, app.origin) &&
      topUrl !== null &&
      isAppOrigin(topUrl, app.origin);
    const generation = getDirectoryGeneration();
    if (message.type === "viewport") {
      if (!fromAppOrigin) return;
      setEdgeToEdgeApp(id, message.cover, generation);
      setEdgeToEdge(message.cover);
      return;
    }
    if (message.type === "theme") {
      if (!fromAppOrigin) return;
      const color = pickStripColor(message.color, message.background);
      if (color) {
        setCachedStripColor(id, schemeKey, color, generation);
        setStripColor(color);
      }
      return;
    }
    if (message.type === "close") {
      if (fromAppOrigin) close();
      return;
    }
    if (message.type === "menu") {
      if (fromAppOrigin) showMenu();
      return;
    }
    if (!fromAppOrigin) return;
    void takePass(generation)
      .then((token) => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        webView.current?.injectJavaScript(buildResolveScript(app.origin, message.id, { token }));
      })
      .catch((error: unknown) => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        const code =
          error instanceof ApiError && error.code === API_ERROR_CODE_CONSENT_REQUIRED
            ? "consent_required"
            : "unavailable";
        webView.current?.injectJavaScript(
          buildResolveScript(app.origin, message.id, { error: code }),
        );
      });
  };

  // Dedicated web-view exit policy: blocks dangerous schemes and SHark/Hark
  // self-links, and ALWAYS confirms everything else (including SSHuv and
  // mailto:/tel:/sms:/other app schemes) with the shared "Open Link?" title.
  const openOutside = (url: string) => {
    if (!app) return;
    const appName = app.name;
    const signInHost = hostOf(app.origin);
    void openWebExitLink(url, {
      openUrl: (target) => Linking.openURL(target),
      confirm: (destination) =>
        new Promise((resolve) => {
          Alert.alert(
            "Open Link?",
            destination.isHttp
              ? `Open ${destination.label} in Safari? Your SHark sign-in stays with ${signInHost}.`
              : `Open ${destination.label}? Your SHark sign-in stays with ${signInHost}.`,
            [
              { text: `Stay in ${appName}`, style: "cancel", onPress: () => resolve(false) },
              {
                text: destination.isHttp ? "Open in Safari" : "Open",
                onPress: () => resolve(true),
              },
            ],
          );
        }),
    });
  };

  const onShouldStartLoad = (request: ShouldStartLoadRequest): boolean => {
    if (!app) return false;
    if (!request.isTopFrame) return true;
    if (classifyWebViewNavigation(request.url, app.origin) === "allow-in-view") return true;
    openOutside(request.url);
    return false;
  };

  const failed = phase === "error" || (phase === "ready" && !launchUrl);
  const ready = phase === "ready" && app !== null && launchUrl !== null;
  const chrome: WebChrome = phase === "consent" ? "close" : regular ? "bar" : "none";
  const appName = app?.name ?? "";
  const headerOptions = useMemo(
    () => webHeaderOptions(chrome, { color: stripColor, title: appName }, colorScheme),
    [appName, chrome, colorScheme, stripColor],
  );

  let content: ReactNode;
  if (phase === "consent" && app) {
    content = (
      <ConsentView app={app} onApprove={(sharing) => void approve(sharing)} onCancel={close} />
    );
  } else if (failed) {
    content = (
      <>
        <StatusBar style="auto" />
        <LaunchErrorView
          app={app}
          message={errorMessage ?? "Something went wrong."}
          onClose={close}
          onRetry={removed ? undefined : () => void start()}
        />
      </>
    );
  } else if (!ready || !app || !launchUrl) {
    content = (
      <>
        <StatusBar style="auto" />
        <SigningInView app={app} />
      </>
    );
  } else {
    content = (
      <View style={[styles.container, { backgroundColor: stripColor }]}>
        <StatusBar style={isDarkColor(stripColor) ? "light" : "dark"} />
        {chrome === "bar" ? null : edgeToEdge ? (
          // Edge to edge, nothing native may sit on the page: the menu button is
          // for VoiceOver only (an action on an element that takes no touches).
          // Everyone else opens the menu with a two-finger hold on the page.
          <View
            accessibilityActions={[{ name: "activate" }]}
            accessibilityHint="Shows SHark options"
            accessibilityLabel="SHark menu"
            accessibilityRole="button"
            accessible
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === "activate") showMenu();
            }}
            pointerEvents="none"
            style={[styles.menuOverlay, { height: insets.top }]}
          />
        ) : (
          /*
            iOS keeps status-bar touches for itself, so this strip mainly serves
            VoiceOver; people open the menu with a two-finger hold on the page.
          */
          <Pressable
            accessibilityHint="Shows SHark options"
            accessibilityLabel="SHark menu"
            accessibilityRole="button"
            delayLongPress={400}
            onLongPress={showMenu}
            onPress={showMenu}
            style={{ height: insets.top, backgroundColor: stripColor }}
          />
        )}
        <WebView
          allowsBackForwardNavigationGestures={canGoBack}
          allowsInlineMediaPlayback
          applicationNameForUserAgent="SHark"
          // Edge to edge, WebKit gets the real safe area, so the page's
          // env(safe-area-inset-*) values are the device's, not 0.
          automaticallyAdjustContentInsets={!edgeToEdge}
          contentInsetAdjustmentBehavior={edgeToEdge ? "never" : "automatic"}
          injectedJavaScriptBeforeContentLoaded={bridgeScript}
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly
          key={reloadKey}
          onContentProcessDidTerminate={() => {
            const generation = getDirectoryGeneration();
            // A spent entry pass cannot be posted again; fetch a fresh one first.
            if (app.origin !== SHARK_ORIGIN) {
              setPageLoaded(false);
              setReloadKey((key) => key + 1);
              return;
            }
            void issuePass(generation)
              .then((pass) => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                setEntryPass(pass.token);
                setPageLoaded(false);
                setReloadKey((key) => key + 1);
              })
              .catch(() => {
                if (!mounted.current || generation !== getDirectoryGeneration()) return;
                setErrorMessage("The page stopped and couldn’t sign in again.");
                setPhase("error");
              });
          }}
          onError={(event) => {
            setErrorMessage(event.nativeEvent.description || "The page couldn’t be loaded.");
            setPhase("error");
          }}
          onLoadEnd={() => setPageLoaded(true)}
          onMessage={onMessage}
          onNavigationStateChange={(state) => {
            currentUrl.current = state.url;
            setCanGoBack(state.canGoBack);
            setCanGoForward(state.canGoForward);
          }}
          onOpenWindow={(event) => {
            const target = event.nativeEvent.targetUrl;
            if (classifyWebViewNavigation(target, app.origin) === "allow-in-view") {
              webView.current?.injectJavaScript(
                `window.location.assign(${JSON.stringify(target)}); true;`,
              );
            } else openOutside(target);
          }}
          onShouldStartLoadWithRequest={onShouldStartLoad}
          originWhitelist={["*"]}
          ref={webView}
          source={source ?? { uri: launchUrl }}
          // Matches the page so the home-indicator inset never shows a white band.
          style={[styles.webView, { backgroundColor: stripColor }]}
          webviewDebuggingEnabled={__DEV__}
        />
        {chrome === "bar" ? null : <HoldHint top={insets.top} />}
        {pageLoaded ? null : (
          <View style={styles.cover}>
            <StatusBar style="auto" />
            <SigningInView app={app} />
          </View>
        )}
      </View>
    );
  }

  return (
    <>
      <Stack.Screen options={headerOptions} />
      {chrome === "bar" ? (
        <WebBarItems
          app={app}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onBack={goBack}
          onClose={close}
          onForward={goForward}
          onInfo={showAppInfo}
          onReload={reload}
          onSafari={openInSafari}
          onStopSigningIn={stopSigningIn}
          ready={ready}
        />
      ) : null}
      {content}
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webView: {
    flex: 1,
  },
  cover: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 5,
  },
  menuOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    left: 0,
    zIndex: 1,
  },
});
