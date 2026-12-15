// The single entry point for outgoing email. Message bodies may contain
// single-use links, so nothing here ever logs a message, a recipient or a
// transport error message: failures are logged by error code only.
import "server-only";
import nodemailer from "nodemailer";
import { smtpConfig } from "./config";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendResult = { ok: true } | { ok: false; reason: SendFailure };
export type SendFailure = "not_configured" | "invalid_config" | "send_failed";

/** Replaceable transport (tests install an in-memory outbox). */
export interface MailTransport {
  send(message: MailMessage & { from: string }): Promise<void>;
}

let override: MailTransport | null = null;

/** For tests only: route all mail to `transport` (null restores SMTP). */
export function setMailTransportForTests(transport: MailTransport | null) {
  override = transport;
}

function smtpTransport():
  | { transport: MailTransport; from: string }
  | SendFailure {
  let cfg;
  try {
    cfg = smtpConfig();
  } catch {
    return "invalid_config";
  }
  if (!cfg) return "not_configured";
  const t = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTls,
    auth: cfg.user ? { user: cfg.user, pass: cfg.password } : undefined,
    // Never write message content or credentials to the console.
    logger: false,
    debug: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return {
    from: cfg.from,
    transport: {
      async send(m) {
        await t.sendMail({
          from: m.from,
          to: m.to,
          subject: m.subject,
          text: m.text,
          html: m.html,
        });
      },
    },
  };
}

export async function sendMail(message: MailMessage): Promise<SendResult> {
  if (override) {
    try {
      await override.send({ ...message, from: "Chronexa <test@example.test>" });
      return { ok: true };
    } catch {
      return { ok: false, reason: "send_failed" };
    }
  }
  const resolved = smtpTransport();
  if (typeof resolved === "string") {
    console.error(`[mail] Not sent: ${resolved}`);
    return { ok: false, reason: resolved };
  }
  try {
    await resolved.transport.send({ ...message, from: resolved.from });
    return { ok: true };
  } catch (e) {
    const code =
      (e as { code?: unknown })?.code ??
      (e as { responseCode?: unknown })?.responseCode ??
      "unknown";
    console.error(`[mail] Send failed (code ${String(code).slice(0, 40)})`);
    return { ok: false, reason: "send_failed" };
  }
}
