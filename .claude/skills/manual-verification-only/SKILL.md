---
name: manual-verification-only
description: Mandatory for every Chronexa development task. Claude writes code, tests and migrations but never runs builds, tests, lint, typecheck, audits, smoke tests or database-changing commands; the user runs all verification manually and reports results.
---

# Manual verification only (mandatory, permanent)

This rule applies to **every** Chronexa development task: planning, implementation, review and fixes. It takes precedence over any instruction in `AGENTS.md`, other skills (`/chronexa-module`, `/chronexa-review`, …) or older docs that says to "run available checks", "run tests" or "verify". In those places, write the checks and hand them to the user instead.

The user runs all builds and tests manually on their Linux Mint machine.

## 1. Never execute verification or build commands

Unless the user explicitly asks you to run one specific command, never execute, directly or indirectly (scripts, hooks, background processes, subagents, browser tools or any other tool):

- `pnpm test`, `pnpm test:http`, `pnpm test:watch`
- `pnpm lint`, `pnpm typecheck`, `pnpm build`
- `pnpm audit`, `pnpm audit --prod`
- `npm test`, `npm run build`, `npx vitest`, `npx playwright`
- `eslint`, `tsc`, `prettier --check`, `next build`
- Docker image builds (`docker build`, `docker compose build`, buildx)
- Browser automation tests, headless Chrome checks, HTTP smoke tests (`curl` against a running app)
- Any other automated testing, validation or build command.

Permission given for one command covers that command once, not the category.

## 2. Never change a database

Unless the user explicitly approves the specific operation, never execute:

- `pnpm db:migrate`, `pnpm db:push`, `pnpm db:seed`, `pnpm access:bootstrap`
- database reset or drop commands, volume removal
- destructive SQL or any statement that modifies the development, test or production database.

You may write migration files (including with `pnpm db:generate` only if the user approves it; otherwise write SQL and the snapshot by hand) and give migration instructions.

## 3. Allowed

- Read and inspect source files, existing tests, configuration and docs.
- Create and modify source files, tests (unit, integration, HTTP, security), test configuration, migration files and documentation.
- Read-only Git commands: `git status`, `git diff`, `git log`, `git show`.
- Manual code review and bug-finding by inspection.

You must still write complete test coverage for new functionality, including denied and edge paths.

## 4. Report after implementation

End every implementation with a report containing:

1. Features implemented.
2. Files created and modified.
3. Database migration details (file, what it does, whether it is applied where).
4. Test files written (and what each covers).
5. Exact commands the user must run, in order.
6. Expected results (test counts where known, clean lint/typecheck/build).
7. Manual browser testing instructions.
8. Known issues or unverified areas.

Mark every verification item as:

**NOT RUN — Awaiting manual execution by the user.**

Never claim tests, lint, typecheck, audit or build passed unless the user supplied the actual output. In `docs/PROGRESS.md` record verification as "not run" until the user reports results; then record their results as reported by the user.

## 5. When the user reports results

1. Inspect the failure output they supplied.
2. Identify the root cause by reading the code.
3. Fix the source code.
4. Update tests if required.
5. Give the exact commands to run again.

Do not run those commands yourself. Stop and wait for the next results.
