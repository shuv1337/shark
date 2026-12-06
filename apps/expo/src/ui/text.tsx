import { useSyncExternalStore } from "react";
import {
  AccessibilityInfo,
  Dimensions,
  Text as NativeText,
  type TextProps as NativeTextProps,
  StyleSheet,
  type TextStyle,
} from "react-native";
import { type ColorName, colors, type TextVariant, type TypeRamp, typography } from "./tokens";

/**
 * The text component for Liquid Glass screens. Each variant sets size, line
 * height, weight and the matching Dynamic Type ramp, so text scales on Apple's
 * curve.
 */
export interface TextProps extends NativeTextProps {
  variant?: TextVariant;
  color?: ColorName;
  weight?: "400" | "500" | "600" | "700";
  tabular?: boolean;
  align?: "left" | "center" | "right";
}

let fontScale = Dimensions.get("window").fontScale;
const fontScaleListeners = new Set<() => void>();
Dimensions.addEventListener("change", ({ window }) => {
  if (window.fontScale === fontScale) return;
  fontScale = window.fontScale;
  for (const listener of fontScaleListeners) listener();
});

/**
 * The current text size as a multiplier (1 at the default size). Inline
 * symbols next to text scale by it, like SF Symbols in UIKit text.
 */
export function useFontScale(): number {
  return useSyncExternalStore(
    (listener) => {
      fontScaleListeners.add(listener);
      return () => {
        fontScaleListeners.delete(listener);
      };
    },
    () => fontScale,
  );
}

let boldText = false;
const boldTextListeners = new Set<() => void>();
function setBoldText(enabled: boolean) {
  if (enabled === boldText) return;
  boldText = enabled;
  for (const listener of boldTextListeners) listener();
}
void AccessibilityInfo.isBoldTextEnabled().then(setBoldText);
AccessibilityInfo.addEventListener("boldTextChanged", setBoldText);

function useBoldText(): boolean {
  return useSyncExternalStore(
    (listener) => {
      boldTextListeners.add(listener);
      return () => {
        boldTextListeners.delete(listener);
      };
    },
    () => boldText,
  );
}

function sizeKeyedSpacing(variant: TextVariant, scale: number): TextStyle | null {
  if (scale === 1) return null;
  const ramp: TypeRamp = typography[variant];
  return { letterSpacing: (ramp.letterSpacing ?? 0) + (scale - 1) * 0.1 };
}

function boldKeyedSize(variant: TextVariant, bold: boolean): TextStyle | null {
  return bold ? { fontSize: typography[variant].fontSize + 0.1 } : null;
}

const HYPHEN_START = 3;
const HYPHEN_END = 4;
const SOFT_HYPHEN = "\u00AD";
const ZERO_WIDTH_SPACE = "\u200B";
const WORD = /[A-Za-zÀ-ÖØ-öø-ÿ]+/g;
const VOWEL = /[aeiouyàáâãäåæèéêëìíîïòóôõöøùúûüý]/i;
const DIGRAPHS = new Set(["ch", "ck", "gh", "ph", "qu", "sh", "th", "wh"]);

function isVowel(word: string, index: number): boolean {
  const letter = word[index];
  if (letter === undefined) return false;
  return VOWEL.test(letter) && !(index === 0 && letter.toLowerCase() === "y");
}

function hyphenateWord(word: string): string {
  const breaks: number[] = [];
  let index = 1;
  while (index < word.length) {
    if (isVowel(word, index) || !isVowel(word, index - 1)) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < word.length && !isVowel(word, end)) end += 1;
    if (end < word.length) {
      const run = end - index;
      const pair = word.slice(index, index + 2).toLowerCase();
      const at =
        run === 1
          ? index
          : run === 2
            ? DIGRAPHS.has(pair)
              ? index
              : index + 1
            : index + (DIGRAPHS.has(pair) ? 2 : 1);
      if (at >= HYPHEN_START && at <= word.length - HYPHEN_END) breaks.push(at);
    }
    index = end;
  }
  let result = "";
  let last = 0;
  for (const at of breaks) {
    result += word.slice(last, at) + SOFT_HYPHEN;
    last = at;
  }
  return result + word.slice(last);
}

/**
 * Inserts soft hyphens or zero-width break points into long words and
 * addresses so accessibility sizes wrap cleanly on narrow screens.
 */
export function breakableText(text: string, maxLetters: number): string {
  return text.replace(/\S+/g, (token) => {
    const address = /[@/]|\.(?=\S)/.test(token);
    if (token.length <= (address ? maxLetters / 2 : maxLetters)) return token;
    if (address) {
      let result = "";
      for (let index = 0; index < token.length; index += 1) {
        const character = token[index];
        if (character === "." && index > 0 && index < token.length - 1) result += ZERO_WIDTH_SPACE;
        result += character;
        if ((character === "@" || character === "/") && index < token.length - 1) {
          result += ZERO_WIDTH_SPACE;
        }
      }
      return result;
    }
    return token.replace(WORD, (word) => (word.length > maxLetters ? hyphenateWord(word) : word));
  });
}

export function Text({
  variant = "body",
  color = "label",
  weight,
  tabular,
  align,
  style,
  maxFontSizeMultiplier,
  ...props
}: TextProps) {
  const ramp: TypeRamp = typography[variant];
  const scale = useFontScale();
  const bold = useBoldText();
  return (
    <NativeText
      dynamicTypeRamp={ramp.dynamicTypeRamp}
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? ramp.maxFontSizeMultiplier}
      style={[
        variantStyles[variant],
        colorStyles[color],
        weight ? weightStyles[weight] : null,
        tabular ? styles.tabular : null,
        align ? alignStyles[align] : null,
        sizeKeyedSpacing(variant, scale),
        boldKeyedSize(variant, bold),
        style,
      ]}
      {...props}
    />
  );
}

function variantStyle({ dynamicTypeRamp: _ramp, maxFontSizeMultiplier: _max, ...style }: TypeRamp) {
  return style;
}

const variantStyles = StyleSheet.create(
  Object.fromEntries(
    (Object.keys(typography) as TextVariant[]).map((name) => [
      name,
      variantStyle(typography[name]),
    ]),
  ) as Record<TextVariant, TextStyle>,
);

const colorStyles = StyleSheet.create(
  Object.fromEntries(
    (Object.keys(colors) as ColorName[]).map((name) => [name, { color: colors[name] }]),
  ) as Record<ColorName, TextStyle>,
);

const weightStyles = StyleSheet.create({
  "400": { fontWeight: "400" },
  "500": { fontWeight: "500" },
  "600": { fontWeight: "600" },
  "700": { fontWeight: "700" },
});

const alignStyles = StyleSheet.create({
  left: { textAlign: "left" },
  center: { textAlign: "center" },
  right: { textAlign: "right" },
});

const styles = StyleSheet.create({
  tabular: { fontVariant: ["tabular-nums"] },
});
