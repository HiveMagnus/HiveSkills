import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './sqlite.js';
import { initializeSchema } from './schema.js';
import { DeploymentJournal, type Publication } from './deployment-journal.js';
const manifest:Publication={schemaVersion:1,channel:'stable',skills:[{slug:'fixture-skill',version:'1.0.0',sha256:'a'.repeat(64)}]};
test('exact publication approval is owner-bound, one-use, expiring and durable before dispatch',()=>{const f=pullFixture();try{
 const first=f.journal.preview('fixture-target','admin',manifest);
 assert.equal(first.status,'awaiting_approval');assert.equal(f.journal.leasePending(LEASE_MS),undefined);
 assert.throws(()=>f.journal.approve(String(first.id),'other',String(first.publication_sha256)),/owner/);
 assert.throws(()=>f.journal.approve(String(first.id),'admin','b'.repeat(64)),/differs/);
 f.journal.approve(String(first.id),'admin',String(first.publication_sha256));assert.throws(()=>f.journal.approve(String(first.id),'admin',String(first.publication_sha256)),/one-use/);
 const offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.kind,'dispatch');
 assert.equal(f.journal.leasePending(LEASE_MS),undefined);
 f.journal.recordPulledResult(String(first.id),report(offer.leaseId,'unknown'));
 assert.throws(()=>f.journal.preview('fixture-target','admin',manifest),/unknown/);
 f.journal.requestReconcile(String(first.id));
 const reconcile=f.journal.leasePending(LEASE_MS)!;
 assert.equal(reconcile.kind,'reconcile');
 f.journal.recordPulledResult(String(first.id),report(reconcile.leaseId,'completed'));
 assert.equal(f.journal.get(String(first.id)).magnus_job_id,'magnus-fixture');
 const second=f.journal.preview('fixture-target','admin',manifest);f.tick(300_001);assert.throws(()=>f.journal.approve(String(second.id),'admin',String(second.publication_sha256)),/expired/);
}finally{f.db.close()}});
test('an approval expiring in the outbox cannot dispatch and legacy running state never replays',()=>{const f=pullFixture();try{
 const job=f.journal.preview('fixture-target','admin',manifest);f.journal.approve(String(job.id),'admin',String(job.publication_sha256));f.tick(300_001);assert.equal(f.journal.leasePending(LEASE_MS),undefined);assert.equal(f.journal.get(String(job.id)).status,'failed');
 f.db.prepare("INSERT INTO deployment_jobs VALUES ('legacy','old-target','admin','running',NULL,'fixture','fixture')").run();assert.equal(f.journal.leasePending(LEASE_MS),undefined);assert.equal(f.db.prepare("SELECT status FROM deployment_jobs WHERE id='legacy'").get()?.status,'running');
}finally{f.db.close()}});

