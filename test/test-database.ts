// Safety checks for the test database. Destructive test setup and cleanup
// only ever run against a local database named exactly "chronexa_test".
import { config } from "dotenv";

export const TEST_DATABASE_NAME = "chronexa_test";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function loadEnv(): void {
  config({ quiet: true });
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ""));
}

/** Returns DATABASE_URL_TEST after verifying it is safe to wipe. */
export function requireTestDatabaseUrl(): string {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to run tests with NODE_ENV=production.");
  }
  const raw = process.env.DATABASE_URL_TEST;
  if (!raw) {
    throw new Error(
      "DATABASE_URL_TEST is not set. Point it at a local database named chronexa_test.",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL_TEST is not a valid URL.");
  }
  if (databaseName(url) !== TEST_DATABASE_NAME) {
    throw new Error(
      `Refusing to run: DATABASE_URL_TEST must name the database "${TEST_DATABASE_NAME}".`,
    );
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      "Refusing to run: DATABASE_URL_TEST is not a local database.",
    );
  }
  const dev = process.env.DATABASE_URL;
  if (dev) {
    try {
      const devUrl = new URL(dev);
      if (
        databaseName(devUrl) === databaseName(url) &&
        devUrl.hostname === url.hostname &&
        devUrl.port === url.port
      ) {
        throw new Error(
          "Refusing to run: DATABASE_URL_TEST equals DATABASE_URL.",
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Refusing"))
        throw error;
    }
  }
  return raw;
}

/** Second line of defence: ask the server which database we are on. */
export async function assertConnectedToTestDatabase(
  query: (sql: string) => Promise<{ rows: { name: string }[] }>,
): Promise<void> {
  const { rows } = await query("select current_database() as name");
  if (rows[0]?.name !== TEST_DATABASE_NAME) {
    throw new Error(
      `Refusing destructive test operation on database "${rows[0]?.name}".`,
    );
  }
}
