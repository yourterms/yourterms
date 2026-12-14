// Draws the app icon's files from the SVGs beside this script, with Electron's own Chromium, so it
// needs no other tool: `pnpm --filter @yourterms/desktop run icons` (on Linux, with a display).
// Its outputs are committed, so a build needs neither this script nor a display.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { app, BrowserWindow } from "electron";

/** A hidden window whose canvas draws the SVGs. */
let page: BrowserWindow;

/** `svg`, a file beside this script, drawn at `size` × `size` px, as PNG. */
async function render(svg: string, size: number): Promise<Buffer> {
  const source = await readFile(new URL(svg, import.meta.url));
  const png: string = await page.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = "data:image/svg+xml;base64,${source.toString("base64")}";
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ${size};
    canvas.getContext("2d").drawImage(image, 0, 0, ${size}, ${size});
    return canvas.toDataURL("image/png");
  })()`);
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/** The Windows and Linux icon: a pixel-fitted drawing below 64 px, the master from there. */
function tile(size: number): Promise<Buffer> {
  if (size === 24) return render("icon-24.svg", size);
  return render(size < 64 ? "icon-small.svg" : "icon.svg", size);
}

/** An .ico of PNG images, which Windows reads since Vista. */
async function ico(sizes: number[]): Promise<Buffer> {
  const images = await Promise.all(
    sizes.map(async (size) => ({ size, png: await tile(size) })),
  );
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2); // an icon, not a cursor
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry); // width and height; 256 is written as 0
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4); // colour planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(({ png }) => png)]);
}

/** An .icns of PNG images: 16, 32, 128, 256 and 512 pt, each at 1x and 2x, as iconutil makes. */
async function icns(): Promise<Buffer> {
  const types: [string, number][] = [
    ["icp4", 16],
    ["ic11", 32],
    ["icp5", 32],
    ["ic12", 64],
    ["ic07", 128],
    ["ic13", 256],
    ["ic08", 256],
    ["ic14", 512],
    ["ic09", 512],
    ["ic10", 1024],
  ];
  const parts: Buffer[] = [Buffer.alloc(8)];
  for (const [type, size] of types) {
    const png = await render(
      size < 64 ? "icon-mac-small.svg" : "icon-mac.svg",
      size,
    );
    const head = Buffer.alloc(8);
    head.write(type, "ascii");
    head.writeUInt32BE(8 + png.length, 4);
    parts.push(head, png);
  }
  const file = Buffer.concat(parts);
  file.write("icns", "ascii");
  file.writeUInt32BE(file.length, 4);
  return file;
}

// Electron is ready only once this module has loaded, so the work waits for it without blocking.
void app.whenReady().then(async () => {
  page = new BrowserWindow({ show: false });
  await page.loadURL("about:blank");
  const out = (name: string) => new URL(name, import.meta.url);
  await mkdir(out("png"), { recursive: true });
  // Linux's set: 256 px is the window's (main.ts); the rest wait for an installer's desktop entry.
  for (const size of [16, 32, 48, 64, 128, 256, 512]) {
    await writeFile(out(`png/${size}.png`), await tile(size));
  }
  // Windows: the sizes the shell asks for, from the 16 px title bar to the 256 px tile.
  await writeFile(out("icon.ico"), await ico([16, 24, 32, 48, 64, 128, 256]));
  await writeFile(out("icon.icns"), await icns());
  // The macOS dock in the workspace build, which runs Electron's own app bundle (main.ts).
  await writeFile(out("png/mac-512.png"), await render("icon-mac.svg", 512));
  app.quit();
});
