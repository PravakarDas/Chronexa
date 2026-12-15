// In-memory outbox for tests: no SMTP connection is ever made.
import { afterEach, beforeEach } from "vitest";
import {
  type MailMessage,
  setMailTransportForTests,
} from "@/server/core/mail/send";

export interface Outbox {
  messages: MailMessage[];
  /** Make the next sends fail (simulates an SMTP outage). */
  failing: boolean;
  last(): MailMessage;
  /** The token from the last message's link fragment. */
  lastToken(): string;
}

export function tokenFrom(message: MailMessage): string {
  const m = /#token=([A-Za-z0-9_-]+)/.exec(message.text);
  if (!m) throw new Error("no token link in message");
  return m[1];
}

export function installOutbox(): Outbox {
  const box: Outbox = {
    messages: [],
    failing: false,
    last() {
      const m = box.messages.at(-1);
      if (!m) throw new Error("outbox is empty");
      return m;
    },
    lastToken() {
      return tokenFrom(box.last());
    },
  };
  beforeEach(() => {
    box.messages.length = 0;
    box.failing = false;
    process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
    setMailTransportForTests({
      async send(m) {
        if (box.failing) throw new Error("smtp down");
        box.messages.push(m);
      },
    });
  });
  afterEach(() => setMailTransportForTests(null));
  return box;
}
