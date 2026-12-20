// The client portal and the staff application stay apart in the code: no
// portal page or sign-in service loads staff authentication, and the module
// never reads Finance. Behaviour is tested in server/modules/portal/tests
// and test/http/portal.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const sources = (dir: string) =>
  readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .filter(
      (f) =>
        /\.tsx?$/.test(f) && !f.includes(".test.") && !f.startsWith("tests"),
    )
    .map((f) => path.join(dir, f));
/** Files that import a module whose path matches. */
const importing = (files: string[], what: RegExp) =>
  files.filter((f) =>
    [
      ...read(f).matchAll(
        /from\s+["']([^"']+)["']|import\(["']([^"']+)["']\)/g,
      ),
    ].some((m) => what.test(m[1] ?? m[2])),
  );

const PAGES = [...sources("app/portal"), ...sources("features/portal")];
const SIGN_IN = [
  "login-service",
  "session-service",
  "revocation",
  "cookie",
  "http",
  "viewer",
].map((f) => `server/modules/portal/${f}.ts`);

describe("client portal separation", () => {
  it("never loads staff authentication", () => {
    expect(PAGES.length).toBeGreaterThan(8);
    expect(
      importing(
        [...PAGES, ...SIGN_IN],
        /lib\/auth|auth-context|permissions-context|current-actor|action-result|better-auth/,
      ),
    ).toEqual([]);
  });

  it("has no AuthProvider above it, and the staff areas have their own", () => {
    expect(importing(["app/layout.tsx"], /auth-context/)).toEqual([]);
    for (const group of ["(dashboard)", "(auth)", "(errors)"])
      expect(read(`app/${group}/layout.tsx`)).toContain("<AuthProvider>");
  });

  it("never imports Finance", () => {
    expect(
      importing([...PAGES, ...sources("server/modules/portal")], /finance/i),
    ).toEqual([]);
  });

  it("never puts a token in browser storage, and checks every protected page", () => {
    for (const f of PAGES)
      expect(read(f), f).not.toMatch(
        /localStorage|sessionStorage|document\.cookie/,
      );
    expect(read("app/portal/companies/page.tsx")).toContain(
      "requirePortalSession(",
    );
    expect(read("app/portal/[clientId]/page.tsx")).toContain(
      "requirePortalCompany(",
    );
  });
});
