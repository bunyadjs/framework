import { mkdir, readdir, writeFile, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { structureOf } from "./structure.ts";

function studly(name: string): string {
  return name
    .replace(/[_\-\s]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join("");
}

function className(name: string, suffix?: string): string {
  let base = studly(name.replace(/\.ts$/i, ""));
  if (suffix && !base.endsWith(suffix)) base += suffix;
  return base;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The app's folder: the nearest folder above the current one with a `server.ts`, so a command run from a subfolder still writes to the right place. */
function projectRoot(): string {
  const cwd = process.cwd();
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "server.ts"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

/** Folders of the current directory below the app's `routes/`, or null when it is somewhere else. */
function routesFolderOfCwd(): string[] | null {
  const parts = relative(projectRoot(), process.cwd()).split(sep);
  return parts[0] === "routes" ? parts.slice(1) : null;
}

/** A route folder segment as a URL word: `Blog` is `blog`; group `(auth)` and parameter `[id]` folders stay as written. */
function routeSegment(word: string): string {
  return /^[(\[]/.test(word) ? word : word.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

async function writeStub(
  relativePath: string,
  contents: string,
  force: boolean,
): Promise<string> {
  const path = resolve(projectRoot(), relativePath);
  if (!force && (await exists(path))) {
    throw new Error(`${relativePath} already exists (use --force to overwrite).`);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return relativePath;
}

function parseFlags(args: string[]): { name?: string; force: boolean; rest: string[] } {
  const force = args.includes("--force");
  const rest = args.filter((a) => a !== "--force");
  return { name: rest[0], force, rest };
}

/** `Auth/Register` → `{ dir: "Auth", base: "Register" }`. */
function splitFolder(name: string): { dir: string; base: string } {
  const parts = name.replace(/\\/g, "/").split("/").filter(Boolean);
  const base = parts.pop() ?? name;
  return { dir: parts.map(studly).join("/"), base };
}

function hasFlag(args: string[], ...names: string[]): boolean {
  return names.some((name) => args.includes(name));
}

/** Expand combined short flags like `-mfs` into individual letters. */
function expandShortFlags(args: string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (/^-[mfsct]+$/.test(arg) && !arg.startsWith("--")) {
      for (const ch of arg.slice(1)) {
        out.push(`-${ch}`);
      }
    } else {
      out.push(arg);
    }
  }
  return out;
}

function tableNameFromModel(cls: string): string {
  return cls
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/y$/, "ie")
    .replace(/([^s])$/, "$1s");
}

/**
 * Register a provider with the app: in the `providers` option of `bunyad()` in `server.ts`, or in
 * `bootstrap/providers.ts` for an app that still has one.
 */
async function appendProviderRegistration(
  className: string,
  relativeImport: string,
): Promise<string | false> {
  const legacy = resolve(projectRoot(), "bootstrap/providers.ts");
  if (await exists(legacy)) return (await registerInLegacyProviders(legacy, className, relativeImport)) ? "bootstrap/providers.ts" : false;

  const serverPath = resolve(projectRoot(), "server.ts");
  if (!(await exists(serverPath))) return false;
  let source = await Bun.file(serverPath).text();
  if (!/bunyad\(\s*import\.meta/.test(source)) return false;
  if (!source.includes(`import ${className} from`)) {
    const importLine = `import ${className} from "@/Providers/${className}.ts";`;
    const lastImport = [...source.matchAll(/^import .+$/gm)].at(-1);
    source = lastImport?.index != null
      ? source.slice(0, lastImport.index + lastImport[0].length) + `\n${importLine}` + source.slice(lastImport.index + lastImport[0].length)
      : `${importLine}\n${source}`;
  }
  if (/providers:\s*\[/.test(source)) {
    if (!new RegExp(`providers:\\s*\\[[^\\]]*\\b${className}\\b`).test(source)) source = source.replace(/providers:\s*\[/, (m) => `${m}${className}, `).replace(new RegExp(`${className}, \\]`), `${className}]`);
  } else if (/bunyad\(\s*import\.meta\s*,\s*\{/.test(source)) {
    source = source.replace(/(bunyad\(\s*import\.meta\s*,\s*\{)/, `$1\n  providers: [${className}],`);
  } else {
    source = source.replace(/bunyad\(\s*import\.meta\s*\)/, `bunyad(import.meta, { providers: [${className}] })`);
  }
  await writeFile(serverPath, source);
  return "server.ts";
}

async function registerInLegacyProviders(providersPath: string, className: string, relativeImport: string): Promise<boolean> {
  let source = await Bun.file(providersPath).text();
  const importLine = `import ${className} from "${relativeImport}";`;
  if (!source.includes(importLine) && !source.includes(`import ${className} from`)) {
    const lastImport = [...source.matchAll(/^import .+$/gm)].at(-1);
    if (lastImport && lastImport.index != null) {
      const insertAt = lastImport.index + lastImport[0].length;
      source =
        source.slice(0, insertAt) + `\n${importLine}` + source.slice(insertAt);
    } else {
      source = `${importLine}\n${source}`;
    }
  }
  const registerCall = `app.register(${className});`;
  if (!source.includes(registerCall)) {
    if (/registerProviders\([^)]*\)\s*:\s*void\s*\{/.test(source)) {
      source = source.replace(
        /(registerProviders\([^)]*\)\s*:\s*void\s*\{)/,
        `$1\n  ${registerCall}`,
      );
    } else if (/export function registerProviders/.test(source)) {
      source = source.replace(
        /(export function registerProviders[\s\S]*?\{\n)/,
        `$1  ${registerCall}\n`,
      );
    } else {
      source += `\n${registerCall}\n`;
    }
  }
  await writeFile(providersPath, source);
  return true;
}

/** `2026_12_24_153000`: the prefix that orders migrations. */
function migrationStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}_${pad(now.getMonth() + 1)}_${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** The tables `@bunyad/queue`'s database driver, failed-job store and batches use. */
const QUEUE_TABLES_MIGRATION = `import type { Schema } from "@bunyad/database";

export async function up(schema: Schema): Promise<void> {
  // Waiting and running jobs (QUEUE_CONNECTION=database).
  await schema.create("jobs", (table) => {
    table.id();
    table.string("queue").index();
    table.longText("payload");
    table.integer("attempts").default(0);
    table.integer("reserved_at").nullable();
    table.integer("available_at");
    table.integer("created_at");
  });

  // Jobs that used up their tries (bunyad queue:failed, queue:retry).
  await schema.create("failed_jobs", (table) => {
    table.id();
    table.string("uuid").unique();
    table.string("queue");
    table.longText("payload");
    table.longText("exception");
    table.integer("failed_at");
  });

  // Progress of Bus.batch() groups.
  await schema.create("job_batches", (table) => {
    table.string("id").primary();
    table.string("name");
    table.integer("total_jobs");
    table.integer("pending_jobs");
    table.integer("failed_jobs");
    table.longText("failed_job_ids");
    table.integer("cancelled_at").nullable();
    table.integer("created_at");
    table.integer("finished_at").nullable();
  });
}

export async function down(schema: Schema): Promise<void> {
  await schema.dropIfExists("job_batches");
  await schema.dropIfExists("failed_jobs");
  await schema.dropIfExists("jobs");
}
`;

export const makeCommands: Record<
  string,
  (args: string[]) => Promise<void>
> = {
  async "make:command"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:command Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Command");
    const command = name
      .replace(/Command$/i, "")
      .replace(/[A-Z]/g, (ch, i) => (i === 0 ? ch.toLowerCase() : `:${ch.toLowerCase()}`))
      .replace(/[:\s]+/g, ":")
      .replace(/_+/g, "-");
    const path = join("app/Console/Commands", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Command } from "@bunyad/cli/command";

export default class ${cls} extends Command {
  static signature = "${command}";
  static description = "";

  async handle(): Promise<number> {
    this.info("${cls}");
    return 0;
  }
}
`,
      force,
    );
    console.log(`Command created: ${file}`);
  },

  async "make:controller"(args) {
    const { name, force, rest } = parseFlags(args);
    if (!name) {
      console.error(
        "Usage: make:controller [Folder/]Name [--invokable|-i] [--api] [--resource|-r] [--model=Name] [--requests|-R] [--force]",
      );
      process.exitCode = 1;
      return;
    }
    const invokable = hasFlag(rest, "--invokable", "-i");
    const api = hasFlag(rest, "--api");
    const resource = hasFlag(rest, "--resource", "-r") || api;
    const withRequests = hasFlag(rest, "--requests", "-R");
    const modelFlag = rest.find((a) => a.startsWith("--model="))?.slice("--model=".length);

    const parts = name.replace(/\\/g, "/").split("/").filter(Boolean);
    const base = parts.pop() ?? name;
    const dir = parts.map(studly).join("/");
    const cls = className(base, "Controller");
    // Folders: the controller goes in the route folder of its URL, `Auth/Register` is `routes/auth/register/RegisterController.ts`.
    // Run from inside `routes/`, the folder is relative to where you are: in `routes/(auth)`, `Login` is `routes/(auth)/login/`.
    // Classic: `app/Http/Controllers/Auth/RegisterController.ts`, and you add the route in `routes/web.ts` yourself.
    const classic = structureOf(projectRoot()) === "classic";
    const routeFolder = [
      ...(routesFolderOfCwd() ?? []),
      ...parts.map(routeSegment),
      routeSegment(cls.replace(/Controller$/, "")),
    ];
    const path = classic
      ? join("app/Http/Controllers", dir, `${cls}.ts`)
      : join("routes", ...routeFolder, `${cls}.ts`);
    const model = modelFlag ? className(modelFlag) : undefined;
    const subject = model ?? cls.replace(/Controller$/, "");

    const imports: string[] = [];
    let formStore = "Request";
    let formUpdate = "Request";
    if (resource && withRequests) {
      formStore = `Store${subject}Request`;
      formUpdate = `Update${subject}Request`;
      for (const form of [formStore, formUpdate]) {
        // Folders: the request sits beside its controller, like the starters' `LoginRequest.ts`.
        await makeCommands["make:request"]!(
          classic ? [join(dir, form), ...(force ? ["--force"] : [])] : [form, `--route=${routeFolder.join("/")}`, ...(force ? ["--force"] : [])],
        );
        imports.push(classic ? `import ${form} from "@/Http/Requests/${join(dir, form)}.ts";` : `import ${form} from "./${form}.ts";`);
      }
    }
    const requestImport = `import type { Request } from "@bunyad/http";
import { json${resource ? ", noContent" : ""} } from "@bunyad/http";`;

    let body: string;
    if (invokable) {
      body = `  async handle(_request: Request) {
    return json({ message: "${cls}" });
  }`;
    } else if (resource) {
      const action = (signature: string, result: string) =>
        `  async ${signature} {\n    ${result}\n  }`;
      const methods = [
        action("index(_request: Request)", `return json({ data: [] });`),
        ...(api ? [] : [action("create(_request: Request)", `return json({ message: "create" });`)]),
        action(`store(_request: ${formStore})`, `return json({ message: "store" }, 201);`),
        action("show(_request: Request)", `return json({ message: "show" });`),
        ...(api ? [] : [action("edit(_request: Request)", `return json({ message: "edit" });`)]),
        action(`update(_request: ${formUpdate})`, `return json({ message: "update" });`),
        action("destroy(_request: Request)", `return noContent();`),
      ];
      body = methods.join("\n\n");
    } else {
      body = `  async index(_request: Request) {
    return json({ message: "${cls}" });
  }`;
    }

    const file = await writeStub(
      path,
      `${[requestImport, ...imports].join("\n")}

export default class ${cls} {
${body}
}
`,
      force,
    );
    console.log(`Controller created: ${file}`);
    if (classic) console.log(`Add its route in routes/web.ts (or routes/api.ts), for example: Route.get("/${routeSegment(cls.replace(/Controller$/, ""))}", [${cls}, "index"]);`);
  },

  async "make:model"(args) {
    const expanded = expandShortFlags(args);
    const { name, force } = parseFlags(expanded);
    if (!name) {
      console.error(
        "Usage: make:model Name [-m|--migration] [-f|--factory] [-s|--seed] [-c|--controller] [--policy] [--force]",
      );
      process.exitCode = 1;
      return;
    }
    const withMigration = hasFlag(
      expanded,
      "-m",
      "--migration",
      "--migrations",
    );
    const withFactory = hasFlag(expanded, "-f", "--factory");
    const withSeeder = hasFlag(expanded, "-s", "--seed", "--seeder");
    const withController = hasFlag(expanded, "-c", "--controller");
    const withPolicy = hasFlag(expanded, "--policy");

    const cls = className(name);
    const path = join("app/Models", `${cls}.ts`);
    const table = tableNameFromModel(cls);
    const file = await writeStub(
      path,
      `import { Model } from "@bunyad/orm";

export default class ${cls} extends Model {
  static table = "${table}";
  static fillable = ["name"] as const;
}
`,
      force,
    );
    console.log(`Model created: ${file}`);

    if (withMigration) {
      await makeCommands["make:migration"]!([`create_${table}_table`, ...(force ? ["--force"] : [])]);
    }
    if (withFactory) {
      await makeCommands["make:factory"]!([cls, ...(force ? ["--force"] : [])]);
    }
    if (withSeeder) {
      await makeCommands["make:seeder"]!([`${cls}Seeder`, ...(force ? ["--force"] : [])]);
    }
    if (withController) {
      await makeCommands["make:controller"]!([
        `${cls}Controller`,
        ...(force ? ["--force"] : []),
      ]);
    }
    if (withPolicy) {
      await makeCommands["make:policy"]!([
        `${cls}Policy`,
        `--model=${cls}`,
        ...(force ? ["--force"] : []),
      ]);
    }
  },

  async "make:mailable"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:mailable Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Mail");
    const path = join("app/Mail", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Mailable } from "@bunyad/mail";

export default class ${cls} extends Mailable {
  constructor(readonly email: string) {
    super();
  }

  envelope() {
    return { to: this.email, subject: "${cls}" };
  }

  content() {
    return { text: "Hello from ${cls}" };
  }
}
`,
      force,
    );
    console.log(`Mailable created: ${file}`);
  },

  async "make:job"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:job Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Job");
    const path = join("app/Jobs", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Job } from "@bunyad/queue";

export default class ${cls} extends Job {
  async handle(): Promise<void> {
    console.log("[job] ${cls}");
  }
}
`,
      force,
    );
    console.log(`Job created: ${file}`);
  },

  async "make:middleware"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:middleware Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name);
    const path = join("app/Http/Middleware", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import type { Next } from "@bunyad/contracts";
import type { Request } from "@bunyad/http";

export default class ${cls} {
  async handle(request: Request, next: Next, ...params: string[]) {
    // Optional: next(modifiedRequest) replaces the request for later layers.
    return next();
  }

  // Optional: runs after the response is ready.
  // async terminate(request: Request, response: Response) {}
}
`,
      force,
    );
    console.log(`Middleware created: ${file}`);
  },

  async "make:notification"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:notification Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Notification");
    const path = join("app/Notifications", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Notification, type Notifiable } from "@bunyad/notifications";
import { Mailable } from "@bunyad/mail";

class ${cls}Mail extends Mailable {
  constructor(readonly email: string) {
    super();
  }
  envelope() {
    return { to: this.email, subject: "${cls}" };
  }
  content() {
    return { text: "${cls}" };
  }
}

export default class ${cls} extends Notification {
  via(_notifiable: Notifiable) {
    return ["mail"] as const;
  }

  toMail(notifiable: Notifiable) {
    return new ${cls}Mail(String(notifiable.email ?? ""));
  }
}
`,
      force,
    );
    console.log(`Notification created: ${file}`);
  },

  async "make:event"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:event Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name);
    const path = join("app/Events", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Event } from "@bunyad/events";

export default class ${cls} extends Event {
  constructor(readonly payload: Record<string, unknown> = {}) {
    super();
  }
}
`,
      force,
    );
    console.log(`Event created: ${file}`);
  },

  async "make:listener"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:listener Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name);
    const path = join("app/Listeners", `${cls}.ts`);
    const file = await writeStub(
      path,
      `export default async function ${cls}(event: unknown): Promise<void> {
  console.log("[listener] ${cls}", event);
}
`,
      force,
    );
    console.log(`Listener created: ${file}`);
  },

  async "make:request"(args) {
    const routeFlag = args.find((a) => a.startsWith("--route="))?.slice("--route=".length);
    const { name, force } = parseFlags(args.filter((a) => a !== `--route=${routeFlag}`));
    if (!name) {
      console.error("Usage: make:request [Folder/]Name [--route=folder] [--force]");
      process.exitCode = 1;
      return;
    }
    const { dir, base } = splitFolder(name);
    const cls = className(base, "Request");
    // Folders: inside `routes/` (or given `--route`) the request sits in that route folder. Classic, or elsewhere: `app/Http/Requests`.
    const classic = structureOf(projectRoot()) === "classic";
    const inRoutes = classic ? null : routeFlag !== undefined ? routeFlag.split("/").filter(Boolean) : routesFolderOfCwd();
    const path =
      inRoutes !== null
        ? join("routes", ...inRoutes, `${cls}.ts`)
        : join("app/Http/Requests", dir, `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { FormRequest } from "@bunyad/http";

export default class ${cls} extends FormRequest {
  authorize() {
    return true;
  }

  rules() {
    return {
      // field: "required|string",
    };
  }
}
`,
      force,
    );
    console.log(`Request created: ${file}`);
  },

  async "make:resource"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:resource Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Resource");
    const path = join("app/Http/Resources", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { JsonResource } from "@bunyad/http";

export default class ${cls} extends JsonResource<Record<string, unknown>> {
  toArray() {
    return {
      ...(this.resource as Record<string, unknown>),
    };
  }
}
`,
      force,
    );
    console.log(`Resource created: ${file}`);
  },

  async "make:migration"(args) {
    const { name, force, rest } = parseFlags(args);
    if (!name) {
      console.error(
        "Usage: make:migration create_widgets_table | make:migration add_foo_to_widgets_table [--force]",
      );
      process.exitCode = 1;
      return;
    }

    const now = new Date();
    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
      "_",
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");

    const snake = name
      .replace(/\.ts$/i, "")
      .replace(/([a-z])([A-Z])/g, "$1_$2")
      .replace(/[-\s]+/g, "_")
      .toLowerCase();

    const createMatch = /^create_(.+)_table$/.exec(snake);
    const table = createMatch?.[1] ?? "table";
    const filename = `${stamp}_${snake}.ts`;
    const path = join("database/migrations", filename);

    const body = createMatch
      ? `import type { Schema } from "@bunyad/database";

export async function up(schema: Schema): Promise<void> {
  await schema.create("${table}", (table) => {
    table.id();
    table.string("name");
    table.timestamps();
  });
}

export async function down(schema: Schema): Promise<void> {
  await schema.dropIfExists("${table}");
}
`
      : `import type { Schema } from "@bunyad/database";

export async function up(schema: Schema): Promise<void> {
  await schema.table("table_name", (table) => {
    table.string("column").nullable();
    // table.renameColumn("old", "new");
    // table.dropColumn("column");
  });
}

export async function down(schema: Schema): Promise<void> {
  await schema.table("table_name", (table) => {
    table.dropColumn("column");
  });
}
`;

    // unused rest silenced
    void rest;

    const file = await writeStub(path, body, force);
    console.log(`Migration created: ${file}`);
  },

  /** Write the migration for the database queue's tables. */
  async "queue:table"(args) {
    const { force } = parseFlags(args);
    const dir = resolve(projectRoot(), "database/migrations");
    const existing = (await exists(dir)) ? (await readdir(dir)).find((f) => /_create_jobs_table\.ts$/.test(f)) : undefined;
    if (existing && !force) {
      console.log(`The queue tables already have a migration: database/migrations/${existing}`);
      return;
    }
    const file = await writeStub(join("database/migrations", `${migrationStamp()}_create_jobs_table.ts`), QUEUE_TABLES_MIGRATION, force);
    console.log(`Migration created: ${file}`);
    console.log("Run `bunyad migrate` to create the jobs, failed_jobs and job_batches tables.");
  },

  async "make:seeder"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:seeder Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Seeder");
    const path = join("database/seeders", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Seeder } from "@bunyad/database";

export default class ${cls} extends Seeder {
  async run(): Promise<void> {
    // Seed data here
  }
}
`,
      force,
    );
    console.log(`Seeder created: ${file}`);
  },

  async "make:policy"(args) {
    const { name, force, rest } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:policy Name [--model=Model] [--force]");
      process.exitCode = 1;
      return;
    }
    const modelFlag = rest.find((a) => a.startsWith("--model="));
    const model =
      modelFlag?.slice("--model=".length) ||
      className(name.replace(/Policy$/i, ""));
    const cls = className(name, "Policy");
    const path = join("app/Policies", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import type { GateUser } from "@bunyad/auth";
import type ${model} from "@/Models/${model}.ts";

export default class ${cls} {
  view(_user: GateUser, _model: ${model}) {
    return true;
  }

  create(user: GateUser) {
    return user != null;
  }

  update(user: GateUser, model: ${model}) {
    return user != null && Number(user.id) === Number((model as { user_id?: unknown }).user_id);
  }

  delete(user: GateUser, model: ${model}) {
    return user != null && Number(user.id) === Number((model as { user_id?: unknown }).user_id);
  }
}
`,
      force,
    );
    console.log(`Policy created: ${file}`);
  },

  async "make:factory"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:factory Name [--force]");
      process.exitCode = 1;
      return;
    }
    const model = className(name.replace(/Factory$/i, ""));
    const cls = `${model}Factory`;
    const path = join("database/factories", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { Factory } from "@bunyad/orm";
import ${model} from "@/Models/${model}.ts";

export default class ${cls} extends Factory<${model}> {
  model() {
    return ${model};
  }

  definition() {
    return {
      // name: "Example",
    };
  }
}
`,
      force,
    );
    console.log(`Factory created: ${file}`);
  },

  async "make:test"(args) {
    const { name, force, rest } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:test Name [--unit] [--force]");
      process.exitCode = 1;
      return;
    }
    const unit = hasFlag(rest, "--unit");
    const cls = className(name.replace(/Test$/i, ""), "Test");
    // Folders: run inside `routes/`, the test goes in the `_tests/` folder beside the code. Otherwise `tests/`.
    const inRoutes = structureOf(projectRoot()) === "folders" ? routesFolderOfCwd() : null;
    const folder = inRoutes ? join("routes", ...inRoutes, "_tests") : unit ? "tests/Unit" : "tests/Feature";
    const path = join(folder, `${cls}.ts`);
    const server = relative(join(projectRoot(), folder), join(projectRoot(), "server.ts")).replaceAll("\\", "/");
    const file = await writeStub(
      path,
      `import { expect, test } from "bun:test";
import { TestCase, testCase } from "@bunyad/testing";

@testCase({
  async createApplication() {
    const { createApplication } = await import("${server}");
    return createApplication();
  },
})
class ${cls} extends TestCase {
  // @test()
  // async example() {
  //   const response = await this.get("/");
  //   response.assertOk();
  // }
}

test("${cls}", async () => {
  expect(true).toBe(true);
});
`,
      force,
    );
    console.log(`Test created: ${file}`);
  },

  async "make:provider"(args) {
    const { name, force } = parseFlags(args);
    if (!name) {
      console.error("Usage: make:provider Name [--force]");
      process.exitCode = 1;
      return;
    }
    const cls = className(name, "Provider");
    const path = join("app/Providers", `${cls}.ts`);
    const file = await writeStub(
      path,
      `import { ServiceProvider } from "@bunyad/core";

export default class ${cls} extends ServiceProvider {
  register(): void {
    // Bind services into the container.
  }

  boot(): void {
    // Register routes, events, or other boot-time work.
  }
}
`,
      force,
    );
    console.log(`Provider created: ${file}`);
    const appended = await appendProviderRegistration(
      cls,
      `../app/Providers/${cls}.ts`,
    );
    if (appended) {
      console.log(`Provider registered in ${appended}`);
    } else {
      console.log(
        `Note: no server.ts with bunyad() found — register ${cls} manually.`,
      );
    }
  },
};
