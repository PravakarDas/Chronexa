---
name: chronexa-review
description: Review changes for Chronexa correctness, security and readiness before commit.
disable-model-invocation: true
---
Review git diff and relevant files for $ARGUMENTS. Prioritize broken access control, client isolation, secret leakage, SQL injection, XSS, unsafe attachments, magic link and session abuse, financial rounding, duplicate writes, migrations, and test gaps. Run safe available checks. Report findings by severity with file locations and suggested fixes. Do not edit, commit, push, or deploy unless explicitly requested. Update progress only when asked.
