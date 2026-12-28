---
description: "Adding, changing, deleting or auditing an eval, or a test in TypeScript, Rust or the repository scripts: read docs/testing.md first."
paths:
  - "apps/**"
  - "packages/**"
  - "scripts/**"
  - "tools/**"
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/tests/**"
  - "**/test_*.py"
---

# Tests

Read [docs/testing.md](../../docs/testing.md) before adding, changing, deleting or auditing a test or an eval, and when a change to code needs one; it decides which of the two it is, whether it belongs here, where it goes and how to write it, because agents otherwise write many slow tests that guard nothing.
