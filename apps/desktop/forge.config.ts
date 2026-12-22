import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import VitePlugin from "@electron-forge/plugin-vite";
import electronChecksums from "electron/checksums.json" with { type: "json" };

// A debug build (`just desktop-debug`, which sets YOURTERMS_DEBUG_BUILD) is a release under
// another name, so it installs and keeps its user data beside one; the main process allows it
// DevTools and shows the host and the build in its title.
const debugBuild = Boolean(process.env.YOURTERMS_DEBUG_BUILD);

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
    // Electron's download is checked against the checksums the lockfile-pinned `electron` package
    // ships, not against a list fetched from the same release as the download
    // (docs/releasing.md#the-supply-chain-rule).
    download: { checksums: electronChecksums },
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
