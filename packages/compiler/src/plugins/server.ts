import type { CompilerPlugin, GenerateContext } from "../types.ts";
import { beforeBoot, entryPreamble, SERVE_CALL } from "./entry.ts";

export type ServerBootstrap = {
  applicationModule: string;
};

function rel(fromFile: string, toFile: string): string {
  const fromParts = fromFile.replace(/\\/g, "/").split("/");
  const toParts = toFile.replace(/\\/g, "/").split("/");
  let i = 0;
  while (i < fromParts.length - 1 && i < toParts.length - 1 && fromParts[i] === toParts[i]) {
    i++;
  }
  const ups = fromParts.length - 1 - i;
  return `${"../".repeat(ups)}${toParts.slice(i).join("/")}`;
}

/**
 * Generates `.build/server.ts` using compiled router + app bootstrap.
 */
export function createServerPlugin(bootstrap: ServerBootstrap): CompilerPlugin {
  return {
    name: "server",

    generate(ctx: GenerateContext) {
      const serverFile = "server.ts";
      const serverPath = `${ctx.outDir}/${serverFile}`;
      const appImport = rel(serverPath, bootstrap.applicationModule);
      const source = `${entryPreamble(ctx)}import { serve } from "@bunyad/core";
import { createCompiledRouter } from "./routes.ts";
import { createApplication } from "${appImport}";
${beforeBoot(ctx)}
const app = await createApplication({ router: createCompiledRouter() });
${SERVE_CALL}
`;

      ctx.writeModule("server", serverFile, source);
      ctx.setEntry("http", `./${serverFile}`);
      ctx.setManifestModule("server", `./${serverFile}`);
    },
  };
}
