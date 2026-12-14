// The desktop's end-to-end flows (docs/testing.md): the built app and the runner it starts, driven
// by Playwright's Electron support. `just e2e` builds the app and runs them.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.e2e.ts",
  // Each test has its own app, runner and folders, so they run side by side.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  // A failed test leaves its error context here.
  outputDir: "test-results",
});
