import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { thirdPartyNotices } from "./third-party-notices.ts";

// The main process and preload builds: Forge's Vite plugin supplies their settings
// (CommonJS output in .vite/build, Electron and Node built-ins left external), and passes the
// build's own entry from forge.config.ts as `forgeConfigSelf`, which Vite's types do not know.
export default defineConfig((env) => {
  const { target } = (
    env as typeof env & { forgeConfigSelf: { target: string } }
  ).forgeConfigSelf;
  return {
    // `just desktop-debug` sets YOURTERMS_DEBUG_BUILD to `<branch> @ <commit>` (forge.config.ts).
    define: {
      YOURTERMS_DEBUG_BUILD: JSON.stringify(
        process.env.YOURTERMS_DEBUG_BUILD || null,
      ),
    },
    // The licences of the packages the build bundles (README: Third-party licences), named by its
    // target, because both builds write to the same folder.
    plugins: [
      buildStamp(),
      thirdPartyNotices(`third-party-notices-${target}.txt`),
    ],
    // Electron's fs without its asar support, which Forge does not leave external (main.ts).
    build: { rollupOptions: { external: ["node:original-fs"] } },
  };
});

/** The sources the main process and the preload are built from, tests aside. */
const sources = [
  "src/main/",
  "src/preload/",
  "../../packages/protocol/src/",
].map((folder) => fileURLToPath(new URL(folder, import.meta.url)));

/**
 * `virtual:build-stamp`, which the main process and the preload both import: a hash of their
 * sources, made again on every rebuild, as either one's sources change. A page loads the preload
 * from disk each time, and the main process only at its start, so a preload whose stamp is not the
 * main process's comes from another build (README: The build stamp).
 */
function buildStamp(): Plugin {
  const id = "\0build-stamp";
  return {
    name: "build-stamp",
    resolveId: (source) => (source === "virtual:build-stamp" ? id : null),
    load(loaded) {
      if (loaded !== id) return null;
      const hash = createHash("sha256");
      for (const folder of sources) {
        const files = readdirSync(folder, { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
          .sort();
        for (const file of files) {
          this.addWatchFile(path.join(folder, file));
          hash.update(file).update(readFileSync(path.join(folder, file)));
        }
      }
      return `export default ${JSON.stringify(hash.digest("hex").slice(0, 16))};`;
    },
  };
}
