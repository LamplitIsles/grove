import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: [
    "message-outline.spec.ts",
    "cold-reading.spec.ts",
    "reading-transition.spec.ts",
    "bounded-native.spec.ts",
    "switch-history.spec.ts",
    "member-recovery.spec.ts",
  ],
  workers: 1,
  use: {
    ...(process.env.GROVE_TEST_CHROMIUM
      ? { launchOptions: { executablePath: process.env.GROVE_TEST_CHROMIUM } }
      : { channel: "chrome" }),
    baseURL: "http://127.0.0.1:14320",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: "..",
    command: "PREVIEW_ASSETS=dist bun tests/preview-serve.ts",
    url: "http://127.0.0.1:14320",
    reuseExistingServer: false,
  },
});
