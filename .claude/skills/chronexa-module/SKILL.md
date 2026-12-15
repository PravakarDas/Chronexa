---
name: chronexa-module
description: Implement one approved Chronexa business module or phase.
disable-model-invocation: true
---

Implement only the approved scope in $ARGUMENTS. Read AGENTS.md and relevant docs. Inspect existing conventions; add migrations, validation, central authorization and services first; UI and API/MCP use those services. Audit changes and redact sensitive fields. Write unit, integration and permission tests, including denied paths. Do not run checks yourself: follow `.claude/skills/manual-verification-only/SKILL.md`, give the exact commands and mark verification NOT RUN until the user reports results. Update docs/PROGRESS.md and affected specifications. Do not push or deploy; do not use real emails or customer data. Stop for material unresolved business rules.
