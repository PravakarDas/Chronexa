// Starts the production build (`next start`) against chronexa_test for the
// HTTP tests. Used by global-setup.ts and by tests that need a second server
// process (for example, rate limits surviving a restart).
import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { HTTP_TEST_SMTP_PORT } from "./smtp-sink";

export const HTTP_TEST_HOST = "127.0.0.1";
/**
 * The HTTP tests run the app as it runs in production: behind a trusted
 * reverse proxy. The test client plays that proxy and sends X-Forwarded-For.
 */
export const HTTP_TEST_TRUSTED_PROXIES = "127.0.0.1";

export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HTTP_TEST_HOST, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitForServer(
  base: string,
  server: ChildProcess,
  log: () => string,
) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null)
      throw new Error(`Test server exited early:\n${log()}`);
    try {
      const r = await fetch(`${base}/sign-in`, { redirect: "manual" });
      if (r.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Test server did not start within 60s:\n${log()}`);
}

export interface TestServer {
  base: string;
  log: () => string;
  stop: () => Promise<void>;
}

/** Starts `next start` on the given port with DATABASE_URL set to testUrl. */
export async function startTestServer(
  port: number,
  testUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<TestServer> {
  if (await portInUse(port)) {
    throw new Error(
      `Port ${port} is already in use. Stop that process or set HTTP_TEST_PORT; ` +
        "the tests must not run against a server that may use another database.",
    );
  }
  const root = process.cwd();
  const base = `http://${HTTP_TEST_HOST}:${port}`;
  const output: string[] = [];
  const server = spawn(
    path.join(root, "node_modules", ".bin", "next"),
    ["start", "-p", String(port), "-H", HTTP_TEST_HOST],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: testUrl,
        BETTER_AUTH_URL: base,
        TRUSTED_PROXY_IPS: HTTP_TEST_TRUSTED_PROXIES,
        // The policy under test is the default one.
        AUTH_SIGN_IN_MAX_ATTEMPTS: "",
        AUTH_SIGN_IN_WINDOW_SECONDS: "",
        // Mail goes to the in-process sink (test/http/smtp-sink.ts) on
        // loopback; nothing is ever delivered. Overrides any SMTP_* from .env.
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(HTTP_TEST_SMTP_PORT),
        SMTP_SECURE: "false",
        SMTP_REQUIRE_TLS: "false",
        SMTP_USER: "",
        SMTP_PASSWORD: "",
        MAIL_FROM: "Chronexa Test <no-reply@example.test>",
        INVITATION_TTL_HOURS: "",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const keep = (chunk: Buffer) => {
    output.push(chunk.toString());
    if (output.length > 200) output.shift();
  };
  server.stdout?.on("data", keep);
  server.stderr?.on("data", keep);
  const log = () => output.join("");

  const stop = async () => {
    if (server.exitCode !== null) return;
    const exited = new Promise((r) => server.once("exit", r));
    server.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (server.exitCode === null) server.kill("SIGKILL");
  };

  try {
    await waitForServer(base, server, log);
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, log, stop };
}
