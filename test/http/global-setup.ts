// Starts `next start` against chronexa_test for the HTTP security tests.
// Safety: the test database URL is verified (name exactly chronexa_test,
// local host, different from DATABASE_URL) before anything is dropped, and
// the server process gets DATABASE_URL set to that URL explicitly. The tests
// then prove the server is on the test database by signing in as a synthetic
// user that exists only there.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { prepareTestDatabase } from "../global-setup";
import { loadEnv, requireTestDatabaseUrl } from "../test-database";

const HOST = "127.0.0.1";

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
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

export default async function setup() {
  loadEnv();
  const testUrl = requireTestDatabaseUrl();

  const root = process.cwd();
  if (!existsSync(path.join(root, ".next", "BUILD_ID"))) {
    throw new Error(
      "No production build found. Run `pnpm test:http`, which builds first.",
    );
  }
  const port = Number(process.env.HTTP_TEST_PORT ?? 3100);
  if (await portInUse(port)) {
    throw new Error(
      `Port ${port} is already in use. Stop that process or set HTTP_TEST_PORT; ` +
        "the tests must not run against a server that may use another database.",
    );
  }

  await prepareTestDatabase();

  const base = `http://${HOST}:${port}`;
  const output: string[] = [];
  const server = spawn(
    path.join(root, "node_modules", ".bin", "next"),
    ["start", "-p", String(port), "-H", HOST],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: testUrl,
        BETTER_AUTH_URL: base,
        // Audit IPs are not trusted from headers in tests.
        TRUSTED_PROXY_HOPS: "",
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

  try {
    await waitForServer(base, server, () => output.join(""));
  } catch (error) {
    server.kill("SIGTERM");
    throw error;
  }
  process.env.HTTP_TEST_BASE_URL = base;

  return async () => {
    if (server.exitCode === null) {
      const exited = new Promise((r) => server.once("exit", r));
      server.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
  };
}
