import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs `code` in a fresh Bun process where `sharp` cannot be loaded, like an app compiled
 * without it. A separate process keeps the blocked module away from the other tests.
 */
function runWithoutSharp(code: string) {
  const dir = mkdtempSync(join(tmpdir(), "bunyad-image-"));
  try {
    const preload = join(dir, "block-sharp.ts");
    writeFileSync(
      preload,
      `Bun.plugin({ name: "block-sharp", setup(build) {
        build.onResolve({ filter: /^sharp$/ }, () => { throw new Error("Cannot find package 'sharp'"); });
      } });`,
    );
    const script = join(dir, "run.ts");
    writeFileSync(script, code);
    return Bun.spawnSync([process.execPath, "--preload", preload, script], {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const here = JSON.stringify(import.meta.dir);

test("importing the image package does not load sharp", () => {
  const result = runWithoutSharp(
    `const image = await import(${here} + "/index.ts");\nconsole.log(image.Image ? "loaded" : "missing");`,
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString().trim()).toBe("loaded");
});
