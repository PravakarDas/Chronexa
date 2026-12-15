// Minimal in-process SMTP sink for the HTTP tests: accepts every message on
// 127.0.0.1 and keeps it in memory. Plain SMTP, no AUTH or STARTTLS; enough
// for Nodemailer. Never forwards anything.
import net from "node:net";

export const HTTP_TEST_SMTP_PORT = Number(
  process.env.HTTP_TEST_SMTP_PORT ?? 3125,
);

export interface CapturedMail {
  to: string[];
  raw: string;
}

function decodeQuotedPrintable(s: string): string {
  return s
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_m, h: string) =>
      String.fromCharCode(parseInt(h, 16)),
    );
}

/** Readable text of a captured message (quoted-printable and base64 parts decoded). */
export function mailText(m: CapturedMail): string {
  const parts = [decodeQuotedPrintable(m.raw)];
  for (const block of m.raw.split(/\r?\n\r?\n/)) {
    const compact = block.replace(/\s+/g, "");
    if (compact.length > 40 && /^[A-Za-z0-9+/=]+$/.test(compact)) {
      parts.push(Buffer.from(compact, "base64").toString("utf8"));
    }
  }
  return parts.join("\n");
}

export async function startSmtpSink(port = HTTP_TEST_SMTP_PORT) {
  const messages: CapturedMail[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let to: string[] = [];
    socket.write("220 chronexa-test-sink ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          messages.push({ to, raw: buffer.slice(0, end) });
          buffer = buffer.slice(end + 5);
          inData = false;
          to = [];
          socket.write("250 OK queued\r\n");
          continue;
        }
        const eol = buffer.indexOf("\r\n");
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO")
          socket.write("250-chronexa-test-sink\r\n250 8BITMIME\r\n");
        else if (cmd === "HELO") socket.write("250 chronexa-test-sink\r\n");
        else if (cmd === "MAIL") socket.write("250 OK\r\n");
        else if (cmd === "RCPT") {
          const m = /<([^>]+)>/.exec(line);
          if (m) to.push(m[1]);
          socket.write("250 OK\r\n");
        } else if (cmd === "DATA") {
          inData = true;
          socket.write("354 End with <CRLF>.<CRLF>\r\n");
        } else if (cmd === "RSET") {
          to = [];
          socket.write("250 OK\r\n");
        } else if (cmd === "QUIT") {
          socket.end("221 Bye\r\n");
          return;
        } else socket.write("250 OK\r\n");
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    messages,
    async waitFor(predicate: (m: CapturedMail) => boolean, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = messages.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("No matching email arrived at the SMTP sink.");
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
