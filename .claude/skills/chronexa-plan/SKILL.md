---
name: chronexa-plan
description: Plan a Chronexa phase or module based on project requirements and repository state.
disable-model-invocation: true
---

Read AGENTS.md and docs/\*.md. Inspect current code, git status, scripts, dependencies and relevant schema. For $ARGUMENTS, propose the smallest implementation plan with affected files, migration, permission/scopes, API/MCP surface, tests, dependencies and acceptance criteria. State unresolved financial/security/product decisions. Do not edit files or install packages. List the verification commands the user will run; per `.claude/skills/manual-verification-only/SKILL.md`, Claude does not run them. Wait for approval before implementation.
