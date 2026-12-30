import type { CompilerPlugin } from "../types.ts";
import { classNamesPreamble } from "./class-names.ts";

type EntryContext = { ir: Map<string, unknown> };

/**
 * First lines of every generated entry. `env.ts` comes before anything else:
 * the app's modules look at `BUNYAD_COMPILED` while they load.
 */
export function entryPreamble(ctx: EntryContext): string {
  const migrations = (ctx.ir.get("migrations") as { migrations?: unknown[] } | undefined)?.migrations;
  const parts = [`import "./env.ts";\n`];
  if (ctx.ir.has("view")) {
    parts.push(`import { setPreloadedViews } from "@bunyad/view";
import { views as compiledViews } from "./views/index.js";
setPreloadedViews(compiledViews);
`);
  }
  if (migrations?.length) {
    parts.push(`import { setPreloadedMigrations } from "@bunyad/database";
import { migrations as compiledMigrations } from "./migrations.js";
setPreloadedMigrations(compiledMigrations);
`);
  }
  if (ctx.ir.has("discovery")) {
    parts.push(`import { applyPreloadedDiscovery } from "./discovery.ts";
applyPreloadedDiscovery();
`);
  }
  return `${parts.join("\n")}\n`;
}

/**
 * Lines after the app import, so the app's modules load in the same order as
 * without them, and before the app boots.
 */
export function beforeBoot(ctx: EntryContext): string {
  const parts: string[] = [];
  if (ctx.ir.has("config")) {
    parts.push(`import { setCompiledConfig } from "@bunyad/core";
import { applyCompiledConfig } from "./config.ts";
setCompiledConfig(applyCompiledConfig);
`);
  }
  if (ctx.ir.has("translations")) {
    parts.push(`import { applyTranslations } from "./translations.ts";
applyTranslations();
`);
  }
  return parts.join("") + classNamesPreamble(ctx);
}

/** `serve()` call of a generated entry, with the options the app passes to `bunyad()`. */
export const SERVE_CALL =
  "serve(app, (createApplication as { serveOptions?: (served: typeof app) => Parameters<typeof serve>[1] }).serveOptions?.(app));";

/** Emit `.build/env.ts`, which marks the process as running compiled output. */
export function createEntryPlugin(): CompilerPlugin {
  return {
    name: "entry",
    generate(ctx) {
      ctx.writeModule("env", "env.ts", `// Imported first by every entry: modules check this while they load.\nprocess.env.BUNYAD_COMPILED ??= "1";\n\nexport {};\n`);
    },
  };
}