// Pull mode (HIVE_SKILLS_EXECUTOR_MODE=pull): Magnus leases work instead of the worker pushing it.
const LEASE_MS = 60_000;
function pullFixture(){const db=new DatabaseSync(':memory:');initializeSchema(db);for(const name of ['fixture-target','target-a','target-b'])db.prepare('INSERT INTO deployment_targets VALUES (?,?,?,1)').run(name,'host.test','deploy');let now=Date.now();return {db,journal:new DeploymentJournal(db,()=>now),tick:(ms:number)=>{now+=ms}}}
function approved(f:ReturnType<typeof pullFixture>,target='fixture-target'){const job=f.journal.preview(target,'admin',manifest);f.journal.approve(String(job.id),'admin',String(job.publication_sha256));return String(job.id)}
const report=(leaseId:string,status:'running'|'completed'|'failed'|'unknown'|'not_admitted',result='fixture outcome')=>({leaseId,jobId:'magnus-fixture',status,result});
test('pull: an approved job is leased once for dispatch, settled once, and a lost answer can be repeated',()=>{const f=pullFixture();try{
 const id=approved(f);
 const offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.id,id);assert.equal(offer.kind,'dispatch');assert.equal(offer.attempt,1);assert.equal(offer.target,'fixture-target');assert.equal(offer.approvedBy,'admin');
 assert.deepEqual(offer.manifest,manifest);assert.equal(offer.publicationSha256,f.journal.get(id).publication_sha256);assert.equal(offer.magnusJobId,null);
 assert.equal(f.journal.get(id).status,'running');
 assert.equal(f.journal.leasePending(LEASE_MS),undefined,'a leased job is not offered twice');
 assert.throws(()=>f.journal.preview('fixture-target','admin',manifest),/active/);
 assert.throws(()=>f.journal.recordPulledResult(id,report('00000000-0000-4000-8000-000000000000','completed')),/lease is not held/);
 const settled=f.journal.recordPulledResult(id,report(offer.leaseId,'completed'));
 assert.equal(settled.repeated,false);assert.equal(settled.job.status,'completed');assert.equal(settled.job.magnus_job_id,'magnus-fixture');
 assert.equal(f.journal.recordPulledResult(id,report(offer.leaseId,'completed')).repeated,true,'the same report for the same lease is accepted again');
 assert.throws(()=>f.journal.recordPulledResult(id,report(offer.leaseId,'failed')),/lease is not held/,'a different report is refused');
 assert.equal(f.journal.get(id).status,'completed');
 assert.equal(f.journal.leasePending(LEASE_MS),undefined);
}finally{f.db.close()}});
test('pull: an abandoned lease returns its job to the queue while the approval holds, and the old lease can no longer report',()=>{const f=pullFixture();try{
 const id=approved(f);const first=f.journal.leasePending(LEASE_MS)!;
 f.tick(LEASE_MS-1);assert.equal(f.journal.leasePending(LEASE_MS),undefined,'not before the lease runs out');
 f.tick(1);const second=f.journal.leasePending(LEASE_MS)!;
 assert.equal(second.id,id);assert.equal(second.kind,'dispatch');assert.equal(second.attempt,2);assert.notEqual(second.leaseId,first.leaseId);
 assert.throws(()=>f.journal.recordPulledResult(id,report(first.leaseId,'completed')),/lease is not held/);
 assert.equal(f.journal.recordPulledResult(id,report(second.leaseId,'completed')).job.status,'completed');
}finally{f.db.close()}});
test('pull: a lease that runs out after the approval window is reconciled, never dispatched again',()=>{const f=pullFixture();try{
 const id=approved(f);f.journal.leasePending(LEASE_MS);
 f.tick(300_001);
 const offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.id,id);assert.equal(offer.kind,'reconcile');assert.equal(f.journal.get(id).status,'unknown');
 assert.equal(f.journal.recordPulledResult(id,report(offer.leaseId,'not_admitted','No operation was admitted')).job.status,'failed');
}finally{f.db.close()}});
test('pull: an approval that runs out in the queue fails as in push mode, unless the job was offered before',()=>{const f=pullFixture();try{
 const never=approved(f,'target-a');f.tick(300_001);
 assert.equal(f.journal.leasePending(LEASE_MS),undefined);assert.equal(f.journal.get(never).status,'failed');assert.equal(f.journal.get(never).result,'Approval expired before dispatch');
 const offered=approved(f,'target-b');f.journal.leasePending(LEASE_MS);
 f.tick(LEASE_MS);assert.equal(f.journal.leasePending(LEASE_MS)?.kind,'dispatch','offered again while the approval holds');
 f.tick(LEASE_MS);
 // Back in the queue once more, then its approval lapses: Magnus may have admitted it, so it is reconciled.
 f.db.prepare("UPDATE deployment_jobs SET status='queued' WHERE id=?").run(offered);
 f.db.prepare('UPDATE deployment_leases SET lease_id=NULL,lease_kind=NULL,lease_expires_at=NULL WHERE job_id=?').run(offered);
 f.tick(300_001);
 const offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.id,offered);assert.equal(offer.kind,'reconcile');assert.equal(offer.attempt,3);
}finally{f.db.close()}});
test('pull: running is rechecked after 15 seconds; unknown waits for an operator; reconciliation never re-queues a dispatch',()=>{const f=pullFixture();try{
 const id=approved(f);let offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(f.journal.recordPulledResult(id,report(offer.leaseId,'running')).job.status,'unknown');
 assert.equal(f.journal.leasePending(LEASE_MS),undefined);
 f.tick(15_000);offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.kind,'reconcile');assert.equal(offer.magnusJobId,'magnus-fixture');
 assert.equal(f.journal.recordPulledResult(id,report(offer.leaseId,'unknown','Receipt unavailable')).job.status,'unknown');
 f.tick(3_600_000);assert.equal(f.journal.leasePending(LEASE_MS),undefined,'unknown is not offered on its own');
 f.journal.requestReconcile(id);
 offer=f.journal.leasePending(LEASE_MS)!;assert.equal(offer.kind,'reconcile');
 assert.throws(()=>f.journal.requestReconcile(id),/holds this deployment/);
 // An unreported reconciliation is offered again once its lease runs out.
 f.tick(LEASE_MS);const again=f.journal.leasePending(LEASE_MS)!;assert.equal(again.kind,'reconcile');assert.equal(f.journal.get(id).status,'unknown');
 assert.equal(f.journal.recordPulledResult(id,report(again.leaseId,'completed')).job.status,'completed');
 assert.throws(()=>f.journal.requestReconcile(id),/uncertain/);
}finally{f.db.close()}});
test('pull: a job left running by push mode is reconciled on request, not replayed',()=>{const f=pullFixture();try{
 const id=approved(f);f.db.prepare("UPDATE deployment_jobs SET status='running' WHERE id=?").run(id);
 assert.equal(f.journal.leasePending(LEASE_MS),undefined,'a push dispatch is never offered on its own');
 assert.equal(f.journal.requestReconcile(id).status,'unknown');
 const offer=f.journal.leasePending(LEASE_MS)!;assert.equal(offer.kind,'reconcile');assert.equal(offer.attempt,1);
}finally{f.db.close()}});
test('pull: the target readiness Magnus reports replaces the earlier one',()=>{const f=pullFixture();try{
 assert.equal(f.journal.posture('fixture-target'),undefined);
 f.journal.recordPosture('fixture-target',{ready:false,reason:'unavailable'},'service:magnus');
 f.tick(1000);const latest=f.journal.recordPosture('fixture-target',{ready:true,reason:'ready'},'service:magnus');
 assert.deepEqual(f.journal.posture('fixture-target'),latest);assert.equal(latest.ready,true);
}finally{f.db.close()}});
test('pull: a target disabled after approval is not offered: a job never offered fails as in push mode, one offered before is reconciled',()=>{const f=pullFixture();try{
 const disable=(name:string,enabled=0)=>f.db.prepare('UPDATE deployment_targets SET enabled=? WHERE name=?').run(enabled,name);
 const never=approved(f,'target-a');disable('target-a');
 assert.equal(f.journal.leasePending(LEASE_MS),undefined);
 assert.equal(f.journal.get(never).status,'failed');assert.equal(f.journal.get(never).result,'Target disabled before dispatch');
 const offered=approved(f,'target-b');const first=f.journal.leasePending(LEASE_MS)!;assert.equal(first.id,offered);
 disable('target-b');f.tick(LEASE_MS);
 // The expired dispatch goes back to the queue, finds its target disabled and is reconciled instead.
 const offer=f.journal.leasePending(LEASE_MS)!;
 assert.equal(offer.id,offered);assert.equal(offer.kind,'reconcile');assert.equal(f.journal.get(offered).status,'unknown');
}finally{f.db.close()}});
