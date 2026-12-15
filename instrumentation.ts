// Runs once when the Next.js server starts (not during `next build`).
// The deployment check itself lives in a Node.js-only module.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { runStartupCheck } = await import("./server/core/startup-check");
    runStartupCheck();
  }
}
