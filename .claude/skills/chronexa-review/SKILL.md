---
name: chronexa-review
description: Review changes for Chronexa correctness, security and readiness before commit.
disable-model-invocation: true
---

Review git diff and relevant files for $ARGUMENTS. Prioritize broken access control, client isolation, secret leakage, SQL injection, XSS, unsafe attachments, magic link and session abuse, financial rounding, duplicate writes, migrations, and test gaps. Do not run lint, tests, builds, audits or database commands: follow `.claude/skills/manual-verification-only/SKILL.md` and list the commands the user should run; read-only git commands are allowed. Report findings by severity with file locations and suggested fixes. Do not edit, commit, push, or deploy unless explicitly requested. Update progress only when asked.
