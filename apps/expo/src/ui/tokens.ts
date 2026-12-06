import {
  DarkTheme,
  DefaultTheme,
  type NativeStackNavigationOptions,
  type Theme,
} from "expo-router";
import {
  type ColorSchemeName,
  type ColorValue,
  DynamicColorIOS,
  Platform,
  type TextProps,
  type TextStyle,
} from "react-native";

/**
 * Design tokens for SHark's Liquid Glass shell.
 * Adaptive light/dark navy and warm red via DynamicColorIOS.
 */

/** Light appearance hex values (SHark warm red on warm paper). */
export const lightPalette = {
  background: "#FAFAF9",
  groupedBackground: "#F2F1ED",
  cell: "#FFFFFF",
  label: "#171713",
  secondaryLabel: "#6B6A63",
  tertiaryLabel: "#73716A",
  placeholder: "#A3A199",
  separator: "#E7E5E0",
  fill: "#F0EEE9",
  fillPressed: "#E7E5E0",
  accent: "#B64E36",
  accentPressed: "#9F422F",
  accentSoft: "rgba(182, 78, 54, 0.10)",
  /** Prominent native toolbar tint (white UIKit label >= 4.5:1 in light and dark). */
  prominentAccent: "#B64E36",
  danger: "#C93B2C",
  /** High-contrast danger text on `dangerSoft` pills/capsules (>= 4.5:1). */
  dangerOnSoft: "#A32A1E",
  dangerSoft: "#FBEAE7",
  warning: "#D48A16",
  onAccent: "#FFFFFF",
} as const;

export type ColorName = keyof typeof lightPalette;
export type Palette = Readonly<Record<ColorName, string>>;

/** Dark appearance hex values (SHark navy surfaces with warm red actions). */
export const darkPalette = {
  background: "#0C1119",
  groupedBackground: "#0C1119",
  cell: "#141D2B",
  label: "#E7ECF3",
  secondaryLabel: "#B9C3D1",
  tertiaryLabel: "#8995A6",
  placeholder: "#6E7B8F",
  separator: "rgba(255, 255, 255, 0.10)",
  fill: "rgba(255, 255, 255, 0.08)",
  fillPressed: "rgba(255, 255, 255, 0.14)",
  accent: "#DE6B56",
  accentPressed: "#E87B66",
  accentSoft: "rgba(222, 107, 86, 0.18)",
  prominentAccent: "#B64E36",
  danger: "#FCA5A5",
  dangerOnSoft: "#FCA5A5",
  dangerSoft: "rgba(252, 165, 165, 0.16)",
  warning: "#FFB44A",
  onAccent: "#0C1119",
} as const satisfies Palette;

/** Increase Contrast light overrides. */
const highContrastLight: Partial<Palette> = {
  label: "#000000",
  secondaryLabel: "#4F4E48",
  tertiaryLabel: "#57554F",
  placeholder: "#85837B",
  separator: "#C9C6BE",
  fill: "#E4E1DA",
  fillPressed: "#D9D6CE",
  accent: "#9F422F",
  accentPressed: "#883525",
  prominentAccent: "#9F422F",
  danger: "#A32A1E",
  dangerOnSoft: "#8A2117",
};

/** Increase Contrast dark overrides. */
const highContrastDark: Partial<Palette> = {
  label: "#FFFFFF",
  secondaryLabel: "#D5DDE8",
  tertiaryLabel: "#B9C3D1",
  placeholder: "#8995A6",
  separator: "rgba(255, 255, 255, 0.22)",
  fill: "rgba(255, 255, 255, 0.14)",
  fillPressed: "rgba(255, 255, 255, 0.22)",
  accent: "#E87B66",
  accentPressed: "#F29A88",
  prominentAccent: "#9F422F",
  danger: "#FECACA",
  dangerOnSoft: "#FECACA",
};

/** Light palette alias for APIs that require a plain string outside a scheme hook. */
export const palette = lightPalette;

/** Plain string palette matching the active appearance scheme. */
export function paletteForScheme(scheme: ColorSchemeName): Palette {
  return scheme === "dark" ? darkPalette : lightPalette;
}

function adaptiveColor(name: ColorName): ColorValue {
  if (Platform.OS !== "ios") return lightPalette[name];
  return DynamicColorIOS({
    light: lightPalette[name],
    dark: darkPalette[name],
    highContrastLight: highContrastLight[name] ?? lightPalette[name],
    highContrastDark: highContrastDark[name] ?? darkPalette[name],
  });
}

/** Semantic adaptive colours. `placeholder` is for non-text only. */
export const colors = Object.fromEntries(
  (Object.keys(lightPalette) as ColorName[]).map((name) => [name, adaptiveColor(name)]),
) as Readonly<Record<ColorName, ColorValue>>;

/** Spacing scale in points. */
export const space = {
  xxs: 4,
  xs: 8,
  s: 12,
  m: 16,
  l: 20,
  xl: 24,
  xxl: 32,
  xxxl: 40,
} as const;

/** Layout metrics. */
export const metrics = {
  marginCompact: 16,
  marginRegular: 20,
  /** Above a section header. */
  sectionGap: 28,
  /** Header to container, and container to footer. */
  sectionInnerGap: 8,
  rowPaddingHorizontal: 16,
  rowMinHeight: 52,
  rowMinHeightSubtitle: 64,
  /** Leading column for symbols; avatars use their own size. */
  rowSymbolColumn: 32,
  rowAccessoryGap: 12,
  /** Detail screens on iPad. */
  readingWidth: 680,
  /** Longest text line in full-width lists on iPad. */
  measureWidth: 600,
  /** The Inbox's trailing column on iPad: two 120-pt answer buttons. */
  trailingColumnWidth: 248,
  hitTarget: 44,
  /** At or above this `fontScale`, rows stack their value under the label. */
  accessibilityFontScale: 1.6,
  /** xxxLarge and up: for layouts that must check whether text still fits. */
  largeFontScale: 1.35,
} as const;

