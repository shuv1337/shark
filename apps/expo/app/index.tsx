import * as AppleAuthentication from "expo-apple-authentication";
import { Redirect, useLocalSearchParams } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isDeviceSetUp, registerThisDevice } from "../src/lib/account";
import {
  clearAppleSignInError,
  formatAppleSignInError,
  signInWithApple,
  useAppleExchangeCheckPending,
  useAppleExchangeRolledBack,
  useAppleSignInError,
  useAppleSignInInProgress,
} from "../src/lib/apple-auth";
import { useSession } from "../src/lib/auth";
import { isSimulatorPreview } from "../src/lib/inbox-preview";
import { Text } from "../src/ui/text";
import { colors, radius, space } from "../src/ui/tokens";

/** Sign-in button: 50 pt capsule, matching the system's own. */
const BUTTON_HEIGHT = 50;
/**
 * Apple's button draws its capsule 1 pt inside its frame (48 pt in a 50 pt
 * frame), so its frame is 2 pt taller and overlaps its margins by 1 pt.
 */
const APPLE_INSET = 1;
/** How far the "SHark" wordmark grows with Dynamic Type next to its fixed dot. */
const WORDMARK_MAX_SCALE = 1.4;
/** The sign-in column on iPad and other wide windows. */
const COLUMN_WIDTH = 480;

/**
 * Where a signed-in launch goes: straight to the Inbox when this device
 * finished Set Up (registered, notifications allowed), refreshing its
 * registration in the background; to Set Up otherwise. If Keychain is locked
 * (`isDeviceSetUp` throws), routes to `/inbox` where `TabsLayout` shows a
 * retryable unlock prompt instead of misrouting a registered device to Set Up.
 */
function useSignedInRoute(signedIn: boolean): "/inbox" | "/home" | undefined {
  const [route, setRoute] = useState<"/inbox" | "/home">();
  useEffect(() => {
    if (!signedIn) {
      setRoute(undefined);
      return;
    }
    if (isSimulatorPreview) {
      setRoute("/inbox");
      return;
    }
    let current = true;
    void isDeviceSetUp()
      .then((setUp) => {
        if (!current) return;
        if (setUp) void registerThisDevice().catch(() => {});
        setRoute(setUp ? "/inbox" : "/home");
      })
      .catch(() => {
        if (!current) return;
        // Transient Keychain lock: hand off to TabsLayout's retryable error view.
        setRoute("/inbox");
      });
    return () => {
      current = false;
    };
  }, [signedIn]);
  return signedIn ? route : undefined;
}

/**
 * Sign In (Apple-only): the wordmark, one line about what SHark does, and
 * Sign in with Apple pinned at the bottom. Inter is SHark's voice here and on
 * Set Up; everything else inside the app uses the system font.
 */
