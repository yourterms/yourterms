import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { MakerSquirrel } from "@electron-forge/maker-squirrel";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import VitePlugin from "@electron-forge/plugin-vite";
import electronChecksums from "electron/checksums.json" with { type: "json" };
import desktop from "./package.json" with { type: "json" };

// A debug build (`just desktop-debug`, which sets YOURTERMS_DEBUG_BUILD) is a release under
// another name, so it installs and keeps its user data beside one; the main process allows it
// DevTools and shows the host and the build in its title.
const debugBuild = Boolean(process.env.YOURTERMS_DEBUG_BUILD);

// The programs Squirrel packs with, gathered by preMake below.
const squirrelTools = path.join(import.meta.dirname, "out/squirrel-tools");

export default {
  packagerConfig: {
    asar: true,
    // The app icon (README.md#look-and-text): the packager takes icon.icon and icon.icns on
    // macOS and icon.ico on Windows; the window's own icon files go into the app's resources
    // (main.ts).
    icon: "icon/icon",
    extraResource: ["icon/png", "icon/icon.ico"],
    ...(debugBuild && { name: "YourTerms Debug" }),
    // macOS knows the app by its bundle ID, so it never changes, and a debug build has its own
    // (docs/releasing.md#the-macos-app).
    appBundleId: debugBuild
      ? "be.yourterms.desktop.debug"
      : "be.yourterms.desktop",
    appCategoryType: "public.app-category.productivity",
    // Windows shows the publisher from here, and Squirrel names the Start menu's folder after it,
    // which would otherwise be Electron's.
    win32metadata: { CompanyName: "YourTerms" },
    // Electron's download is checked against the checksums the lockfile-pinned `electron` package
    // ships, not against a list fetched from the same release as the download
    // (docs/releasing.md#the-supply-chain-rule).
    download: { checksums: electronChecksums },
  },
  // The Windows installer and update package (docs/releasing.md#the-windows-app), with the names
  // release.py gives them. `name` is Squirrel's package id: the install folder under %LOCALAPPDATA%,
  // the uninstall entry and the package's name, so it never changes. The manifest is our own
  // (squirrel.nuspec), which names no icon address and carries Chromium's licences.
  makers: [
    new MakerSquirrel({
      name: "YourTerms",
      exe: "YourTerms.exe",
      authors: "YourTerms",
      description: "YourTerms",
      setupExe: `YourTerms-Setup-${desktop.version}-x64.exe`,
      setupIcon: "icon/icon.ico",
      nuspecTemplate: path.join(import.meta.dirname, "squirrel.nuspec"),
      noMsi: true,
      noDelta: true,
      vendorDirectory: squirrelTools,
    }),
  ],
  hooks: {
    // The list of packages, Squirrel's RELEASES, goes out under a name with the version, as every
    // file of a release does (docs/releasing.md#the-signed-list); the app hands it back to Squirrel
    // under its own name (updates.ts).
    postMake: async (_config: unknown, results: { artifacts: string[] }[]) => {
      for (const result of results)
        result.artifacts = result.artifacts.map((artifact) => {
          if (path.basename(artifact) !== "RELEASES") return artifact;
          const named = path.join(
            path.dirname(artifact),
            `YourTerms-${desktop.version}-x64-RELEASES`,
          );
          renameSync(artifact, named);
          return named;
        });
      return results;
    },
    // Gathers the programs Squirrel packs with: our own Update.exe, under the name it packs it from
    // (docs/releasing.md#the-windows-app), and the others from electron-winstaller, its 7-Zip under
    // the name its install script would copy it to; that script stays blocked (pnpm-workspace.yaml).
    // electron-winstaller's own Update.exe never gets here, so without ours the build fails.
    preMake: async () => {
      const maker = fileURLToPath(
        import.meta.resolve("@electron-forge/maker-squirrel"),
      );
      const vendor = path.join(
        path.dirname(createRequire(maker).resolve("electron-winstaller")),
        "../vendor",
      );
      rmSync(squirrelTools, { recursive: true, force: true });
      mkdirSync(squirrelTools, { recursive: true });
      for (const [from, name] of [
        [path.join(import.meta.dirname, "squirrel/Update.exe"), "Squirrel.exe"],
        [path.join(vendor, "Setup.exe"), "Setup.exe"],
        [path.join(vendor, "StubExecutable.exe"), "StubExecutable.exe"],
        [path.join(vendor, "WriteZipToSetup.exe"), "WriteZipToSetup.exe"],
        [path.join(vendor, "nuget.exe"), "nuget.exe"],
        [path.join(vendor, "rcedit.exe"), "rcedit.exe"],
        [path.join(vendor, `7z-${process.arch}.exe`), "7z.exe"],
        [path.join(vendor, `7z-${process.arch}.dll`), "7z.dll"],
      ] as const)
        copyFileSync(from, path.join(squirrelTools, name));
    },
  },
  plugins: [
    new VitePlugin({
      build: [
        {
          entry: "src/main/main.ts",
          config: "vite.node.config.ts",
          target: "main",
        },
        {
          entry: "src/preload/preload.ts",
          config: "vite.node.config.ts",
          target: "preload",
        },
      ],
      renderer: [{ name: "main_window", config: "vite.renderer.config.ts" }],
      hotRestart: true,
    }),
    // Fuses are flipped in the packaged binary, so the shipped app cannot be run as plain
    // Node.js, cannot be steered by NODE_OPTIONS or --inspect, and loads only its own checked asar.
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