/** Radii. Always pair with `borderCurve: "continuous"`. */
export const radius = {
  section: 26,
  /** Anything nested in a section with an inset: `section − inset`. */
  inner: (inset: number) => 26 - inset,
  thumb: 10,
  code: 12,
  icon: (size: number) => size * 0.225,
  /** Buttons, pills, badges. */
  capsule: (height: number) => height / 2,
} as const;

export type TypeRamp = Pick<
  TextStyle,
  "fontFamily" | "fontSize" | "lineHeight" | "fontWeight" | "letterSpacing"
> & {
  dynamicTypeRamp: NonNullable<TextProps["dynamicTypeRamp"]>;
  maxFontSizeMultiplier?: number;
};

/**
 * Type scale. System font inside the app; Inter only for the `brand*` variants
 * on Sign In and Set Up. Rendered through `Text` (`src/ui/text.tsx`), which
 * applies `dynamicTypeRamp` so text follows Apple's Dynamic Type curve.
 */
export const typography = {
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: "700", dynamicTypeRamp: "largeTitle" },
  title1: { fontSize: 28, lineHeight: 34, fontWeight: "700", dynamicTypeRamp: "title1" },
  title2: { fontSize: 22, lineHeight: 28, fontWeight: "700", dynamicTypeRamp: "title2" },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: "600", dynamicTypeRamp: "title3" },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600", dynamicTypeRamp: "headline" },
  body: { fontSize: 17, lineHeight: 22, fontWeight: "400", dynamicTypeRamp: "body" },
  callout: { fontSize: 16, lineHeight: 21, fontWeight: "400", dynamicTypeRamp: "callout" },
  subheadline: { fontSize: 15, lineHeight: 20, fontWeight: "400", dynamicTypeRamp: "subheadline" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400", dynamicTypeRamp: "footnote" },
  caption1: { fontSize: 12, lineHeight: 16, fontWeight: "400", dynamicTypeRamp: "caption1" },
  caption2: { fontSize: 11, lineHeight: 13, fontWeight: "400", dynamicTypeRamp: "caption2" },
  brandHero: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 40,
    lineHeight: 42,
    letterSpacing: -0.8,
    dynamicTypeRamp: "largeTitle",
    maxFontSizeMultiplier: 1.5,
  },
  brandDisplay: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 34,
    lineHeight: 38,
    letterSpacing: -0.68,
    dynamicTypeRamp: "largeTitle",
    maxFontSizeMultiplier: 1.6,
  },
  brandMark: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 18,
    lineHeight: 22,
    letterSpacing: -0.36,
    dynamicTypeRamp: "headline",
  },
} as const satisfies Record<string, TypeRamp>;

export type TextVariant = keyof typeof typography;

/**
 * React Navigation theme matching light or dark appearance so native tabs and
 * transitions never flash the wrong canvas colour.
 */
export function navigationThemeForScheme(scheme: ColorSchemeName): Theme {
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;
  const active = paletteForScheme(scheme);
  return {
    ...base,
    colors: {
      ...base.colors,
      primary: active.accent,
      background: active.background,
      card: active.cell,
      text: active.label,
      border: active.separator,
      notification: active.danger,
    },
  };
}

export const navigationTheme: Theme = navigationThemeForScheme("light");

/**
 * Navigation titles in UIKit's own title fonts, which follow Dynamic Type.
 * No colour or family and an empty weight reach native as nil and leave the
 * bar's default fonts in place.
 */
const systemTitleStyle: { color?: ColorValue; fontFamily?: string; fontWeight?: "normal" } = {
  color: undefined,
  fontFamily: undefined,
  // Typed as a weight; native reads "" as no weight at all.
  fontWeight: "" as unknown as "normal",
};

/**
 * Native-stack options for the active colour scheme: transparent header so
 * content scrolls under the glass bar with the system's soft scroll-edge
 * effect, minimal back button, adaptive label tint.
 */
export function stackScreenOptionsForScheme(scheme: ColorSchemeName) {
  const active = paletteForScheme(scheme);
  return {
    headerTransparent: true,
    headerBackButtonDisplayMode: "minimal",
    headerTintColor: active.label,
    headerTitleStyle: systemTitleStyle,
    headerLargeTitleStyle: systemTitleStyle,
    scrollEdgeEffects: { top: "soft", bottom: "soft", left: "automatic", right: "automatic" },
    contentStyle: { backgroundColor: colors.background },
  } satisfies NativeStackNavigationOptions;
}

export const stackScreenOptions = stackScreenOptionsForScheme("light");

/**
 * Root-level form sheets for the active colour scheme. Header visibility is
 * fixed here; never toggle it from a screen. Never set `sheetCornerRadius`.
 */
export function sheetOptionsForScheme(scheme: ColorSchemeName) {
  const active = paletteForScheme(scheme);
  return {
    presentation: "formSheet",
    headerShown: true,
    title: "",
    headerTransparent: true,
    headerBackButtonDisplayMode: "minimal",
    headerTintColor: active.label,
    headerTitleStyle: systemTitleStyle,
    scrollEdgeEffects: { top: "soft", bottom: "soft", left: "automatic", right: "automatic" },
    sheetAllowedDetents: [1],
    contentStyle: { backgroundColor: colors.groupedBackground },
  } satisfies NativeStackNavigationOptions;
}

export const sheetOptions = sheetOptionsForScheme("light");
