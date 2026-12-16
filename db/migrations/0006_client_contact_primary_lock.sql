-- Client Management hardening: the "exactly one primary contact" check under
-- concurrent writes (review finding 3, 2026-12-16). Additive: replaces the
-- function of the deferred constraint trigger created by migration 0005; the
-- trigger itself and migration 0005 are unchanged.
--
-- Problem. chronexa_client_contact_primary_check() runs at commit. Two
-- transactions that change contacts of the same client can both run their
-- check before either commits, and each sees only its own changes: one adds
-- an active non-primary contact while the other deactivates the only
-- (primary) contact. Both checks pass and the client ends with an active
-- contact and no primary. The services were already safe (they lock the
-- client row FOR UPDATE first); direct SQL was not.
--
-- Fix. Before counting, the check takes a transaction-scoped advisory lock
-- per client. Correctness by isolation level:
--
-- * READ COMMITTED (PostgreSQL's default and what the application uses):
--   every statement of this VOLATILE function takes a new snapshot. The lock
--   is held until the transaction ends, and PostgreSQL makes a committing
--   transaction visible to new snapshots before it releases its locks. So
--   the second check waits for the first transaction to finish, then counts
--   with a snapshot that includes the first transaction's committed changes,
--   and fails if the invariant would break. The lock alone is not the proof;
--   lock + fresh snapshot after acquiring it is.
-- * SERIALIZABLE: the snapshot is fixed at the first statement, so the
--   second check may still count stale rows. Each transaction has read rows
--   the other wrote (rw-conflicts both ways), so serializable snapshot
--   isolation aborts one of them with 40001. The lock does no harm here.
-- * REPEATABLE READ: the snapshot is fixed and there is no conflict
--   detection for this write skew, so neither the lock nor a re-count can
--   prove the invariant. Contact changes are therefore refused under
--   REPEATABLE READ (0A000). Nothing in the application uses that level.
--
-- The same check also holds when constraints are made IMMEDIATE (SET
-- CONSTRAINTS), because the advisory lock is still held until commit.
--
-- Key: a 64-bit hash of a namespaced client id (hashtextextended). A
-- collision only makes two unrelated clients wait for each other.
CREATE OR REPLACE FUNCTION "chronexa_client_contact_primary_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  active_n integer;
  primary_n integer;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Client contacts cannot be changed in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('chronexa:client-contacts:' || NEW.client_id::text, 0)
  );
  -- New statement, new snapshot (READ COMMITTED): sees every transaction
  -- that committed while this one waited for the lock.
  SELECT count(*) FILTER (WHERE status = 'active'),
         count(*) FILTER (WHERE is_primary)
    INTO active_n, primary_n
    FROM "client_contact" WHERE client_id = NEW.client_id;
  IF active_n > 0 AND primary_n <> 1 THEN
    RAISE EXCEPTION 'A client with active contacts needs exactly one primary contact'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
