import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from './sqlite.js';
import { HTTPException } from 'hono/http-exception';

export type Publication = { schemaVersion: 1; channel: string; skills: Array<Record<string, unknown>> };
export const publicationDigest = (publication: Publication): string => createHash('sha256').update(JSON.stringify(publication)).digest('hex');

/** How long a previewed publication can be approved, and an approved one dispatched. */
const APPROVAL_WINDOW_MS = 300_000;
/** A job in one of these states blocks another operation on its target. */
const ACTIVE = "('queued','running','unknown')";

/** How soon a job Magnus reported as still running is offered again for reconciliation (pull mode). */
export const PULL_RUNNING_RECHECK_MS = 15_000;

/** Magnus's report on a deployment it pulled (`POST /v1/deployments/:id/result`). */
export type PulledResult = {
  leaseId: string;
  jobId: string;
  status: 'running' | 'completed' | 'failed' | 'unknown' | 'not_admitted';
  result: string;
};

/** One leased deployment, as `GET /v1/deployments/pending` returns it. */
export type PullOffer = {
  id: string;
  kind: 'dispatch' | 'reconcile';
  leaseId: string;
  leaseExpiresAt: string;
  attempt: number;
  target: string;
  publicationSha256: string;
  manifest: Publication;
  approvedBy: string;
  magnusJobId: string | null;
};

type LeaseRow = { job_id: string; attempts: number; lease_id: string | null; lease_kind: string | null; lease_expires_at: string | null; reconcile_after: string | null; last_lease_id: string | null; last_result_json: string | null };

/** The approval and immutable publication commit before a dispatcher can claim work. */
export class DeploymentJournal {
  constructor(private readonly db: DatabaseSync, private readonly clock = Date.now) {}

