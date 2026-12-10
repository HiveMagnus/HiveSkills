import { DatabaseSync } from 'node:sqlite';
/**
 * Pull-mode deployment leases and the target readiness Magnus reports, in side tables. Job and
 * authorization rows keep their columns, so push mode and older binaries are unaffected: they
 * ignore both tables, and an older binary that finds a leased job still `running` marks it for
 * reconciliation at start, as it does any interrupted dispatch.
 */
export function initializeDeploymentLeases(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS deployment_leases (
    job_id TEXT PRIMARY KEY REFERENCES deployment_jobs(id),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    lease_id TEXT, lease_kind TEXT CHECK(lease_kind IN ('dispatch','reconcile')), lease_expires_at TEXT,
    reconcile_after TEXT, last_lease_id TEXT, last_result_json TEXT, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS target_postures (
    target TEXT PRIMARY KEY REFERENCES deployment_targets(name),
    posture_json TEXT NOT NULL, reported_by TEXT NOT NULL, received_at TEXT NOT NULL
  ) STRICT;`);
}
