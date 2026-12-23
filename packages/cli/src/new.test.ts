import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { applyDatabase, GITIGNORE_PLACEHOLDER, listTemplates, newProject, restoreGitignores } from "./new.ts";
import { Prompt, restore, setPromptOutput } from "./prompts.ts";

test("listTemplates includes every starter kit and saas", async () => {
  const templates = await listTemplates();
  for (const kit of ["views", "live", "react", "vue", "svelte", "api", "saas"]) {
    expect(templates).toContain(kit);
  }
});

test("newProject scaffolds api template", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new");
  const target = resolve(parent, "scaffold-api");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });

  const cwd = process.cwd();
  process.chdir(parent);
  try {
    await newProject(["api", "scaffold-api"]);
    expect(existsSync(resolve(target, "server.ts"))).toBe(true);
    expect(existsSync(resolve(target, "routes/(api)/register/RegisterController.ts"))).toBe(true);
    const pkg = (await Bun.file(resolve(target, "package.json")).json()) as {
      name: string;
    };
    expect(pkg.name).toBe("@bunyad-apps/scaffold-api");
  } finally {
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("the prompt offers the starter kits by name and copies no runtime leftovers", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-prompt");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const lines: string[] = [];
  setPromptOutput((line) => lines.push(line));
  const log = console.log;
  console.log = (line: string) => lines.push(String(line));
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    Prompt.fake(["1", "folders", "shop", "1", false, false, true]);
    await newProject([]);

    const menu = lines.join("\n");
    expect(menu).toContain("1. Views — server-rendered .view pages");
    expect(menu).toContain("Svelte — Inertia with Svelte 5");
    expect(menu).not.toContain("saas");

    const target = resolve(parent, "shop");
    expect(existsSync(resolve(target, "routes/(auth)/login/LoginController.ts"))).toBe(true);
    // The template has node_modules and a test database from being run.
    expect(existsSync(resolve(target, "node_modules"))).toBe(false);
    expect(existsSync(resolve(target, "database/testing.sqlite"))).toBe(false);
    expect(existsSync(resolve(target, "database/migrations"))).toBe(true);
    expect(existsSync(resolve(target, ".env"))).toBe(true);
    expect(menu).toContain("bunx bunyad migrate");
    expect(menu).toContain("bun run dev");
  } finally {
    console.log = log;
    restore();
    setPromptOutput((line) => console.log(line));
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

test("--database points the new app's .env at PostgreSQL", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-db");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    await newProject(["api", "shop-api", "--database=pgsql"]);
    const env = await Bun.file(resolve(parent, "shop-api/.env")).text();
    expect(env).toContain("DB_CONNECTION=pgsql");
    expect(env).toContain("DB_PORT=5432");
    expect(env).toContain("DB_DATABASE=shop_api");
    expect(env).toContain("DB_USERNAME=postgres");
    expect(env).not.toContain("# DB_HOST");
    expect(env).toMatch(/^APP_KEY=.{20,}$/m);
  } finally {
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("applyDatabase appends settings the template does not list", async () => {
  const dir = resolve(import.meta.dir, "../.tmp-new-env");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    await Bun.write(resolve(dir, ".env.example"), "APP_NAME=x\nDB_CONNECTION=sqlite\n");
    await applyDatabase(dir, "mysql", "my-app");
    const env = await Bun.file(resolve(dir, ".env.example")).text();
    expect(env).toContain("DB_CONNECTION=mysql");
    expect(env).toContain("DB_PORT=3306");
    expect(env).toContain("DB_DATABASE=my_app");
    expect(env).toContain("APP_NAME=x");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unknown options and databases are rejected before anything is created", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-bad");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const cwd = process.cwd();
  const err = console.error;
  const messages: string[] = [];
  console.error = (line: string) => messages.push(String(line));
  process.chdir(parent);
  try {
    await newProject(["api", "a", "--database=oracle"]);
    await newProject(["api", "b", "--nope"]);
    expect(messages.join("\n")).toContain('Unknown database "oracle"');
    expect(messages.join("\n")).toContain("Unknown option --nope");
    expect(existsSync(resolve(parent, "a"))).toBe(false);
    expect(existsSync(resolve(parent, "b"))).toBe(false);
  } finally {
    process.exitCode = 0;
    console.error = err;
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("--kit and --dir name the starter kit and directory without prompts", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-flags");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    await newProject(["--kit=api", "--dir=from-flags"]);
    await newProject(["--kit=api", "positional-dir"]);
    expect(existsSync(resolve(parent, "from-flags/routes/(api)/register/RegisterController.ts"))).toBe(true);
    expect(existsSync(resolve(parent, "positional-dir/routes/(api)/register/RegisterController.ts"))).toBe(true);
  } finally {
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("names with spaces are rejected, and non-empty directories are not overwritten", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-dirs");
  await rm(parent, { recursive: true, force: true });
  await mkdir(resolve(parent, "taken"), { recursive: true });
  await Bun.write(resolve(parent, "taken/keep.txt"), "mine");
  await mkdir(resolve(parent, "empty"), { recursive: true });
  const cwd = process.cwd();
  const err = console.error;
  const messages: string[] = [];
  console.error = (line: string) => messages.push(String(line));
  process.chdir(parent);
  try {
    await newProject(["api", "my app"]);
    expect(existsSync(resolve(parent, "my app"))).toBe(false);
    expect(messages.join("\n")).toContain("contains spaces");

    messages.length = 0;
    await newProject(["api", "taken"]);
    expect(messages.join("\n")).toContain("not empty");
    expect(await Bun.file(resolve(parent, "taken/keep.txt")).text()).toBe("mine");

    messages.length = 0;
    process.exitCode = 0;
    await newProject(["api", "empty"]);
    expect(messages).toEqual([]);
    expect(existsSync(resolve(parent, "empty/server.ts"))).toBe(true);
  } finally {
    console.error = err;
    process.exitCode = 0;
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("--structure=classic lays the classic layout over the kit and records the choice", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-classic");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    await newProject(["react", "classic-app", "--structure=classic"]);
    const target = resolve(parent, "classic-app");
    expect(existsSync(resolve(target, "app/Http/Controllers/Auth/AuthenticatedSessionController.ts"))).toBe(true);
    expect(existsSync(resolve(target, "resources/js/pages/auth/login.tsx"))).toBe(true);
    expect(existsSync(resolve(target, "routes/web.ts"))).toBe(true);
    // What only the folder layout has is gone; the shared parts stay.
    expect(existsSync(resolve(target, "routes/(auth)"))).toBe(false);
    expect(existsSync(resolve(target, "structure.json"))).toBe(false);
    expect(existsSync(resolve(target, "app/Models/User.ts"))).toBe(true);
    expect(await Bun.file(resolve(target, "bunyad.json")).json()).toEqual({ structure: "classic" });

    await newProject(["react", "folders-app", "--structure=folders"]);
    expect(existsSync(resolve(parent, "folders-app/routes/(auth)/login/LoginController.ts"))).toBe(true);
    expect(await Bun.file(resolve(parent, "folders-app/bunyad.json")).json()).toEqual({ structure: "folders" });
  } finally {
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

test("the prompt asks for the structure with a description of each, and an unknown one is rejected", async () => {
  const parent = resolve(import.meta.dir, "../.tmp-new-structure");
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  const lines: string[] = [];
  setPromptOutput((line) => lines.push(line));
  const log = console.log;
  console.log = (line: string) => lines.push(String(line));
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    // react, classic, directory, sqlite, no install, no git, confirm
    Prompt.fake(["react", "classic", "shop", "sqlite", false, false, true]);
    await newProject([]);
    const menu = lines.join("\n");
    expect(menu).toContain("Which structure?");
    expect(menu).toContain("Folders (recommended)");
    expect(menu).toContain("Best if you know this layout already");
    expect(existsSync(resolve(parent, "shop/app/Http/Controllers"))).toBe(true);

    await newProject(["react", "odd", "--structure=weird"]);
    expect(existsSync(resolve(parent, "odd"))).toBe(false);
  } finally {
    process.exitCode = 0;
    console.log = log;
    restore();
    setPromptOutput((line) => console.log(line));
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

test("every kit's app ignores its secrets, dependencies, databases and runtime files", async () => {
  // Outside the repo, so only the app's own .gitignore applies.
  const parent = await mkdtemp(resolve(tmpdir(), "bunyad-gitignore-"));
  const cwd = process.cwd();
  process.chdir(parent);
  try {
    for (const kit of ["api", "live", "react", "saas", "svelte", "views", "vue"]) {
      await newProject(["--kit=" + kit, "--dir=" + kit]);
      const app = resolve(parent, kit);
      expect(existsSync(resolve(app, ".gitignore"))).toBe(true);
      Bun.spawnSync(["git", "init", "-q"], { cwd: app });
      const paths = [".env", ".env.local", "node_modules/x", "database/database.sqlite", "storage/logs/app.log", ".build/routes.json"];
      const check = Bun.spawnSync(["git", "check-ignore", ...paths], { cwd: app });
      expect(check.stdout.toString().trim().split("\n")).toEqual(paths);
      const kept = Bun.spawnSync(["git", "check-ignore", ".env.example", "package.json"], { cwd: app });
      expect(kept.stdout.toString().trim()).toBe("");
    }
  } finally {
    process.chdir(cwd);
    await rm(parent, { recursive: true, force: true });
  }
});

test("restoreGitignores renames the published _gitignore back to .gitignore", async () => {
  const app = await mkdtemp(resolve(tmpdir(), "bunyad-restore-"));
  try {
    await mkdir(resolve(app, "storage/framework"), { recursive: true });
    await Bun.write(resolve(app, "_gitignore"), ".env\n");
    await Bun.write(resolve(app, "storage/framework/_gitignore"), "*\n");
    await restoreGitignores(app);
    expect(await Bun.file(resolve(app, ".gitignore")).text()).toBe(".env\n");
    expect(existsSync(resolve(app, "storage/framework/.gitignore"))).toBe(true);
    expect(existsSync(resolve(app, "_gitignore"))).toBe(false);
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});

test("the bundled kits carry no file npm would leave out", () => {
  const cliDir = resolve(import.meta.dir, "..");
  const bundle = Bun.spawnSync(["bun", "scripts/bundle-templates.ts"], { cwd: cliDir });
  expect(bundle.exitCode).toBe(0);
  const templates = resolve(cliDir, "templates");
  const files = [...new Bun.Glob("**/*gitignore").scanSync({ cwd: templates, dot: true })];
  expect(files.filter((file) => basename(file) === ".gitignore")).toEqual([]);
  expect(files).toContain(`react/${GITIGNORE_PLACEHOLDER}`);
  expect(files).toContain(`api/${GITIGNORE_PLACEHOLDER}`);
});
