/**
 * Stubbed web-app website data clearing. Native `WKWebsiteDataStore` clearing
 * (`hark-website-data`) is deferred to a later S2+ slice, so sign-out, account
 * deletion, and app revoke call these helpers as safe no-ops for now.
 */

/** Removes every web app's data; called on sign-out and account deletion. */
export async function clearAllWebsiteData(): Promise<void> {}

/** Removes the data stored for one web app's host; called on revoke. */
export async function clearWebsiteDataForOrigin(_origin: string): Promise<void> {}
