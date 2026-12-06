import { router, Stack } from "expo-router";
import type { ReactNode } from "react";

/**
 * The trailing toolbar of every tab root: optional extra items first, then the
 * glass Account button that opens the Settings sheet.
 */
export function TabRootToolbar({ children }: { children?: ReactNode }) {
  return (
    <Stack.Toolbar placement="right">
      {children}
      <Stack.Toolbar.Button
        accessibilityLabel="Account"
        icon="person.crop.circle"
        onPress={() => router.push("/settings")}
        separateBackground
      />
    </Stack.Toolbar>
  );
}
