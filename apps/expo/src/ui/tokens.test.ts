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

function parseColor(color: string): [number, number, number, number] {
  if (/^#[\da-f]{6}$/i.test(color)) {
    return [
      Number.parseInt(color.slice(1, 3), 16),
      Number.parseInt(color.slice(3, 5), 16),
      Number.parseInt(color.slice(5, 7), 16),
      1,
    ];
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(color);
  if (!rgba) throw new Error(`Unsupported color format: ${color}`);
  return [
    Number.parseInt(rgba[1] ?? "0", 10),
    Number.parseInt(rgba[2] ?? "0", 10),
    Number.parseInt(rgba[3] ?? "0", 10),
    rgba[4] === undefined ? 1 : Number.parseFloat(rgba[4]),
  ];
}

/** Alpha-composites `foreground` over an opaque `background` hex color. */
function compositeOver(foreground: string, background: string): string {
  const [fr, fg, fb, alpha] = parseColor(foreground);
  const [br, bg, bb] = parseColor(background);
  const channels = [
    Math.round(fr * alpha + br * (1 - alpha)),
    Math.round(fg * alpha + bg * (1 - alpha)),
    Math.round(fb * alpha + bb * (1 - alpha)),
  ];
  return `#${channels.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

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

  it("keeps soft-fill pills/capsules and prominent toolbar white labels at >= 4.5:1 across all appearances (items 9 & 10)", () => {
    const dynamic = colors as unknown as Record<
      keyof typeof lightPalette,
      { light: string; dark: string; highContrastLight: string; highContrastDark: string }
    >;

    for (const variant of ["light", "dark", "highContrastLight", "highContrastDark"] as const) {
      for (const surface of ["cell", "background", "groupedBackground"] as const) {
        const surfaceHex = dynamic[surface][variant];
        expect(
          contrastRatio(
            dynamic.accentPressed[variant],
            compositeOver(dynamic.accentSoft[variant], surfaceHex),
          ),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(
            dynamic.dangerOnSoft[variant],
            compositeOver(dynamic.dangerSoft[variant], surfaceHex),
          ),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(
            dynamic.secondaryLabel[variant],
            compositeOver(dynamic.fill[variant], surfaceHex),
          ),
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Prominent native toolbar buttons render white labels in both light and dark modes.
      expect(contrastRatio("#FFFFFF", dynamic.prominentAccent[variant])).toBeGreaterThanOrEqual(
        4.5,
      );
    }

    // Prominent toolbar tint is a DynamicColorIOS honoring Increase Contrast.
    expect(dynamic.prominentAccent.highContrastLight).not.toBe(dynamic.prominentAccent.light);
    expect(dynamic.prominentAccent.highContrastDark).not.toBe(dynamic.prominentAccent.dark);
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
