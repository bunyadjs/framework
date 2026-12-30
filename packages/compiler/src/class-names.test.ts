/**
 * Builds a small app the way a deploy does (compile, then minify) and checks
 * that what it would store is what the source says.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, type ManifestV1 } from "./index.ts";

const repo = resolve(import.meta.dir, "../../..");
let root: string;
let manifest: ManifestV1;

const files: Record<string, string> = {
  "package.json": `{ "type": "module" }`,
  "tsconfig.json": `{ "compilerOptions": { "experimentalDecorators": true } }`,
  "routes/web.ts": "export default function () {}\n",
  "server.ts": `export async function createApplication() { return {}; }\n`,
  "app/Jobs/SendInvoice.ts": `import { Job } from "@bunyad/queue";
export default class SendInvoice extends Job { async handle() {} }
export class SendReminder extends Job { static jobName = "invoices.remind"; async handle() {} }`,
  "app/Jobs/Broken.test.ts": `throw new Error("tests are not part of the app");`,
  "app/Mail/WelcomeMail.ts": `import { Mailable } from "@bunyad/mail";
export default class WelcomeMail extends Mailable {
  envelope() { return { to: "a@example.com", subject: "Hi" }; }
  content() { return { text: "Hi" }; }
}`,
  "app/Notifications/InvoicePaid.ts": `import { Notification } from "@bunyad/notifications";
export default class InvoicePaid extends Notification {
  via() { return ["database"] as never; }
  toDatabase() { return { ok: true }; }
}`,
  "app/Events/OrderShipped.ts": `import { ShouldBroadcast } from "@bunyad/broadcasting";
export default class OrderShipped extends ShouldBroadcast { broadcastOn() { return "orders"; } }`,
  "app/Events/QuietSecretEvent.ts": `export default class QuietSecretEvent {}`,
  "app/Models/Invoice.ts": `import { HasUuids, Model } from "@bunyad/orm";
@HasUuids()
export default class Invoice extends Model { static table = "invoices"; }`,
  "main.ts": `import { applyClassNames } from "./.build/class-names.ts";
import SendInvoice, { SendReminder } from "./app/Jobs/SendInvoice.ts";
import WelcomeMail from "./app/Mail/WelcomeMail.ts";
import InvoicePaid from "./app/Notifications/InvoicePaid.ts";
import OrderShipped from "./app/Events/OrderShipped.ts";
import Invoice from "./app/Models/Invoice.ts";
import { jobNameOf } from "@bunyad/queue";
import { getPreloadedDiscovery } from "@bunyad/framework";
import { MemoryDatabaseNotificationRepository, NotificationSender } from "@bunyad/notifications";
import { morphMap } from "@bunyad/orm";
if (process.env.STAMP === "1") applyClassNames();
const database = new MemoryDatabaseNotificationRepository();
await new NotificationSender({ database }).send({ id: 1, notificationType: "User" }, new InvoicePaid());
console.log(JSON.stringify({
  classNames: [SendInvoice.name, WelcomeMail.name, Invoice.name],
  stored: {
    job: jobNameOf(SendInvoice),
    chosen: jobNameOf(SendReminder),
    mail: new WelcomeMail().toQueuePayload().name,
    notification: (await database.forNotifiable("User", 1))[0]!.type,
    broadcast: new OrderShipped().broadcastAs(),
    morph: Object.keys(morphMap()),
  },
  jobs: getPreloadedDiscovery()?.jobs?.length ?? 0,
}));`,
};

const expected = {
  job: "SendInvoice",
  chosen: "invoices.remind",
  mail: "WelcomeMail",
  notification: "InvoicePaid",
  broadcast: "OrderShipped",
  morph: ["Invoice"],
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bunyad-class-names-"));
  for (const [path, contents] of Object.entries(files)) await Bun.write(join(root, path), contents);
  await mkdir(join(root, "node_modules/@bunyad"), { recursive: true });
  for (const name of ["broadcasting", "framework", "mail", "notifications", "orm", "queue"]) {
    await symlink(join(repo, "packages", name), join(root, "node_modules/@bunyad", name), "dir");
  }
  manifest = await compile({
    root,
    routesEntries: [join(root, "routes/web.ts")],
    plugins: [],
    bootstrap: { applicationModule: join(root, "server.ts") },
  });
});

afterAll(() => rm(root, { recursive: true, force: true }));

async function runMinified(stamp: boolean) {
  const out = join(root, `dist-${stamp}`);
  const built = await Bun.build({
    entrypoints: [join(root, "main.ts")],
    outdir: out,
    target: "bun",
    minify: true,
    packages: "external",
  });
  expect(built.success).toBe(true);
  const proc = Bun.spawn([process.execPath, join(out, "main.js")], {
    cwd: root,
    env: { ...process.env, STAMP: stamp ? "1" : "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(stderr);
  return { result: JSON.parse(stdout.trim().split("\n").at(-1)!), code: await Bun.file(join(out, "main.js")).text() };
}

test("a minified build stores the names from the source", async () => {
  const { result, code } = await runMinified(true);
  expect(result.classNames).not.toContain("SendInvoice");
  expect(result.stored).toEqual(expected);
  expect(result.jobs).toBe(2);
  // Names that are never stored are left out of the build.
  expect(code).not.toContain("QuietSecretEvent");
});

test("without the recorded names the same build stores other ones", async () => {
  const { result } = await runMinified(false);
  expect(result.stored.job).not.toBe("SendInvoice");
  expect(result.stored.chosen).toBe("invoices.remind");
});

test("every generated entry applies the names before the app boots", async () => {
  expect(manifest.modules["class-names"]).toBe("./class-names.ts");
  for (const entry of ["server", "queue-worker", "schedule-worker", "standalone"]) {
    const source = await Bun.file(join(root, `.build/${entry}.ts`)).text();
    const applied = source.indexOf("applyClassNames();");
    expect(applied).toBeGreaterThan(source.indexOf("import { createApplication }"));
    expect(applied).toBeLessThan(source.indexOf("await createApplication("));
  }
});