export default function SignInScreen() {
  const { data: session, isPending } = useSession();
  const appleSignInInProgress = useAppleSignInInProgress();
  const appleExchangeCheckPending = useAppleExchangeCheckPending();
  const appleExchangeRolledBack = useAppleExchangeRolledBack();
  const storedSignInError = useAppleSignInError();
  const params = useLocalSearchParams<{ preview?: string }>();
  const insets = useSafeAreaInsets();
  const colorScheme = useColorScheme();
  const [busy, setBusy] = useState<"apple" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const signInInFlight = useRef(false);
  const scrollView = useRef<ScrollView>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const error = localError ?? storedSignInError;

  // The message runs under the pinned button at the largest text sizes on
  // small iPhones: a hairline marks the edge and the indicator flashes once.
  const scrollable = viewportHeight > 0 && contentHeight > viewportHeight - insets.top + 1;
  useEffect(() => {
    if (scrollable) scrollView.current?.flashScrollIndicators();
  }, [scrollable]);

  // VoiceOver reads a failure without moving focus.
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);

  const previewingSignIn = isSimulatorPreview && params.preview === "1";
  // Never start device registration or signed-in routing while Apple's
  // native-token exchange or launch marker reconciliation is still unresolved.
  const isBusy = busy === "apple" || appleSignInInProgress;
  const exchangeCheckActive =
    !isSimulatorPreview &&
    (appleExchangeCheckPending || (appleExchangeRolledBack && Boolean(session)));
  const effectiveSignedIn =
    (Boolean(session) && !isBusy && !exchangeCheckActive) ||
    (isSimulatorPreview && !previewingSignIn);
  const signedInRoute = useSignedInRoute(effectiveSignedIn);

  if (effectiveSignedIn) {
    return signedInRoute ? <Redirect href={signedInRoute} /> : <View style={styles.screen} />;
  }

  const continueWithApple = async () => {
    if (signInInFlight.current) return;
    signInInFlight.current = true;
    setBusy("apple");
    setLocalError(null);
    clearAppleSignInError();
    try {
      await signInWithApple();
    } catch (err) {
      setLocalError(formatAppleSignInError(err));
    } finally {
      signInInFlight.current = false;
      setBusy(null);
    }
  };

  const dark = colorScheme === "dark";

  return (
    <View style={styles.screen}>
      <StatusBar style="auto" />
      <ScrollView
        alwaysBounceVertical={false}
        contentContainerStyle={[styles.content, { marginBottom: insets.top }]}
        contentInsetAdjustmentBehavior="always"
        onContentSizeChange={(_, height) => setContentHeight(height)}
        onLayout={(event) => setViewportHeight(event.nativeEvent.layout.height)}
        ref={scrollView}
        style={styles.scroll}
      >
        <View
          accessibilityLabel="SHark"
          accessibilityRole="header"
          accessible
          style={styles.wordmark}
        >
          <View style={styles.dot} />
          <Text maxFontSizeMultiplier={WORDMARK_MAX_SCALE} variant="brandMark">
            SHark
          </Text>
        </View>

        <View style={styles.hero}>
          <Text style={styles.headline} variant="brandHero">
            Let the important things find you.
          </Text>
          <Text
            color="secondaryLabel"
            lineBreakStrategyIOS="standard"
            style={styles.message}
            variant="body"
          >
            Sign in to receive source-branded notifications from every service you connect.
          </Text>
        </View>
      </ScrollView>
      <View
        style={[
          styles.footer,
          scrollable && styles.footerEdge,
          { paddingBottom: insets.bottom + space.m },
        ]}
      >
        {error ? (
          <Text
            accessibilityLiveRegion="polite"
            align="center"
            color="danger"
            lineBreakStrategyIOS="standard"
            style={styles.error}
            variant="footnote"
          >
            {error}
          </Text>
        ) : null}
        {isPending || exchangeCheckActive ? (
          <View style={styles.pending}>
            <ActivityIndicator accessibilityLabel="Loading" />
          </View>
        ) : (
          <View>
            <AppleAuthentication.AppleAuthenticationButton
              buttonStyle={
                dark
                  ? AppleAuthentication.AppleAuthenticationButtonStyle.WHITE
                  : AppleAuthentication.AppleAuthenticationButtonStyle.BLACK
              }
              buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
              cornerRadius={radius.capsule(BUTTON_HEIGHT)}
              onPress={() => {
                if (!isBusy) void continueWithApple();
              }}
              style={styles.appleButton}
            />
            {isBusy ? (
              <View
                accessibilityLabel="Signing in with Apple"
                accessible
                pointerEvents="none"
                style={[styles.appleBusy, dark ? styles.appleBusyDark : styles.appleBusyLight]}
              >
                <ActivityIndicator color={dark ? "#000000" : "#FFFFFF"} />
              </View>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}

const column = {
  width: "100%",
  maxWidth: COLUMN_WIDTH,
  alignSelf: "center",
} as const;

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scroll: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: space.xl,
  },
  wordmark: {
    ...column,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.accent,
  },
  hero: {
    ...column,
    flex: 1,
    justifyContent: "center",
    paddingVertical: space.xxxl,
  },
  headline: {
    maxWidth: 340,
  },
  message: {
    marginTop: space.m,
  },
  footer: {
    ...column,
    maxWidth: COLUMN_WIDTH + space.xl * 2,
    gap: space.s,
    paddingTop: space.m,
    paddingHorizontal: space.xl,
  },
  footerEdge: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
  },
  pending: {
    minHeight: BUTTON_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
  },
  appleButton: {
    width: "100%",
    height: BUTTON_HEIGHT + APPLE_INSET * 2,
    marginVertical: -APPLE_INSET,
  },
  appleBusy: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.capsule(BUTTON_HEIGHT),
    borderCurve: "continuous",
  },
  appleBusyLight: {
    backgroundColor: "#000000",
  },
  appleBusyDark: {
    backgroundColor: "#FFFFFF",
  },
  error: {
    paddingHorizontal: space.m,
  },
});
