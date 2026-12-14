// The desktop's end-to-end flows (docs/testing.md): the built app and the runner it starts, driven
// by Playwright's Electron support. `just e2e` builds the app and runs them.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.e2e.ts",
  // Each test has its own app, runner and folders, so they run side by side.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // The limits per flow and for all flows (docs/testing.md, "Tiers and time limits").
  timeout: 20_000,
  globalTimeout: 240_000,
  expect: { timeout: 10_000 },
  // CI retries a failed flow once, only to tell flaky from broken; a flaky flow still fails the run.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: "list",
  // A failed test leaves its error context here.
  outputDir: "test-results",
});
