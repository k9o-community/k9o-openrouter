/**
 * Test preload: the SDK refuses to build an extension client without the environment the K9O
 * runtime injects (the registry-only boot client in src/background.ts). These are inert local test values
 * (no real host, no credential); the tests never reach a network.
 */
const defaults: Record<string, string> = {
  K9O_PLUGIN_TOKEN: "local-test-plugin-token",
  K9O_BASE_URL: "https://example.test",
  K9O_PROJECT_ID: "proj_local_test",
  K9O_PROJECT_SLUG: "local-test",
  K9O_EXTENSION_SLUG: "openrouter",
  K9O_DEV_MODE: "true",
  K9O_DEV_MODE_KEY_FINGERPRINT: "local-test-fingerprint",
};

for (const [key, value] of Object.entries(defaults)) {
  if (process.env[key] === undefined) process.env[key] = value;
}
