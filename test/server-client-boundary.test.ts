// Server Components may render components from a "use client" module, but
// every other export of such a module (a function, a constant) is only a
// client reference on the server: calling or reading it there fails the
// whole render with HTTP 500 in a production build, while typecheck and
// unit tests still pass. Regression for the task detail page
// (taskReadOnlyReason, 2026-12-18).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

const isClientModule = (file: string) =>
  /^\s*["']use client["']/.test(readFileSync(file, "utf8"));

function resolveAlias(spec: string): string | null {
  for (const ext of [".tsx", ".ts", "/index.tsx", "/index.ts"]) {
    const file = path.join(root, spec + ext);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Value imports from "use client" modules that are not components. */
function clientValueImports(file: string): string[] {
  const src = readFileSync(file, "utf8");
  if (isClientModule(file)) return [];
  const found: string[] = [];
  const re = /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']@\/([^"']+)["']/g;
  for (const m of src.matchAll(re)) {
    if (m[1]) continue; // import type { … }
    const target = resolveAlias(m[3]);
    if (!target || !isClientModule(target)) continue;
    for (const raw of m[2].split(",")) {
      const name = raw.trim();
      if (!name || name.startsWith("type ")) continue;
      const local = name.split(/\s+as\s+/)[0];
      // Components are PascalCase; anything else (camelCase functions,
      // UPPER_CASE constants) cannot be used on the server.
      if (!/^[A-Z][A-Za-z0-9]*$/.test(local) || /^[A-Z0-9_]+$/.test(local)) {
        found.push(`${path.relative(root, file)}: ${local} from @/${m[3]}`);
      }
    }
  }
  return found;
}

describe("server / client component boundary", () => {
  it('no Server Component under app/ uses a non-component export of a "use client" module', () => {
    const offending = walk(path.join(root, "app"))
      .filter((f) => f.endsWith(".tsx"))
      .flatMap(clientValueImports);
    expect(offending).toEqual([]);
  });

  it("the task detail page takes taskReadOnlyReason from a plain module", () => {
    const page = path.join(root, "app/(dashboard)/tasks/[taskId]/page.tsx");
    expect(clientValueImports(page)).toEqual([]);
    expect(
      isClientModule(path.join(root, "features/tasks/lib/read-only.ts")),
    ).toBe(false);
  });

  it("no loading.tsx under the dashboard: refusals are decided before anything is streamed", () => {
    const loading = walk(path.join(root, "app"))
      .filter((f) => path.basename(f) === "loading.tsx")
      .map((f) => path.relative(root, f));
    expect(loading).toEqual([]);
  });

  it("timesheet pages use only components from client modules", () => {
    const pages = walk(path.join(root, "app/(dashboard)/timesheets")).filter(
      (f) => f.endsWith(".tsx"),
    );
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.flatMap(clientValueImports)).toEqual([]);
    for (const lib of ["time.ts", "labels.ts", "rows.ts"]) {
      expect(
        isClientModule(path.join(root, "features/timesheets/lib", lib)),
        lib,
      ).toBe(false);
    }
  });

  it("finance pages use only components from client modules", () => {
    const pages = walk(path.join(root, "app/(dashboard)/finance")).filter((f) =>
      f.endsWith(".tsx"),
    );
    expect(pages.length).toBeGreaterThan(0);
    const tabs = [
      "project-finance-tab",
      "task-finance-tab",
      "finance-widget",
      "transactions-table",
      "finance-activity",
      "figures",
    ].map((n) => path.join(root, `features/finance/components/${n}.tsx`));
    expect([...pages, ...tabs].flatMap(clientValueImports)).toEqual([]);
    for (const file of [
      ...tabs,
      path.join(root, "features/finance/lib/labels.ts"),
      path.join(root, "features/finance/lib/params.ts"),
    ]) {
      expect(isClientModule(file), file).toBe(false);
    }
  });

  it("tag pages use only components from client modules", () => {
    const pages = walk(path.join(root, "app/(dashboard)/tags")).filter((f) =>
      f.endsWith(".tsx"),
    );
    expect(pages.length).toBeGreaterThan(0);
    const shared = [
      "components/tags-tab.tsx",
      "components/tags-table.tsx",
      "components/tags-nav.tsx",
      "components/tag-widgets.tsx",
      "components/tag-activity.tsx",
      "lib/labels.ts",
    ].map((n) => path.join(root, "features/tags", n));
    expect([...pages, ...shared].flatMap(clientValueImports)).toEqual([]);
    for (const file of shared) expect(isClientModule(file), file).toBe(false);
  });
});
