import { describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({
  DefaultTheme: {
    dark: false,
    colors: {
      primary: "#007AFF",
      background: "#F2F2F2",
      card: "#FFFFFF",
      text: "#1C1C1E",
      border: "#D8D8D8",
      notification: "#FF3B30",
    },
    fonts: {},
  },
  DarkTheme: {
    dark: true,
    colors: {
      primary: "#0A84FF",
      background: "#010101",
      card: "#121212",
      text: "#E5E5E7",
      border: "#272729",
      notification: "#FF453A",
    },
    fonts: {},
  },
}));

vi.mock("react-native", () => ({
  DynamicColorIOS: (value: unknown) => value,
  Platform: { OS: "ios" },
}));

import {
  colors,
  darkPalette,
  lightPalette,
  navigationThemeForScheme,
  paletteForScheme,
  sheetOptionsForScheme,
  stackScreenOptionsForScheme,
  typography,
} from "./tokens";

function contrastRatio(first: string, second: string): number {
  const luminance = (hex: string) => {
    if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error(`Expected six-digit hex: ${hex}`);
    const channels = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map(
      (channel) => Number.parseInt(channel, 16) / 255,
    ) as [number, number, number];
    const [red, green, blue] = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    ) as [number, number, number];
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
  };
  const brighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (brighter + 0.05) / (darker + 0.05);
}

describe("Liquid Glass design tokens", () => {
  it("keeps exact light, dark, and adaptive color key parity", () => {
    const lightKeys = Object.keys(lightPalette).sort();
    const darkKeys = Object.keys(darkPalette).sort();
    const colorKeys = Object.keys(colors).sort();

    expect(darkKeys).toEqual(lightKeys);
    expect(colorKeys).toEqual(lightKeys);
  });

  it("uses SHark navy and warm red adaptive DynamicColorIOS colors", () => {
    expect(lightPalette.background).toBe("#FAFAF9");
    expect(lightPalette.accent).toBe("#B64E36");
    expect(darkPalette.background).toBe("#0C1119");
    expect(darkPalette.accent).toBe("#DE6B56");
    expect(darkPalette.onAccent).toBe("#0C1119");

    expect(colors.background).toEqual({
      light: lightPalette.background,
      dark: darkPalette.background,
      highContrastLight: lightPalette.background,
      highContrastDark: darkPalette.background,
    });
    expect(colors.accent).toMatchObject({
      light: lightPalette.accent,
      dark: darkPalette.accent,
    });
  });

  it("keeps primary labels, footnote timestamps, and accent text at >= 4.5:1 contrast in light, dark, and Increase Contrast", () => {
    for (const active of [lightPalette, darkPalette]) {
      expect(contrastRatio(active.label, active.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.secondaryLabel, active.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.tertiaryLabel, active.cell)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.tertiaryLabel, active.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.accent, active.cell)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.accent, active.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.danger, active.cell)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.danger, active.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(active.onAccent, active.accent)).toBeGreaterThanOrEqual(4.5);
    }

    const dynamic = colors as unknown as Record<
      keyof typeof lightPalette,
      { highContrastLight: string; highContrastDark: string }
    >;
    for (const variant of ["highContrastLight", "highContrastDark"] as const) {
      expect(
        contrastRatio(dynamic.label[variant], dynamic.background[variant]),
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastRatio(dynamic.secondaryLabel[variant], dynamic.background[variant]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(dynamic.tertiaryLabel[variant], dynamic.cell[variant]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dynamic.accent[variant], dynamic.cell[variant])).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrastRatio(dynamic.danger[variant], dynamic.cell[variant])).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(dynamic.onAccent[variant], dynamic.accent[variant]),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("uses system font inside the app and Inter for brand variants", () => {
    expect("fontFamily" in typography.body).toBe(false);
    expect("fontFamily" in typography.largeTitle).toBe(false);
    expect("fontFamily" in typography.headline).toBe(false);
    expect(typography.brandHero.fontFamily).toBe("Inter_600SemiBold");
    expect(typography.brandDisplay.fontFamily).toBe("Inter_600SemiBold");
    expect(typography.brandMark.fontFamily).toBe("Inter_600SemiBold");
  });

  it("adapts React Navigation themes and stack/sheet options to light and dark", () => {
    const lightNav = navigationThemeForScheme("light");
    const darkNav = navigationThemeForScheme("dark");
    expect(lightNav.dark).toBe(false);
    expect(lightNav.colors.primary).toBe(paletteForScheme("light").accent);
    expect(lightNav.colors.background).toBe(paletteForScheme("light").background);
    expect(darkNav.dark).toBe(true);
    expect(darkNav.colors.primary).toBe(paletteForScheme("dark").accent);
    expect(darkNav.colors.background).toBe(paletteForScheme("dark").background);

    expect(stackScreenOptionsForScheme("light").headerTintColor).toBe(lightPalette.label);
    expect(stackScreenOptionsForScheme("dark").headerTintColor).toBe(darkPalette.label);
    expect(sheetOptionsForScheme("light").headerTintColor).toBe(lightPalette.label);
    expect(sheetOptionsForScheme("dark").headerTintColor).toBe(darkPalette.label);
  });
});
