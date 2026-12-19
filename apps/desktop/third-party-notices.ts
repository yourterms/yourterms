import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

/** A notice: its title and the files whose text it ships. */
export type Notice = [title: string, files: string[]];

// Packages that publish no licence file, by name and version, so a new version is looked at again:
// their notice is the licence their package.json declares and its author.
const withoutLicenceFile = new Set(["react-remove-scroll-bar@2.3.8"]);

/**
 * Writes `fileName` into the build's output: the licence of every package that a module or an
 * asset file of the output comes from, found from the output at each build by the files' own
 * paths, so how the code or a style sheet names a file does not matter, and each installed version
 * of a package is its own entry. Then `notices`, for what the build bundles without a file of its
 * own in the output. The build fails on a package without a licence file.
 */
export function thirdPartyNotices(
  fileName: string,
  notices: Notice[] = [],
): Plugin {
  return {
    name: "third-party-notices",
    // Vite inlines a file named with an inline query (`?inline`, `&inline`) as a data: URL and
    // tells no hook which file that was, so the notices could not name its package: our code and
    // style sheets, the latter once Tailwind has inlined their imports, bundle files as files.
    enforce: "pre",
    transform(code, id) {
      if (!packageFolder(id) && /[?&]inline\b/.test(code))
        this.error(
          `${id} names a file with an inline query, whose package the third-party notices cannot see; bundle it as a file`,
        );
    },
    // After Vite's own generateBundle hooks, which add the style sheets to the output.
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const { root } = this.environment.config;
        const folders = new Set(
          Object.values(bundle).flatMap((file) =>
            (file.type === "chunk"
              ? file.moduleIds
              : file.originalFileNames.map((name) => path.resolve(root, name))
            ).flatMap((source) => packageFolder(source) ?? []),
          ),
        );
        this.emitFile({
          type: "asset",
          fileName,
          source: [
            ...[...folders]
              .map(packageNotice)
              .sort(([a], [b]) => a.localeCompare(b)),
            ...notices,
          ]
            .map(([title, files]) =>
              [
                `${title}\n${"=".repeat(title.length)}`,
                ...files.map((file) => readFileSync(file, "utf8")),
              ].join("\n\n"),
            )
            .join("\n\n\n"),
        });
      },
    },
  };
}

/**
 * The folder of the package a file comes from: its path up to the package's name after its last
 * node_modules; none for our own files, a virtual module (\0) aside.
 */
function packageFolder(source: string): string | undefined {
  return /^([^\0?]*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/?]+)[\\/]/.exec(
    source,
  )?.[1];
}

/** A package's notice: its name, version and declared licence, and its licence file. */
function packageNotice(folder: string): Notice {
  const { name, version, license, author } = JSON.parse(
    readFileSync(path.join(folder, "package.json"), "utf8"),
  );
  const title = `${name} ${version}${license ? ` (${license})` : ""}`;
  const licence = readdirSync(folder).find((file) =>
    /^(licen[cs]e|copying)/i.test(file),
  );
  if (licence) return [title, [path.join(folder, licence)]];
  if (withoutLicenceFile.has(`${name}@${version}`))
    return [`${title}, by ${author?.name ?? author}`, []];
  throw new Error(`${name}@${version} (${folder}) has no licence file to ship`);
}
