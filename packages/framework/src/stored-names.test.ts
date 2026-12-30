/** Every place that stores or sends a class name takes the stable one. */
import { expect, test } from "bun:test";
import { classNameOf, stampClassName } from "@bunyad/contracts";
import { ShouldBroadcast } from "@bunyad/broadcasting";
import { scopeKey } from "@bunyad/features";
import { Mail, Mailable, registerMailable, setMailer, setMailQueue } from "@bunyad/mail";
import {
  clearNotificationRegistry,
  MemoryDatabaseNotificationRepository,
  Notification,
  NotificationSender,
  registerNotification,
} from "@bunyad/notifications";
import { HasPermissions } from "@bunyad/permissions";
import { Job, QueueManager } from "@bunyad/queue";
import { getPreloadedDiscovery, setPreloadedDiscovery, setPreloadedJobs } from "./discovery.ts";

test("mailables are queued and found under storedName", async () => {
  class a extends Mailable {
    static override storedName = "mail.welcome";
    override shouldQueue = true;
    envelope() {
      return { to: "a@example.com", subject: "Hi" };
    }
    content() {
      return { text: "Hi" };
    }
  }
  registerMailable(a);
  const sent: string[] = [];
  const pushed: unknown[] = [];
  let handle: (data: unknown) => unknown = () => {};
  setMailer({ async send(message) { sent.push(message.subject); } });
  setMailQueue({
    async push(_name, data) { pushed.push(data); return "1"; },
    register(_name, handler) { handle = handler; },
  });
  await Mail.queue(new a());
  expect(pushed).toMatchObject([{ kind: "mailable", name: "mail.welcome" }]);
  // Revived from the stored payload (sent directly: the class also asks to be queued).
  const Revived = Object.assign(JSON.parse(JSON.stringify(pushed[0])), { props: { shouldQueue: false } });
  await handle(Revived);
  expect(sent).toEqual(["Hi"]);
});

test("a queued notification written by one build is delivered by the next", async () => {
  const build = (bundledName: string) => {
    const Paid = class extends Notification {
      override shouldQueue = true;
      override via() {
        return ["database"] as never;
      }
      override toDatabase() {
        return { ok: true };
      }
    };
    Object.defineProperty(Paid, "name", { value: bundledName });
    stampClassName(Paid, "InvoicePaid");
    clearNotificationRegistry();
    registerNotification(Paid as never);
    return Paid;
  };
  const queue = new QueueManager({ connection: "memory" });
  const database = new MemoryDatabaseNotificationRepository();

  const First = build("umt");
  await new NotificationSender({ queue, database }).send({ id: 1, notificationType: "User" }, new First());
  build("pmt");
  await queue.work();

  const rows = await database.forNotifiable("User", 1);
  expect(rows.map((row) => row.type)).toEqual(["InvoicePaid"]);
  clearNotificationRegistry();
});

test("broadcast events, permission subjects and feature scopes use the stable name", () => {
  class b extends ShouldBroadcast {
    broadcastOn() {
      return "orders";
    }
  }
  stampClassName(b, "OrderShipped");
  expect(new b().broadcastAs()).toBe("OrderShipped");

  @HasPermissions()
  class c {
    id = 5;
  }
  stampClassName(c, "Account");
  const user = new c() as c & { permissionSubject(): { type: string; id: unknown } };
  expect(user.permissionSubject().type).toBe("account");
  expect(scopeKey(user)).toBe("Account|5");
  expect(scopeKey({ id: 9 })).toBe("Object|9");
});

test("a nameless class is refused instead of stored under an empty name", () => {
  const Nameless = (() => class { id = 1; })();
  expect(() => scopeKey(new Nameless())).toThrow("storedName");
});

test("setPreloadedJobs() keeps the other discoveries", () => {
  class Send extends Job {
    async handle() {}
  }
  const before = getPreloadedDiscovery();
  try {
    setPreloadedDiscovery({ mailables: [] });
    setPreloadedJobs([Send]);
    expect(getPreloadedDiscovery()).toEqual({ mailables: [], jobs: [Send] });
    expect(classNameOf(Send)).toBe("Send");
  } finally {
    setPreloadedDiscovery(before ?? {});
  }
});
