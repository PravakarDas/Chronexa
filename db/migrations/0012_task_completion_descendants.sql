-- Task completion guard at every depth (approved 2026-12-18).
-- Custom, additive migration generated with
--   pnpm db:generate --custom --name task_completion_descendants
-- Migrations 0000-0011, their journal entries and snapshots are unchanged;
-- meta/0012_snapshot.json stays exactly as generated (triggers and functions
-- are not part of the Drizzle snapshot).
--
-- Rule: a task cannot be completed while any task below it, at any depth, is
-- open or on hold. 0009 checks direct subtasks only; a cancelled subtask may
-- keep open subtasks of its own (the user's "keep" choice), and those must
-- block the completion of every ancestor too.
--
-- How (additive, nothing replaced):
-- * A new function and a new BEFORE UPDATE trigger on "task". PostgreSQL
--   fires BEFORE triggers of one event in name order, so "task_guard" (0009:
--   identity, read-only projects and clients, statuses, milestones, the
--   REPEATABLE READ refusal, the direct-subtask and predecessor checks,
--   owner rules) always runs first and "task_guard_open_descendants" second.
-- * The trigger fires only on a transition to completed (WHEN clause, which
--   PostgreSQL evaluates after earlier BEFORE triggers). Other updates, and
--   historical rows, are never touched: no existing row is read or changed
--   by this migration.
-- * The descendant walk is bounded at 11 levels: the nesting limit is 10
--   (0009), and the bound only stops a corrupt tree from looping.
-- * Same message and SQLSTATE as 0009 ('A task cannot be completed while it
--   has open subtasks', check_violation), so the application's error mapping
--   is unchanged.
--
-- Concurrency (READ COMMITTED, the application's isolation level):
-- * The completing UPDATE locks the task row before BEFORE triggers run
--   (waiting for any FOR SHARE holder), and in READ COMMITTED every query
--   of this PL/pgSQL function takes a new snapshot after that wait.
-- * 0009 lets a task become an open descendant only under an OPEN parent:
--   inserting or moving under a closed task, and reopening under a closed
--   parent, are refused, and each of those statements locks the parent
--   FOR SHARE first. Closing that parent (or completing the task being
--   completed, when it is the parent) must wait for them.
-- * So: if the parent is the completing task, the two serialise on its row
--   and this check, running after the wait, sees the committed subtask. If
--   the parent is a deeper descendant, the check either sees that parent
--   still open (and refuses), or sees it closed by a transaction that
--   committed after the subtask's transaction, in which case the subtask is
--   visible too (snapshots respect commit order) and is refused.
-- * Reopening a task, inserting or moving one under a completed task stays
--   refused by 0009, so no open descendant can appear below a completed task
--   afterwards.
--
-- Isolation: REPEATABLE READ is refused by 0009 (fires first). SERIALIZABLE
-- is now refused here as well: its transaction snapshot cannot see a
-- subtask inserted, moved or reopened (and committed) by a READ COMMITTED
-- transaction after the snapshot was taken, and serializable conflict
-- detection does not cover READ COMMITTED writers (a FOR SHARE lock is not
-- a write conflict). The application never uses SERIALIZABLE.
--
-- No new row or advisory locks, so no new lock-order or deadlock risk. Not
-- SECURITY DEFINER: it reads "task", which every role that can update tasks
-- can already read. No privilege changes (db/provisioning/runtime-privileges.sql
-- is unchanged).
CREATE FUNCTION "chronexa_task_open_descendants_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Tasks can only be completed in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  IF EXISTS (
    WITH RECURSIVE down(id, status_category, depth) AS (
      SELECT t.id, t.status_category, 1
        FROM "task" t WHERE t.parent_task_id = NEW.id
      UNION ALL
      SELECT t.id, t.status_category, down.depth + 1
        FROM "task" t JOIN down ON t.parent_task_id = down.id
       WHERE down.depth < 11
    )
    SELECT 1 FROM down WHERE down.status_category IN ('open', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'A task cannot be completed while it has open subtasks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_guard_open_descendants"
  BEFORE UPDATE ON "task"
  FOR EACH ROW
  WHEN (NEW.status_category = 'completed' AND OLD.status_category IS DISTINCT FROM 'completed')
  EXECUTE FUNCTION "chronexa_task_open_descendants_guard"();
