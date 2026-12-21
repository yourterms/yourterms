import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { type Notice, thirdPartyNotices } from "./third-party-notices.ts";

// The window loads only its own bundled files, images given as data, such as a connector's icon,
// which the host keeps so (packages/protocol, "MCP servers"), and, for images only, blob: URLs,
// which the file viewer makes from a file's bytes it has read (src/renderer/viewer/ImageView.tsx). The development server needs inline
// scripts and styles (React Refresh, Vite's style injection) and its HMR socket, so only
// `electron-forge start` gets those; a packaged build gets the strict policy.
const policy = {
  build: [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ],
  serve: [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws://localhost:*",
    "base-uri 'none'",
    "form-action 'none'",
  ],
};

// PDF.js's standard fonts and image decoders (src/renderer/viewer/pdf.ts), each a module holding
// the file in base64, loaded only when a PDF asks for it: Vite's `?inline` cannot load files under
// pnpm's symlinked store in this build.
const pdfjs = path.dirname(
  createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
);

// The notices `thirdPartyNotices` cannot find from the files in the output, shipped after the
// packages it finds (README: Third-party licences): Tailwind, whose generated CSS (its preflight)
// the style sheet holds, and the third-party code and data PDF.js bundles beyond its own licence,
// through the `pdfjs-data` modules below. PDF.js's Liberation fonts (GPL with a font exception)
// are not bundled at all (src/renderer/viewer/pdf.ts). Squirrel.Windows, whose Update.exe and
// launcher the Windows install carries, comes from Forge's Squirrel maker after this build, and
// electron-winstaller ships none of its licences, so the repository keeps them (notices/).
// Squirrel.Windows 2.0.1's programs, as electron-winstaller vendors them: its launcher (with the
// semver library) and Update.exe, into which its build merges the libraries below (Update.csproj's
// ILRepack step and Squirrel.csproj's packages at 2.0.1, and the code they carry, such as Bouncy
// Castle's cipher in SharpCompress). Each licence is its project's at that version, except
// DeltaCompressionDotNet's, which 1.1.0 does not carry: its project's own, MS-PL.
const squirrel: [string, ...string[]][] = [
  ["Squirrel.Windows 2.0.1", "Squirrel.Windows-COPYING"],
  [
    "semver (in Squirrel.Windows' launcher)",
    "Squirrel.Windows-semver-LICENSE.md",
  ],
  ["Mono.Cecil 0.11.2 (in Update.exe)", "Mono.Cecil-0.11.2-LICENSE.txt"],
  ["SharpCompress 0.17.1 (in Update.exe)", "SharpCompress-0.17.1-LICENSE.txt"],
  ["Bouncy Castle (in SharpCompress)", "BouncyCastle-License.txt"],
  [
    "NuGet, Squirrel's fork (in Update.exe)",
    "NuGet.Squirrel-LICENSE.txt",
    "NuGet.Squirrel-COPYRIGHT.txt",
  ],
  [
    "Microsoft.Web.Xdt 2.1.1 (in Update.exe)",
    "Microsoft.Web.Xdt-2.1.1-EULA.txt",
  ],
  [
    "DeltaCompressionDotNet 1.1.0 (in Update.exe)",
    "DeltaCompressionDotNet-LICENSE",
  ],
  ["WpfAnimatedGif 1.4.15 (in Update.exe)", "WpfAnimatedGif-LICENSE.txt"],
  ["Mono.Options (in Update.exe)", "Mono.Options-LICENSE"],
  ["SimpleJson (in Update.exe)", "SimpleJson-LICENSE"],
  ["Splat (in Update.exe)", "Splat-COPYING"],
];

const notices: Notice[] = [
  [
    "tailwindcss",
    [
      path.join(
        path.dirname(
          createRequire(import.meta.url).resolve("tailwindcss/package.json"),
        ),
        "LICENSE",
      ),
    ],
  ],
  [
    "PDF.js standard fonts (Foxit)",
    [path.join(pdfjs, "standard_fonts/LICENSE_FOXIT")],
  ],
  [
    "JBIG2 and CCITT fax decoder (PDFium, built by PDF.js)",
    [
      path.join(pdfjs, "wasm/LICENSE_JBIG2"),
      path.join(pdfjs, "wasm/LICENSE_PDFJS_JBIG2"),
    ],
  ],
  [
    "OpenJPEG decoder (built by PDF.js)",
    [
      path.join(pdfjs, "wasm/LICENSE_OPENJPEG"),
      path.join(pdfjs, "wasm/LICENSE_PDFJS_OPENJPEG"),
    ],
  ],
  [
    "qcms colour management (built by PDF.js)",
    [
      path.join(pdfjs, "wasm/LICENSE_QCMS"),
      path.join(pdfjs, "wasm/LICENSE_PDFJS_QCMS"),
    ],
  ],
  ...squirrel.map(
    ([name, ...files]): Notice => [
      name,
      files.map((file) => path.join(import.meta.dirname, "notices", file)),
    ],
  ),
];

const pdfjsData = {
  name: "pdfjs-data",
  enforce: "pre" as const,
  // The module's ID ends in .js, so no other plugin takes it for a font or a WebAssembly file.
  resolveId: (id: string) =>
    /^pdfjs-data:(standard_fonts\/Foxit|wasm\/)[\w.-]+$/.test(id)
      ? `\0${id}.js`
      : null,
  load(id: string) {
    if (!id.startsWith("\0pdfjs-data:")) return null;
    const data = readFileSync(path.join(pdfjs, id.slice(12, -3)));
    return `export default ${JSON.stringify(data.toString("base64"))};`;
  },
};

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    pdfjsData,
    thirdPartyNotices("third-party-notices.txt", notices),
    {
      name: "content-security-policy",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: policy[command].join("; "),
          },
          injectTo: "head-prepend",
        },
      ],
    },
  ],
  // `just desktop-debug` sets YOURTERMS_DEBUG_BUILD to `<branch> @ <commit>` (forge.config.ts),
  // which the top bar's debug label names (TopBar.tsx).
  define: {
    YOURTERMS_DEBUG_BUILD: JSON.stringify(
      process.env.YOURTERMS_DEBUG_BUILD || null,
    ),
  },
  // Forge turns this on, but under pnpm's symlinked node_modules it hides each package's own
  // dependencies (react-dom cannot find scheduler).
  resolve: { preserveSymlinks: false },
  build: {
    // Bundled fonts and images stay files, never data: URLs; the policy's data: is for connector icons.
    assetsInlineLimit: 0,
  },
}));
