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
 * The icon as PNG, `size` px square: the ground, a fine line of light along its edge, brightest at
 * the top, and the mark, all cut to a tile `inset` from the edges with corners of `radius`.
 *
 * Up to a 36 px tile the mark is the small one, placed so the T's stem starts on a whole pixel and
 * is a whole or half number of pixels wide, and its top is on a whole pixel. Up to 64 px the mark
 * is a little larger than on its drawing.
 */
async function render(
  size: number,
  { inset, radius, shadow }: { inset: number; radius: number; shadow: boolean },
): Promise<Buffer> {
  const tile = size - 2 * inset;
  const small = tile <= 36;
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
    tile.translate(${inset}, ${inset});
    tile.drawImage(ground, 0, 0, ${tile}, ${tile});
    const outline = new Path2D();
    outline.roundRect(0, 0, ${tile}, ${tile}, ${radius});
    const light = tile.createLinearGradient(0, 0, 0, ${tile});
    light.addColorStop(0, "rgb(255 255 255 / 0.42)");
    light.addColorStop(0.3, "rgb(255 255 255 / 0.1)");
    light.addColorStop(1, "rgb(255 255 255 / 0.05)");
    tile.strokeStyle = light;
    tile.lineWidth = ${2 * Math.max(1, (tile * 7) / 1024)}; // the outer half is cut off below
    tile.stroke(outline);
    if (${small}) {
      // In mark-small.svg the T's stem starts at 834 and is 178 wide, and the T's top is at 141.
      const scale = ${Math.round(tile / 4) / 2} / 178;
      const left = Math.round((${tile} - mark.width * scale) / 2 + 834 * scale) - 834 * scale;
      const top = Math.round((${tile} - mark.height * scale) / 2 + 141 * scale) - 141 * scale;
      tile.drawImage(mark, left, top, mark.width * scale, mark.height * scale);
    } else {
      const side = ${tile <= 64 ? tile * 1.04 : tile};
      tile.drawImage(mark, (${tile} - side) / 2, (${tile} - side) / 2, side, side);
    }
    tile.globalCompositeOperation = "destination-in";
    tile.fill(outline);
    const icon = canvas();
    if (${shadow}) {
      icon.shadowColor = "rgb(0 0 0 / 0.3)";
      icon.shadowOffsetY = ${(size * 12) / 1024};
      icon.shadowBlur = ${(size * 24) / 1024};
    }
    icon.drawImage(tile.canvas, 0, 0);
    return icon.canvas.toDataURL("image/png");
  })()`);
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/** The Windows and Linux icon: the tile fills the square, as neither system gives it a margin. */
function tile(size: number): Promise<Buffer> {
  return render(size, { inset: 0, radius: size * 0.17, shadow: false });
}

/**
 * The macOS icon on Apple's grid: an 824 px tile in the 1024 px square, with a shadow; up to 32 px,
 * where that falls between pixels, a slightly larger one without a shadow.
 */
function macTile(size: number): Promise<Buffer> {
  if (size <= 32) {
    const inset = size / 16;
    return render(size, { inset, radius: 3 * inset, shadow: false });
  }
  const unit = size / 1024;
  return render(size, { inset: 100 * unit, radius: 185 * unit, shadow: true });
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
  const types: [string, number][] = [
    ["ic11", 32],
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
    const png = await macTile(size);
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
  await writeFile(out("png/mac-512.png"), await macTile(512));
  app.quit();
});
