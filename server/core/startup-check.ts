// Node.js-only startup check, loaded by instrumentation.ts when the server
// starts (never during `next build`). Refuses to start with an unsafe
// deployment configuration instead of serving requests with unknown client
// IPs or non-Secure cookies. See docs/SECURITY.md.
import { signInRule } from "@/lib/auth-rate-limit";
import { assertMailReady } from "./mail/config";
import { checkDeploymentConfig } from "./trusted-proxy";

export function runStartupCheck(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const { mode, proxies } = checkDeploymentConfig(env);
    signInRule(env);
    // SMTP settings, the dev loopback rule and INVITATION_TTL_HOURS.
    assertMailReady(env);
    if (env.NODE_ENV === "production") {
      if (!env.DATABASE_URL) throw new Error("DATABASE_URL must be set.");
      // Never printed; only its presence and length are checked.
      if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
        throw new Error(
          "BETTER_AUTH_SECRET must be set to at least 32 characters (openssl rand -base64 32).",
        );
      }
    }
    console.info(
      mode === "proxy"
        ? `[chronexa] Trusted reverse proxies: ${proxies.map((p) => p.text).join(", ")}`
        : "[chronexa] No trusted reverse proxy: forwarded IP headers are ignored.",
    );
  } catch (error) {
    console.error(
      `[chronexa] Refusing to start: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
