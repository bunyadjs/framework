import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CompilerPlugin } from "../types.ts";

type TranslationFile = [locale: string, namespace: string, data: unknown];

/** The message files `loadTranslations` reads at boot, in the same order and with the same key prefixes. */
function translationFiles(root: string): Array<{ file: string; locale: string; namespace: string }> {
  const found: Array<{ file: string; locale: string; namespace: string }> = [];
  const lang = join(root, "lang");
  if (existsSync(lang)) {
    for (const name of readdirSync(lang)) {
      const locale = /^([\w-]+)\.json$/.exec(name)?.[1];
      if (locale) found.push({ file: join(lang, name), locale, namespace: "" });
    }
  }
  const walk = (dir: string, parts: string[]): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry.startsWith("_") || entry.startsWith(".") || /^[A-Z]/.test(entry)) continue;
        walk(full, /^[(\[]/.test(entry) ? parts : [...parts, entry]);
        continue;
      }
      const locale = /^lang\.([\w-]+)\.json$/.exec(entry)?.[1];
      if (locale) found.push({ file: full, locale, namespace: parts.join(".") });
    }
  };
  const tree = join(root, "routes");
  if (existsSync(tree)) walk(tree, []);
  return found;
}

/** Emit `.build/translations.ts`, so a single-file app has its messages without `lang/` and `routes/` on disk. */
export function createTranslationsPlugin(): CompilerPlugin {
  return {
    name: "translations",

    analyze(ctx) {
      const files: TranslationFile[] = [];
      for (const { file, locale, namespace } of translationFiles(ctx.root)) {
        try {
          files.push([locale, namespace, JSON.parse(readFileSync(file, "utf8"))]);
        } catch (error) {
          ctx.diagnostics.push({
            code: "BUNYAD_LANG_001",
            file,
            message: `Invalid JSON in a message file: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      if (files.length > 0) ctx.ir.set("translations", files);
    },

    generate(ctx) {
      const files = ctx.ir.get("translations") as TranslationFile[] | undefined;
      if (!files) return;
      ctx.writeModule(
        "translations",
        "translations.ts",
        `import { setPreloadedTranslations } from "@bunyad/framework";

export function applyTranslations(): void {
  setPreloadedTranslations([
${files.map((file) => `    ${JSON.stringify(file)},`).join("\n")}
  ]);
}
`,
      );
      ctx.setManifestMeta("translations", { files: files.length });
    },
  };
}
