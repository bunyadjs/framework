/**
 * Copy the starter kits into `packages/cli/templates/` so the published CLI can
 * scaffold apps without the monorepo. Run by the CLI's `build` script.
 */
import { cpSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { GITIGNORE_PLACEHOLDER, isRuntimeArtifact } from "../src/new.ts";

const cliDir = resolve(import.meta.dir, "..");
const source = resolve(cliDir, "../../templates");
const dest = join(cliDir, "templates");

rmSync(dest, { recursive: true, force: true });

// `package` is a template for writing new packages, not an app starter.
const kits = readdirSync(source, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "package")
  .map((entry) => entry.name)
  .filter((name) => existsSync(join(source, name, "package.json")));

for (const kit of kits) {
  const from = join(source, kit);
  cpSync(from, join(dest, kit), {
    recursive: true,
    filter: (path) => !isRuntimeArtifact(relative(from, path)),
  });
}
// The classic layout of a kit (`react-classic`) is laid over it by `bunyad new --structure=classic`.
for (const entry of readdirSync(source, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.endsWith("-classic") || !kits.includes(entry.name.replace(/-classic$/, ""))) continue;
  const from = join(source, entry.name);
  cpSync(from, join(dest, entry.name), { recursive: true, filter: (path) => !isRuntimeArtifact(relative(from, path)) });
}
// npm leaves every file named `.gitignore` out of a package, so ship it under
// another name; `bunyad new` renames it back (see restoreGitignores in new.ts).
for (const path of new Bun.Glob("**/.gitignore").scanSync({ cwd: dest, dot: true })) {
  renameSync(join(dest, path), join(dest, path.replace(/\.gitignore$/, GITIGNORE_PLACEHOLDER)));
}
// Kits extend this; a scaffolded app inlines it (see makeStandalone in new.ts).
cpSync(resolve(cliDir, "../../tsconfig.base.json"), join(dest, "tsconfig.base.json"));

console.log(`bundled ${kits.length} starter kits: ${kits.join(", ")}`);
