import { expect, test } from "vitest";
import { olderThanMinimum } from "./agent-methods.ts";

// A release raises the minimum app version after a security fix, so a wrong comparison either
// leaves vulnerable apps connected or locks current ones out.
test.each([
  { version: "2027.1.3", minimum: "2027.2.1", older: true },
  { version: "2027.9.1", minimum: "2027.10.1", older: true }, // by number, not by text
  { version: "2026.12.9", minimum: "2027.1.1", older: true },
  { version: "2027.2.1", minimum: "2027.2.1", older: false },
  { version: "2027.10.1", minimum: "2027.9.4", older: false },
  { version: "0.0.0", minimum: "2027.2.1", older: false }, // a checkout's app is no release
])(
  "app $version against minimum $minimum: older is $older",
  ({ version, minimum, older }) => {
    expect(olderThanMinimum(version, minimum)).toBe(older);
  },
);
