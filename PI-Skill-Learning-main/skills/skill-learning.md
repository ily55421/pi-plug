---
name: skill-learning
description: After a non-trivial workflow, user correction, or /learn, save a detailed skill with skill_manage.
---

# Skill learning

Save reusable procedures into the active skill root — `~/.agents/skills/<name>/SKILL.md` (global scope) or `<project>/.agents/skills/<name>/SKILL.md` (project scope) — so Settings → Skills and later sessions can load them. `scope=auto` (default) resolves each skill to the root where it actually lives: this turn's loaded file, the project root found by walking up to `.agents/skills` or `.git`, the config root, then the global root.

Thin 10-line recaps are rejected. Match Hermes-quality authoring.

## When to Use

- You just solved something that took several tool calls, a workaround, or a user correction.
- The user ran `/learn`.
- A learned skill you used is missing a step.

Do not use for one-off Q&A, unresolved failures, or "this tool is broken" notes.

## How

1. If `skill_manage` is not in the current tool list, activate it with ToolSearch.
2. Prefer **patch** on an existing managed skill. Loading it with the Skill tool or reading its `SKILL.md` satisfies read-before-write. If the skill was hand-written and never adopted, the call returns `code=NOT_MANAGED` with the next step — run `action=adopt name=<name>` first, or repeat the patch with `adopt: true`.
3. Otherwise **create** a class-level name (`deploy-staging`, not `fix-issue-12`).
4. Author the full SKILL.md:

```markdown
---
name: example-name
description: One sentence of when to use it.
---

# Title

What it does / does not do.

## When to Use
- triggers
Don't use for: …

## Procedure
1. Exact command copied from the session (`bash` / `read` / …)
2. …

## Pitfalls
- The thing that looked like success but wasn't.

## Verification
One checkable test.
```

5. Long recipes go in `references/<topic>.md` via `write_file`.
6. Frame tools as PI: `read`, `write`, `edit`, `bash`, `grep`, `glob`.

`skill_manage` arguments: `action` (create|patch|write_file|delete|audit|adopt), `name`, plus `content` / `old_string` / `new_string` / `file_path` / `expected_hash` / `reason` / `evidence`, `scope` (auto|global|project), `adopt` (true = adopt an unmanaged skill before patching).

## Repair an outdated or misfiled skill

Trigger: a step you just followed no longer matches this machine (missing path, renamed command, moved repo, changed API), or the skill fired for a task it should not handle.

1. Do not guess. A failed attempt is not a fix; find the working replacement and verify it (run the command, resolve the file, read the page).
2. Attribute before editing:
   - stale content → replace that step and its Verification wording;
   - wrong trigger → tighten `description`, `When to Use` and the Don't-use list;
   - project-only detail written as a global rule → add the project condition, do not move files.
3. `skill_manage action=audit name=<skill>` first. It is read-only and reports missing paths, missing `references/` files, duplicate descriptions, and name/heading mismatches.
4. Repair with `patch`, passing `expected_hash` (the digest audit returned) plus `reason` and `evidence`. For `write_file`, pass that support file's own digest; omit `expected_hash` only when creating a new file. Replace the obsolete line — never append an "old path / new path" note.
5. If the skill belongs to someone else, `action=adopt` registers it for maintenance without rewriting it. Without adoption, `patch`/`write_file` returns `code=NOT_MANAGED` with the adopt next step; passing `adopt: true` adopts and patches in one call.
6. Confirm afterwards: re-read the body and check the file still cites the verified command.

Environment-specific paths belong behind a "locate it, verify project identity, then run" step, not hardcoded into a global skill. Fixing project A must not overwrite project B's setup. If no verified replacement exists, leave the skill alone and recommend archiving it instead of inventing a procedure.
