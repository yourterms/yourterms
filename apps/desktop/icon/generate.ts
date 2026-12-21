// Draws the app icon's files from the SVGs beside this script, with Electron's own Chromium, so it
// needs no other tool: `pnpm --filter @yourterms/desktop run icons` (on Linux, with a display).
// Its outputs are committed, so a build needs neither this script nor a display.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { app, BrowserWindow } from "electron";

/** A hidden window whose canvas draws the SVGs. */
let page: BrowserWindow;

// The letters span more of a small tile so their serifs stay distinct.
const fittedWidths: Record<number, number> = {
  16: 13.45,
  24: 18,
  32: 24,
  48: 34,
};

/** Choose the drawing and its position for the logical slot, including at 2x on macOS. */
async function tile(
  size: number,
  platform: "linux" | "win" | "mac",
  scale = 1,
): Promise<Buffer> {
  const small = size <= 32;
  const svg = small ? "yt-small.svg" : "yt.svg";
  const source = await readFile(new URL(svg, import.meta.url));
  // Keep the Mac icon on the system grid. Small slots need the whole square for the serifs.
  const inset = platform === "mac" && !small ? size * (100 / 1024) : 0;
  const side = size - 2 * inset;
  const radius = side * { linux: 0.118, win: 2 / 48, mac: 0.225 }[platform];
  const width = fittedWidths[size] ?? side * (692 / 1024);
  const height = width * (small ? 854 / 1255 : 856 / 1200);
  // Align the small drawing to a whole pixel row. Centre the larger one by eye.
  const x = (size - width) / 2 + (small ? 0 : side * 0.005);
  const top = (size - height) / 2;
  const y = small ? Math.round(top) : top + side * 0.008;
  const png: string = await page.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = "data:image/svg+xml;base64,${source.toString("base64")}";
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ${size * scale};
    const context = canvas.getContext("2d");
    context.scale(${scale}, ${scale});
    context.fillStyle = "#1D1E1C";
    context.roundRect(${inset}, ${inset}, ${side}, ${side}, ${radius});
    context.fill();
    context.drawImage(image, ${x}, ${y}, ${width}, ${height});
    return canvas.toDataURL("image/png");
  })()`);
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/** An .ico of PNG images, which Windows reads since Vista. */
async function ico(sizes: number[]): Promise<Buffer> {
  const images = await Promise.all(
    sizes.map(async (size) => ({ size, png: await tile(size, "win") })),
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
  const types: [string, number, number][] = [
    ["icp4", 16, 1],
    ["ic11", 16, 2],
    ["icp5", 32, 1],
    ["ic12", 32, 2],
    ["ic07", 128, 1],
    ["ic13", 128, 2],
    ["ic08", 256, 1],
    ["ic14", 256, 2],
    ["ic09", 512, 1],
    ["ic10", 512, 2],
  ];
  const parts: Buffer[] = [Buffer.alloc(8)];
  for (const [type, size, scale] of types) {
    const png = await tile(size, "mac", scale);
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
    await writeFile(out(`png/${size}.png`), await tile(size, "linux"));
  }
  // Windows: the sizes the shell asks for, from the 16 px title bar to the 256 px tile.
  await writeFile(out("icon.ico"), await ico([16, 24, 32, 48, 64, 128, 256]));
  await writeFile(out("icon.icns"), await icns());
  // The macOS dock in the workspace build, which runs Electron's own app bundle (main.ts).
  await writeFile(out("png/mac-512.png"), await tile(512, "mac"));
  app.quit();
});
