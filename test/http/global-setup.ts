// Starts `next start` against chronexa_test for the HTTP security tests.
// Safety: the test database URL is verified (name exactly chronexa_test,
// local host, different from DATABASE_URL) before anything is dropped, and
// the server process gets DATABASE_URL set to that URL explicitly. The tests
// then prove the server is on the test database by signing in as a synthetic
// user that exists only there.
import { existsSync } from "node:fs";
import path from "node:path";
import { prepareTestDatabase } from "../global-setup";
import { loadEnv, requireTestDatabaseUrl } from "../test-database";
import { portInUse, startTestServer } from "./server";

export default async function setup() {
  loadEnv();
  const testUrl = requireTestDatabaseUrl();

  if (!existsSync(path.join(process.cwd(), ".next", "BUILD_ID"))) {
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

  const server = await startTestServer(port, testUrl);
  process.env.HTTP_TEST_BASE_URL = server.base;

  return server.stop;
}
