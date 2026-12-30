/** Bundles a small app into one file and runs it from an otherwise empty folder. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile } from "./index.ts";

const repo = resolve(import.meta.dir, "../../..");
let real: string;
let root: string;
let empty: string;
let server: ReturnType<typeof Bun.spawn> | undefined;
let base = "";

const show = (from: string) => `import type { Request } from "@bunyad/http";
export default class ShowController { handle(request: Request, id: string) { return { from: "${from}", id }; } }`;

const files: Record<string, string> = {
  "package.json": `{ "type": "module", "dependencies": { "@bunyad/framework": "*" } }`,
  "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["app/*"] } } }`,
  "config/app.ts": `export default { name: "From config", locale: "en", env: "production", debug: true };`,
  "lang/en.json": `{ "hi": "Hello :name" }`,
  "routes/orders/lang.en.json": `{ "title": "Orders" }`,
  "server.ts": `import { bunyad } from "@bunyad/framework";
export const createApplication = bunyad(import.meta, {
  except: ["database", "view", "session", "live", "head", "inertia", "auth", "mail", "queue", "notifications", "broadcasting"],
});`,
  "app/Models/Order.ts": `export default class Order {
  constructor(readonly id: string) {}
  static find(id: string) { return id === "404" ? null : new Order(id); }
}`,
  "app/Services/Clock.ts": `export default class Clock { now() { return "noon"; } }`,
  "routes/a/[id]/ShowController.ts": show("a"),
  "routes/b/[id]/ShowController.ts": show("b"),
  "routes/info/InfoController.ts": `import { app } from "@bunyad/core";
import { trans } from "@bunyad/framework";
import Clock from "@/Services/Clock.ts";
export default class InfoController {
  constructor(private clock: Clock) {}
  handle() { return { name: app().config.get("app.name"), hi: trans("hi", { name: "Ada" }), title: trans("orders.title"), now: this.clock.now() }; }
}`,
  "routes/orders/[order]/OrderController.ts": `import type Order from "../../../app/Models/Order.ts";
export default class OrderController { handle(order: Order) { return { order: order.id, isModel: order.constructor.name !== "String" }; } }`,
  "routes/orders/new/StoreOrderRequest.ts": `import { FormRequest } from "@bunyad/http";
export default class StoreOrderRequest extends FormRequest<{ item: string }> {
  authorize() { return true; }
  rules() { return { item: "required|string" }; }
}`,
  "routes/orders/new/StoreController.ts": `import { Method, type Request } from "@bunyad/http";
import StoreOrderRequest from "./StoreOrderRequest.ts";
@Method("POST")
export default class StoreController { handle(form: StoreOrderRequest) { return form.validated(); } }`,
  "routes/me/MeController.ts": `import type { Request } from "@bunyad/http";
export interface AuthedRequest extends Request {}
export default class MeController { handle(request: AuthedRequest) { return { path: request.path() }; } }`,
};

beforeAll(async () => {
  // Opened through a symlink, as in a `current -> releases/12` deploy.
  real = await mkdtemp(join(tmpdir(), "bunyad-standalone-"));
  await mkdir(join(real, "releases/12"), { recursive: true });
  root = join(real, "current");
  await symlink(join(real, "releases/12"), root, "dir");
  empty = await mkdtemp(join(tmpdir(), "bunyad-empty-"));
  for (const [path, contents] of Object.entries(files)) await Bun.write(join(root, path), contents);
  await mkdir(join(root, "node_modules/@bunyad"), { recursive: true });
  for (const name of ["core", "framework", "http", "router", "auth"]) {
    await symlink(join(repo, "packages", name), join(root, "node_modules/@bunyad", name), "dir");
  }
  await compile({
    root,
    routesEntries: [join(root, "routes")],
    plugins: [],
    bootstrap: { applicationModule: join(root, "server.ts") },
  });
  const built = await Bun.build({
    entrypoints: [join(root, ".build/standalone.ts")],
    outdir: empty,
    target: "bun",
    minify: true,
    external: ["sharp", "mssql"],
  });
  expect(built.success).toBe(true);
  // The source is gone: whatever the app still reads from disk now fails.
  await rm(real, { recursive: true, force: true });

  const env = { ...process.env, NODE_ENV: "production", PORT: "0" } as Record<string, string | undefined>;
  delete env.BUNYAD_COMPILED;
  server = Bun.spawn([process.execPath, join(empty, "standalone.js")], { cwd: empty, env, stdout: "pipe", stderr: "pipe" });
  let output = "";
  for await (const chunk of server.stdout as ReadableStream<Uint8Array>) {
    output += new TextDecoder().decode(chunk);
    const port = /running on \[http:\/\/[^\]]*:(\d+)\]/.exec(output)?.[1];
    if (port) {
      base = `http://127.0.0.1:${port}`;
      break;
    }
  }
  if (!base) throw new Error(`${output}\n${await new Response(server.stderr as ReadableStream).text()}`);
}, 30_000);

afterAll(async () => {
  server?.kill(9);
  await server?.exited;
  await rm(real, { recursive: true, force: true });
  await rm(empty, { recursive: true, force: true });
});

const get = async (path: string, init?: RequestInit) => {
  const response = await fetch(base + path, { ...init, headers: { accept: "application/json", "content-type": "application/json" } });
  return { status: response.status, body: await response.json() };
};

test("config, translations and constructor arguments are in the file", async () => {
  expect(await get("/info")).toEqual({
    status: 200,
    body: { name: "From config", hi: "Hello Ada", title: "Orders", now: "noon" },
  });
});

test("controllers with the same name in two folders are both reachable", async () => {
  expect((await get("/a/1")).body).toEqual({ from: "a", id: "1" });
  expect((await get("/b/2")).body).toEqual({ from: "b", id: "2" });
});

test("models are bound, and a missing one is a 404", async () => {
  expect((await get("/orders/7")).body).toEqual({ order: "7", isModel: true });
  expect((await get("/orders/404")).status).toBe(404);
});

test("form requests validate", async () => {
  expect((await get("/orders/new", { method: "POST", body: "{}" })).status).toBe(422);
  expect(await get("/orders/new", { method: "POST", body: `{"item":"tea"}` })).toMatchObject({ body: { item: "tea" } });
});

test("a type that only ends in Request gets the request", async () => {
  expect((await get("/me")).body).toEqual({ path: expect.stringContaining("me") });
});
