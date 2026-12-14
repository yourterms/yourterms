// PDF.js for the viewer, under the window's Content Security Policy: its worker is one of the app's
// own files, and the data it may need (the standard fonts a PDF names without embedding, and the
// decoders scanned pages use: JBIG2 and CCITT fax, JPEG 2000) comes from the app's
// bundle through `BinaryDataFactory`, never from the network. A PDF's own JavaScript never runs:
// the display layer used here has no scripting, and forms (XFA) stay off.
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

import { MAX_PIXELS } from "../chat/thumbnails.ts";

GlobalWorkerOptions.workerSrc = workerUrl;

// Each file a chunk of its own, loaded only when a PDF asks for it, in base64 (the `pdfjs-data`
// plugin in vite.renderer.config.ts). Left out: character maps for Chinese, Japanese and Korean
// fonts a PDF does not embed, and PDF.js's Liberation fonts, whose GPL licence (with a font
// exception) the app does not take on; a PDF that names Helvetica or Arial without embedding it
// falls back to the system's sans-serif font, as PDF.js does with `useSystemFonts`.
const data: Record<string, () => Promise<{ default: string }>> = {
  "FoxitDingbats.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitDingbats.pfb"),
  "FoxitFixed.pfb": () => import("pdfjs-data:standard_fonts/FoxitFixed.pfb"),
  "FoxitFixedBold.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitFixedBold.pfb"),
  "FoxitFixedBoldItalic.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitFixedBoldItalic.pfb"),
  "FoxitFixedItalic.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitFixedItalic.pfb"),
  "FoxitSerif.pfb": () => import("pdfjs-data:standard_fonts/FoxitSerif.pfb"),
  "FoxitSerifBold.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitSerifBold.pfb"),
  "FoxitSerifBoldItalic.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitSerifBoldItalic.pfb"),
  "FoxitSerifItalic.pfb": () =>
    import("pdfjs-data:standard_fonts/FoxitSerifItalic.pfb"),
  "FoxitSymbol.pfb": () => import("pdfjs-data:standard_fonts/FoxitSymbol.pfb"),
  "jbig2.wasm": () => import("pdfjs-data:wasm/jbig2.wasm"),
  "openjpeg.wasm": () => import("pdfjs-data:wasm/openjpeg.wasm"),
  "qcms_bg.wasm": () => import("pdfjs-data:wasm/qcms_bg.wasm"),
};

class BundledData {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const load = data[filename];
    if (!load) throw new Error(`No bundled PDF data named ${filename}`);
    const base64 = (await load()).default;
    return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  }
}

/** Why a PDF cannot be shown. */
export type PdfProblem = "password" | "invalid";

/**
 * Opens the PDF in `bytes`, which stay the caller's: PDF.js takes a copy to its worker.
 */
export async function openPdf(
  bytes: Uint8Array,
): Promise<PDFDocumentProxy | PdfProblem> {
  const task = getDocument({
    data: bytes.slice(),
    BinaryDataFactory: BundledData,
    useWorkerFetch: false,
    // Set so PDF.js asks for the data; `BundledData` reads only the names after them.
    standardFontDataUrl: "bundled/",
    wasmUrl: "bundled/",
    enableXfa: false,
    // An embedded image larger than an image file may be is not decoded.
    maxImageSize: MAX_PIXELS,
  });
  try {
    return await task.promise;
  } catch (error) {
    return (error as Error).name === "PasswordException"
      ? "password"
      : "invalid";
  }
}
