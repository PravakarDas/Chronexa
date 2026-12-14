// Shared guard for development-only scripts: refuse production and any
// non-loopback database.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function assertLocalDevelopmentDatabase(
  databaseUrl: string | undefined,
): string {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to run: NODE_ENV is production.");
  }
  if (!databaseUrl) throw new Error("DATABASE_URL is not set.");
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      "Refusing to run: DATABASE_URL does not point to a local database.",
    );
  }
  return databaseUrl;
}
