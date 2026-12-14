// The unit and integration tests' limit per test (docs/testing.md, "Tiers and time limits"); the
// container tests' limit is set where `just test-containers` runs them.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 5_000,
  },
});
