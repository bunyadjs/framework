import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { findClassName } from "@bunyad/contracts";
import type { CompilerPlugin } from "../types.ts";

/** Folders under `app/` whose class names end up in a database, a queue or a browser. */
const FOLDERS = ["Jobs", "Mail", "Notifications", "Events", "Models"] as const;

type NamedExport = {
  file: string;
  exportName: string;
  /** Name to stamp. Missing when the class already chose its own (`storedName`, `jobName`). */
  name?: string;
  job: boolean;
};

type ClassNamesIR = NamedExport[];

function isClass(value: unknown): value is Function & { prototype: object } {
  return typeof value === "function" && /^class\b/.test(Function.prototype.toString.call(value));
}

function choseItsName(Class: Function): boolean {
  return ["storedName", "jobName"].some(
    (key) => Object.hasOwn(Class, key) && Boolean((Class as unknown as Record<string, unknown>)[key]),
  );
}

async function sourceFiles(folder: string): Promise<string[]> {
  if (!existsSync(folder)) return [];
  const files: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: folder, absolute: true })) {
    if (/\.(test|spec|d)\.tsx?$/.test(file) || /[\\/]index\.tsx?$/.test(file)) continue;
    files.push(file);
  }
  return files.sort();
}

/**
 * Emit `.build/class-names.ts`: the source name of every class that is stored
 * or sent by name. A minified build renames classes, and differently each time,
 * so without this a queued job or a saved notification type stops matching
 * after the next deploy.
 */
export function createClassNamesPlugin(): CompilerPlugin {
  return {
    name: "class-names",

    async analyze(ctx) {
      const found: ClassNamesIR = [];
      const seen = new Set<unknown>();
      for (const folder of FOLDERS) {
        for (const file of await sourceFiles(resolve(ctx.root, "app", folder))) {
          let exported: Record<string, unknown>;
          try {
            exported = (await import(file)) as Record<string, unknown>;
          } catch (error) {
            ctx.diagnostics.push({
              code: "CLASS_NAMES_IMPORT",
              severity: "warning",
              file,
              message: `Could not load ${relative(ctx.root, file)} to record its class names: ${
                error instanceof Error ? error.message : String(error)
              }`,
            });
            continue;
          }
          for (const [exportName, value] of Object.entries(exported)) {
            if (!isClass(value) || seen.has(value)) continue;
            // Only broadcast events are sent by name; the others stay in the process.
            if (folder === "Events" && !("broadcastOn" in value.prototype)) continue;
            seen.add(value);
            const name = findClassName(value);
            // Bun names an anonymous default export "default": nothing worth keeping.
            const keep = !choseItsName(value) && name !== undefined && name !== "default";
            const job = folder === "Jobs";
            if (keep || job) found.push({ file, exportName, name: keep ? name : undefined, job });
          }
        }
      }
      if (found.length > 0) ctx.ir.set("classNames", found);
    },

    generate(ctx) {
      const found = ctx.ir.get("classNames") as ClassNamesIR | undefined;
      if (!found) return;

      const modules = new Map<string, string>();
      const imports: string[] = [];
      const moduleOf = (file: string): string => {
        let id = modules.get(file);
        if (!id) {
          id = `m${modules.size}`;
          modules.set(file, id);
          const path = relative(ctx.outDir, file).replaceAll("\\", "/");
          imports.push(`import * as ${id} from ${JSON.stringify(path.startsWith(".") ? path : `./${path}`)};`);
        }
        return id;
      };
      const refOf = (item: NamedExport) => `${moduleOf(item.file)}[${JSON.stringify(item.exportName)}]`;

      const stamps = found
        .filter((item) => item.name !== undefined)
        .map((item) => `  stampClassName(${refOf(item)}, ${JSON.stringify(item.name)});`);
      const jobs = found.filter((item) => item.job).map((item) => `    ${refOf(item)} as never,`);

      const source = `import { stampClassName${jobs.length ? ", setPreloadedJobs" : ""} } from "@bunyad/framework";
${imports.join("\n")}

/** Source names of classes that are stored or sent by name, so a bundler cannot change them. */
export function applyClassNames(): void {
${stamps.join("\n")}
${jobs.length ? `  setPreloadedJobs([\n${jobs.join("\n")}\n  ]);\n` : ""}}
`;
      ctx.writeModule("class-names", "class-names.ts", source);
      ctx.setManifestMeta("class-names", { stamped: stamps.length, jobs: jobs.length });
    },
  };
}

/**
 * Lines for a generated entry. They come after the app import, so the app's
 * modules load in the same order as without them, and before the app boots.
 */
export function classNamesPreamble(ctx: { ir: Map<string, unknown> }): string {
  if (!ctx.ir.has("classNames")) return "";
  return `import { applyClassNames } from "./class-names.ts";
applyClassNames();
`;
}