  private iso(offsetMs = 0): string {
    return new Date(this.clock() + offsetMs).toISOString();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Record the exact publication awaiting its actor's approval. */
  preview(target: string, actor: string, manifest: Publication) {
    const id = randomUUID();
    const now = this.iso();
    const expires = this.iso(APPROVAL_WINDOW_MS);
    return this.transaction(() => {
      if (this.db.prepare(`SELECT id FROM deployment_jobs WHERE target=? AND status IN ${ACTIVE}`).get(target)) {
        throw new HTTPException(409, { message: 'Target has an active or unknown deployment; reconcile its original job before another dispatch' });
      }
      this.db.prepare("INSERT INTO deployment_jobs VALUES (?,?,?,'awaiting_approval',NULL,?,?)").run(id, target, actor, now, now);
      this.db.prepare('INSERT INTO deployment_authorizations (job_id,manifest_json,publication_sha256,approval_expires_at) VALUES (?,?,?,?)')
        .run(id, JSON.stringify(manifest), publicationDigest(manifest), expires);
      return this.get(id);
    });
  }

  get(id: string) {
    const row = this.db.prepare('SELECT j.*,a.manifest_json,a.publication_sha256,a.approval_expires_at,a.approved_at,a.magnus_job_id FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id WHERE j.id=?').get(id);
    if (!row) throw new HTTPException(404, { message: 'Managed deployment not found' });
    return row;
  }

  /** One-use approval: same actor, same digest, before expiry, and no other active job on the target. */
  approve(id: string, actor: string, digest: string) {
    return this.transaction(() => {
      const row = this.get(id);
      if (row.actor !== actor || row.publication_sha256 !== digest) throw new HTTPException(409, { message: 'Approval owner or exact publication differs' });
      if (row.status !== 'awaiting_approval') throw new HTTPException(409, { message: 'Approval is one-use; inspect the existing job' });
      if (Date.parse(String(row.approval_expires_at)) <= this.clock()) throw new HTTPException(410, { message: 'Approval expired; prepare a fresh preview' });
      const conflict = this.db.prepare(`SELECT id FROM deployment_jobs WHERE target=? AND id<>? AND status IN ${ACTIVE}`).get(row.target!, id);
      if (conflict) throw new HTTPException(409, { message: 'Target already has an active or unknown operation' });
      const now = this.iso();
      this.db.prepare("UPDATE deployment_jobs SET status='queued',updated_at=? WHERE id=?").run(now, id);
      this.db.prepare('UPDATE deployment_authorizations SET approved_at=? WHERE job_id=?').run(now, id);
      return this.get(id);
    });
  }

  /** Fail approvals that expired before dispatch, then claim the oldest approved job. */
  claim() {
    const now = this.iso();
    this.db.prepare("UPDATE deployment_jobs SET status='failed',result='Approval expired before dispatch',updated_at=? WHERE status='queued' AND id IN (SELECT job_id FROM deployment_authorizations WHERE approval_expires_at<=?)")
      .run(now, now);
    return this.db.prepare("UPDATE deployment_jobs SET status='running',updated_at=? WHERE id=(SELECT j.id FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id WHERE j.status='queued' AND a.approved_at IS NOT NULL ORDER BY j.created_at LIMIT 1) RETURNING id,target,actor")
      .get(this.iso());
  }

  /** Record a dispatched job's outcome; the first Magnus job id seen is kept. */
  outcome(id: string, status: 'completed' | 'failed' | 'unknown', code: string, magnusJobId: string | null = null) {
    this.transaction(() => {
      this.db.prepare("UPDATE deployment_jobs SET status=?,result=?,updated_at=? WHERE id=? AND status IN ('running','unknown')").run(status, code, this.iso(), id);
      this.db.prepare('UPDATE deployment_authorizations SET magnus_job_id=COALESCE(magnus_job_id,?) WHERE job_id=?').run(magnusJobId, id);
    });
  }

  /**
   * Pull mode: lease the next deployment to Magnus. An approved job is offered once for dispatch; a
   * job whose outcome is uncertain is offered for reconciliation, which must never replay it. A
   * lease that runs out without a report puts its job back: a dispatch to the queue while its
   * approval holds, otherwise (it may have started) to reconciliation. Magnus admits a job at most
   * once per job id, so a dispatch offered again is reported, not run again.
   */
  leasePending(leaseMs: number): PullOffer | undefined {
    return this.transaction(() => {
      const now = this.iso();
      const expired = this.db.prepare("SELECT l.job_id,l.lease_kind,j.status,a.approval_expires_at FROM deployment_leases l JOIN deployment_jobs j ON j.id=l.job_id JOIN deployment_authorizations a ON a.job_id=l.job_id WHERE l.lease_id IS NOT NULL AND l.lease_expires_at<=?").all(now) as Array<{ job_id: string; lease_kind: string; status: string; approval_expires_at: string }>;
      for (const row of expired) {
        let reconcileAfter: string | null = null;
        if (row.lease_kind === 'dispatch' && row.status === 'running') {
          if (row.approval_expires_at > now) {
            this.db.prepare("UPDATE deployment_jobs SET status='queued',result='Lease expired before Magnus reported; offered again',updated_at=? WHERE id=? AND status='running'").run(now, row.job_id);
          } else {
            this.db.prepare("UPDATE deployment_jobs SET status='unknown',result='Lease expired after the approval window; reconcile the original Magnus job without replay',updated_at=? WHERE id=? AND status='running'").run(now, row.job_id);
            reconcileAfter = now;
          }
        } else if (row.lease_kind === 'reconcile' && row.status === 'unknown') {
          reconcileAfter = now;
        }
        this.db.prepare('UPDATE deployment_leases SET lease_id=NULL,lease_kind=NULL,lease_expires_at=NULL,reconcile_after=?,updated_at=? WHERE job_id=?').run(reconcileAfter, now, row.job_id);
      }
      // Approvals that ran out in the queue: never offered, the job fails as in push mode; offered
      // before, Magnus may have admitted it, so it is reconciled instead.
      const lapsed = this.db.prepare("SELECT j.id,COALESCE(l.attempts,0) AS attempts FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id LEFT JOIN deployment_leases l ON l.job_id=j.id WHERE j.status='queued' AND a.approval_expires_at<=?").all(now) as Array<{ id: string; attempts: number }>;
      for (const row of lapsed) {
        if (row.attempts > 0) {
          this.db.prepare("UPDATE deployment_jobs SET status='unknown',result='Approval expired after an earlier offer; reconcile the original Magnus job without replay',updated_at=? WHERE id=?").run(now, row.id);
          this.db.prepare('UPDATE deployment_leases SET reconcile_after=?,updated_at=? WHERE job_id=?').run(now, now, row.id);
        } else {
          this.db.prepare("UPDATE deployment_jobs SET status='failed',result='Approval expired before dispatch',updated_at=? WHERE id=?").run(now, row.id);
        }
      }
      // A target disabled after approval: a job never offered fails, as the push worker fails it; one
      // offered before may have been admitted, so it is reconciled. Reconciliation only observes, so
      // it is still offered for a disabled target.
      const disabled = this.db.prepare("SELECT j.id,COALESCE(l.attempts,0) AS attempts FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id LEFT JOIN deployment_leases l ON l.job_id=j.id WHERE j.status='queued' AND a.approved_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deployment_targets t WHERE t.name=j.target AND t.enabled=1)").all() as Array<{ id: string; attempts: number }>;
      for (const row of disabled) {
        if (row.attempts > 0) {
          this.db.prepare("UPDATE deployment_jobs SET status='unknown',result='Target disabled after an earlier offer; reconcile the original Magnus job without replay',updated_at=? WHERE id=?").run(now, row.id);
          this.db.prepare('UPDATE deployment_leases SET reconcile_after=?,updated_at=? WHERE job_id=?').run(now, now, row.id);
        } else {
          this.db.prepare("UPDATE deployment_jobs SET status='failed',result='Target disabled before dispatch',updated_at=? WHERE id=?").run(now, row.id);
        }
      }
      const next = this.db.prepare(`SELECT id,kind FROM (
          SELECT j.id,'dispatch' AS kind,j.created_at FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id JOIN deployment_targets t ON t.name=j.target AND t.enabled=1 WHERE j.status='queued' AND a.approved_at IS NOT NULL
          UNION ALL
          SELECT j.id,'reconcile' AS kind,j.created_at FROM deployment_jobs j JOIN deployment_authorizations a ON a.job_id=j.id JOIN deployment_leases l ON l.job_id=j.id
            WHERE j.status='unknown' AND l.lease_id IS NULL AND l.reconcile_after IS NOT NULL AND l.reconcile_after<=?
        ) ORDER BY created_at,id LIMIT 1`).get(now) as { id: string; kind: 'dispatch' | 'reconcile' } | undefined;
      if (!next) return undefined;
      const leaseId = randomUUID();
      const expires = this.iso(leaseMs);
      if (next.kind === 'dispatch') this.db.prepare("UPDATE deployment_jobs SET status='running',updated_at=? WHERE id=? AND status='queued'").run(now, next.id);
      this.db.prepare(`INSERT INTO deployment_leases (job_id,attempts,lease_id,lease_kind,lease_expires_at,reconcile_after,updated_at) VALUES (?,1,?,?,?,NULL,?)
        ON CONFLICT(job_id) DO UPDATE SET attempts=attempts+1,lease_id=excluded.lease_id,lease_kind=excluded.lease_kind,lease_expires_at=excluded.lease_expires_at,reconcile_after=NULL,updated_at=excluded.updated_at`)
        .run(next.id, leaseId, next.kind, expires, now);
      const row = this.get(next.id);
      const lease = this.lease(next.id)!;
      return {
        id: next.id,
        kind: next.kind,
        leaseId,
        leaseExpiresAt: expires,
        attempt: lease.attempts,
        target: String(row.target),
        publicationSha256: String(row.publication_sha256),
        manifest: JSON.parse(String(row.manifest_json)) as Publication,
        approvedBy: String(row.actor),
        magnusJobId: row.magnus_job_id === null || row.magnus_job_id === undefined ? null : String(row.magnus_job_id),
      };
    });
  }

  private lease(id: string): LeaseRow | undefined {
    return this.db.prepare('SELECT * FROM deployment_leases WHERE job_id=?').get(id) as LeaseRow | undefined;
  }

  /**
   * Pull mode: record Magnus's report for the lease it holds. A report repeated for the same lease
   * with the same content (a lost answer) is accepted again without change; any other report
   * without the current lease is refused. `completed`, `failed` and `not_admitted` settle the job;
   * `running` leaves it uncertain and offers it for reconciliation again shortly; `unknown` leaves
   * it to an operator's reconcile, as in push mode.
   */
  recordPulledResult(id: string, report: PulledResult): { job: ReturnType<DeploymentJournal['get']>; repeated: boolean } {
    return this.transaction(() => {
      this.get(id);
      const lease = this.lease(id);
      const reported = JSON.stringify({ jobId: report.jobId, status: report.status, result: report.result });
      if (!lease || lease.lease_id !== report.leaseId) {
        if (lease?.last_lease_id === report.leaseId && lease.last_result_json === reported) return { job: this.get(id), repeated: true };
        throw new HTTPException(409, { message: 'This lease is not held; pull the deployment again from /v1/deployments/pending' });
      }
      const now = this.iso();
      const status = report.status === 'not_admitted' ? 'failed' : report.status === 'running' ? 'unknown' : report.status;
      const changed = this.db.prepare("UPDATE deployment_jobs SET status=?,result=?,updated_at=? WHERE id=? AND status IN ('running','unknown')").run(status, report.result, now, id) as { changes: number | bigint };
      if (Number(changed.changes) !== 1) throw new HTTPException(409, { message: 'The deployment is no longer awaiting a Magnus outcome' });
      this.db.prepare('UPDATE deployment_authorizations SET magnus_job_id=COALESCE(magnus_job_id,?) WHERE job_id=?').run(report.jobId, id);
      const reconcileAfter = report.status === 'running' ? this.iso(PULL_RUNNING_RECHECK_MS) : null;
      this.db.prepare('UPDATE deployment_leases SET lease_id=NULL,lease_kind=NULL,lease_expires_at=NULL,reconcile_after=?,last_lease_id=?,last_result_json=?,updated_at=? WHERE job_id=?')
        .run(reconcileAfter, report.leaseId, reported, now, id);
      return { job: this.get(id), repeated: false };
    });
  }

  /**
   * Pull mode: an operator asks for an uncertain job's outcome. It is offered to Magnus for
   * reconciliation (never replay) on its next pull; nothing is sent from here.
   */
  requestReconcile(id: string) {
    return this.transaction(() => {
      const row = this.get(id);
      if (!['running', 'unknown'].includes(String(row.status))) throw new HTTPException(409, { message: 'Only an existing uncertain dispatch can be reconciled' });
      const lease = this.lease(id);
      if (lease?.lease_id) throw new HTTPException(409, { message: 'Magnus holds this deployment; wait for its report or for the lease to expire' });
      const now = this.iso();
      // A job still running without a lease was dispatched in push mode before the switch.
      this.db.prepare("UPDATE deployment_jobs SET status='unknown',result='Reconciliation requested; Magnus reports the original job without replay',updated_at=? WHERE id=?").run(now, id);
      this.db.prepare(`INSERT INTO deployment_leases (job_id,attempts,reconcile_after,updated_at) VALUES (?,0,?,?)
        ON CONFLICT(job_id) DO UPDATE SET reconcile_after=excluded.reconcile_after,updated_at=excluded.updated_at`).run(id, now, now);
      return this.get(id);
    });
  }

  /** Pull mode: the readiness Magnus last reported for a target, replacing the one before. */
  recordPosture(target: string, posture: Record<string, unknown>, reportedBy: string): Record<string, unknown> & { receivedAt: string } {
    const now = this.iso();
    this.db.prepare(`INSERT INTO target_postures (target,posture_json,reported_by,received_at) VALUES (?,?,?,?)
      ON CONFLICT(target) DO UPDATE SET posture_json=excluded.posture_json,reported_by=excluded.reported_by,received_at=excluded.received_at`)
      .run(target, JSON.stringify(posture), reportedBy, now);
    return { ...posture, receivedAt: now };
  }

  posture(target: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT posture_json,received_at FROM target_postures WHERE target=?').get(target) as { posture_json: string; received_at: string } | undefined;
    return row ? { ...(JSON.parse(row.posture_json) as Record<string, unknown>), receivedAt: row.received_at } : undefined;
  }

  /** A job left running by a stopped process may have started: mark it for reconciliation, never replay. */
  recover() {
    this.db.prepare("UPDATE deployment_jobs SET status='unknown',result='Interrupted operation; reconcile original Magnus job without replay',updated_at=? WHERE status='running'").run(this.iso());
  }
}
