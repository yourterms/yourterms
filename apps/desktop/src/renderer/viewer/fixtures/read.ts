// The unit tests' sample files, read from disk through Node.js. The window's tsconfig has no Node.js
// types, so its code cannot reach Node by mistake; the tests name the module at run time instead.
const fs: { readFileSync(path: URL): Uint8Array } = await import(
  `node:${"fs"}`
);

export function fixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(new URL(name, import.meta.url)));
}
