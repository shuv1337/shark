import { StyleSheet } from "react-native";
import { linkifyBody, openBodyLink } from "../../lib/inbox-body";
import { Text } from "../../ui/text";
import { space } from "../../ui/tokens";

/**
 * Selectable plain-text body with safe URL linkification. No HTML, no
 * WebView, no remote previews; links are revalidated again on tap. Links are
 * underlined as well as tinted so they remain clear in every contrast mode.
 */
export function BodyText({ body }: { body: string }) {
  const segments = linkifyBody(body.trim());
  // Character offsets make stable keys even when segment text repeats.
  let offset = 0;
  const keyed = segments.map((segment) => {
    const key = `at-${offset}`;
    offset += segment.text.length;
    return { ...segment, key };
  });
  return (
    <Text selectable style={styles.body} variant="body">
      {keyed.map((segment) =>
        segment.url ? (
          <Text
            accessibilityRole="link"
            color="accent"
            key={segment.key}
            onPress={() => {
              if (segment.url) void openBodyLink(segment.url);
            }}
            style={styles.link}
            variant="body"
          >
            {segment.text}
          </Text>
        ) : (
          <Text key={segment.key} variant="body">
            {segment.text}
          </Text>
        ),
      )}
    </Text>
  );
}

const styles = StyleSheet.create({
  body: {
    marginTop: space.s,
  },
  link: {
    textDecorationLine: "underline",
  },
});
