// PDF.js's data files as modules holding them in base64 (vite.renderer.config.ts, `pdfjs-data`).
declare module "pdfjs-data:*" {
  const base64: string;
  export default base64;
}
