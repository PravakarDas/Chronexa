# Chronexa engineering rules

- Single-company, self-hosted internal PSA. Next.js App Router, TypeScript, React, shadcn/ui, Tailwind, PostgreSQL, Drizzle, Better Auth. Retain upstream license and provenance. Prefer permissive MIT/Apache-2.0 dependencies; verify transitive licenses. Keep lockfile.
- Use a modular monolith; use shared service layer for web UI, REST API and MCP. Never bypass it from API or MCP. Deny by default; check authenticated actor, module status, action, record scope and sensitive fields server-side. Hide forbidden fields in responses, exports, logs and search, not only UI. Client accounts must not reach staff routes; enforce company membership on every read and attachment download. One role per employee; protected super admin; no self-escalation.
- Use migrations, transactions, database constraints, validated input and pagination. Money uses exact decimals or integer minor units, never float. Store historical fee, FX, salary and commission snapshots. Time uses integer minutes; timestamps UTC with explicit display timezone. Avoid double-counting rollups and commission retries.
- No actual customer data or secrets in Git, prompts, test fixtures, logs or build args. No plaintext credentials. Use local mail capture until live delivery approved. Redact sensitive audit values. Rate-limit auth. Protect magic links and revoke sessions on access removal. Test cross-company and field-level access.
- UI: plain professional black/white shadcn, dark mode optional; keyboard accessibility; consistent forms, tables, empty/loading/error states. Avoid unrelated rewrites.
- Before changes: inspect, plan, state assumptions and acceptance tests. After changes: write the tests, then give the user the exact lint, typecheck, unit/integration, HTTP and build commands to run; do not run them, or any migration, seed or database-changing command, yourself unless the user explicitly asks for that specific command (`.claude/skills/manual-verification-only/SKILL.md`). Report gaps, and record only the results the user reports. Add missing test scripts when approved. Never claim checks passed unless the user supplied the results. No destructive reset, database volume removal, force push, or blanket tool permissions. Commit small reviewed changes only.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
