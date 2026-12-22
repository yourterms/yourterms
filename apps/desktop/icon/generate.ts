// Draws the app icon's files from its drawings, with Electron's own Chromium, so it needs no other
// tool: `pnpm --filter @yourterms/desktop run icons` (on Linux, with a display). The drawings are
// ground.svg, icon.icon/Assets/mark.svg and mark-small.svg; this script gives them each system's
// shape and sizes. Its outputs are committed, so a build needs neither this script nor a display.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { app, BrowserWindow } from "electron";

/** A hidden window whose canvas draws the icon. */
let page: BrowserWindow;

/** A drawing beside this script, as an address an image takes. */
async function drawing(name: string): Promise<string> {
  const source = await readFile(new URL(name, import.meta.url));
  return `data:image/svg+xml;base64,${source.toString("base64")}`;
}

/**
 * The icon as PNG, `size` px square: the ground with corners of `radius`, `inset` from the edges,
 * and the mark on it. In a slot of 40 px or less, before the screen's scale, it is the small mark,
 * three quarters of the tile wide, and wider up to 20 px so it stays legible, with whole pixels
 * around it.
 */
async function render(
  size: number,
  slot: number,
  { inset, radius, shadow }: { inset: number; radius: number; shadow: boolean },
): Promise<Buffer> {
  const small = slot <= 40;
  const tile = size - 2 * inset;
  const width = 2 * Math.round((tile * (slot <= 20 ? 0.84 : 0.75)) / 2);
  const png: string = await page.webContents.executeJavaScript(`(async () => {
    const load = async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return image;
    };
    const canvas = () => {
      const element = document.createElement("canvas");
      element.width = element.height = ${size};
      return element.getContext("2d");
    };
    const ground = await load("${await drawing("ground.svg")}");
    const mark = await load("${await drawing(small ? "mark-small.svg" : "icon.icon/Assets/mark.svg")}");
    const tile = canvas();
    tile.drawImage(ground, ${inset}, ${inset}, ${tile}, ${tile});
    if (${small}) {
      const height = ${width} * mark.height / mark.width;
      tile.drawImage(mark, ${(size - width) / 2}, Math.round((${size} - height) / 2), ${width}, height);
    } else {
      tile.drawImage(mark, ${inset}, ${inset}, ${tile}, ${tile});
    }
    tile.globalCompositeOperation = "destination-in";
    tile.roundRect(${inset}, ${inset}, ${tile}, ${tile}, ${radius});
    tile.fill();
    const icon = canvas();
    if (${shadow}) {
      icon.shadowColor = "rgb(0 0 0 / 0.3)";
      icon.shadowOffsetY = icon.shadowBlur = ${size / 102.4};
    }
    icon.drawImage(tile.canvas, 0, 0);
    return icon.canvas.toDataURL("image/png");
  })()`);
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/**
 * The Windows and Linux icon: the tile fills the square, as neither system gives an icon a margin,
 * with corners a fifth of its side, as Claude's on Windows.
 */
function tile(size: number): Promise<Buffer> {
  return render(size, size, { inset: 0, radius: size / 5, shadow: false });
}

/**
 * The macOS icon on Apple's grid: an 824 px tile in the 1024 px square, with the template's corners
 * and shadow; at 16 and 32 pt, where that falls between pixels, a slightly larger one without a
 * shadow.
 */
function macTile(points: number, scale: 1 | 2): Promise<Buffer> {
  const size = points * scale;
  if (points <= 32) {
    const inset = size / 16;
    return render(size, points, { inset, radius: 3 * inset, shadow: false });
  }
  const unit = size / 1024;
  return render(size, points, {
    inset: 100 * unit,
    radius: 185.4 * unit,
    shadow: true,
  });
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

/**
 * An .icns of PNG images: 16, 32, 128, 256 and 512 pt at 1x and 2x, without 16 and 32 pt at 1x,
 * whose entries macOS shows as noise when they hold a PNG; it shrinks the 2x ones for them, as it
 * does for ChatGPT's.
 */
async function icns(): Promise<Buffer> {
  const types: [string, number, 1 | 2][] = [
    ["ic11", 16, 2],
    ["ic12", 32, 2],
    ["ic07", 128, 1],
    ["ic13", 128, 2],
    ["ic08", 256, 1],
    ["ic14", 256, 2],
    ["ic09", 512, 1],
    ["ic10", 512, 2],
  ];
  const parts: Buffer[] = [Buffer.alloc(8)];
  for (const [type, points, scale] of types) {
    const png = await macTile(points, scale);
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
  // Windows: every size the shell asks for at 100 to 400 % scaling, because it shrinks a larger one
  // for a size that is missing
  // (https://learn.microsoft.com/windows/apps/design/iconography/app-icon-construction#icon-scaling).
  await writeFile(
    out("icon.ico"),
    await ico([16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256]),
  );
  await writeFile(out("icon.icns"), await icns());
  // The macOS dock in the workspace build, which runs Electron's own app bundle (main.ts).
  await writeFile(out("png/mac-512.png"), await macTile(256, 2));
  app.quit();
});
