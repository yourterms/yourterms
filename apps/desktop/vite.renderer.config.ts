import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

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

// The notices of the third-party code and data the viewer bundles beyond its npm licences' own
// packages, and of the fonts the window bundles (the SIL Open Font License asks for its
// notice with every copy), shipped as `third-party-notices.txt` beside the window's page. PDF.js's
// Liberation fonts (GPL with a font exception) are not bundled at all (src/renderer/viewer/pdf.ts).
const notices: [title: string, files: string[]][] = [
  [
    "Atkinson Hyperlegible Next",
    [
      createRequire(import.meta.url).resolve(
        "@fontsource/atkinson-hyperlegible-next/LICENSE",
      ),
    ],
  ],
  [
    "Atkinson Hyperlegible Mono",
    [
      createRequire(import.meta.url).resolve(
        "@fontsource/atkinson-hyperlegible-mono/LICENSE",
      ),
    ],
  ],
  [
    "Schibsted Grotesk",
    [
      createRequire(import.meta.url).resolve(
        "@fontsource/schibsted-grotesk/LICENSE",
      ),
    ],
  ],
  [
    "Noto Color Emoji",
    [
      createRequire(import.meta.url).resolve(
        "@fontsource/noto-color-emoji/LICENSE",
      ),
    ],
  ],
  ["PDF.js", [path.join(pdfjs, "LICENSE")]],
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
];

const pdfjsData = {
  name: "pdfjs-data",
  generateBundle(this: {
    emitFile: (file: {
      type: "asset";
      fileName: string;
      source: string;
    }) => void;
  }) {
    this.emitFile({
      type: "asset",
      fileName: "third-party-notices.txt",
      source: notices
        .map(
          ([title, files]) =>
            `${title}\n${"=".repeat(title.length)}\n\n${files.map((file) => readFileSync(file, "utf8")).join("\n\n")}`,
        )
        .join("\n\n\n"),
    });
  },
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
