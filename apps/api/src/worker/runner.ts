import { join } from 'node:path';
import { createBackup, listBackups } from '../platform/backup.ts';
import { nowIso } from '../platform/util.ts';
import { SYSTEM_ACTOR } from '../modules/audit/audit.ts';
import type { Services } from '../modules/shared.ts';

interface Job {
  name: string;
  everyMs: number;
  run: () => unknown;
}

/**
 * Background worker. On Hostinger it runs inside the web process (UEOP_WORKER=inline); with Docker it can run as
 * its own container (dist/api/worker.mjs). Jobs never overlap with themselves and record heartbeats, so
 * /api/health/ready and the Command Centre can show when each job last ran.
 */
export class Worker {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly lastRun = new Map<string, number>();
  readonly jobs: Job[];

  private readonly s: Services;
  readonly workerId: string;

  constructor(s: Services, workerId: string) {
    this.s = s;
    this.workerId = workerId;
    const hour = 3_600_000;
    const actor = { ...SYSTEM_ACTOR, correlationId: `worker:${workerId}` };
    this.jobs = [
      { name: 'inbox', everyMs: 2_000, run: () => s.integrations.processDue(workerId) },
      { name: 'outbox', everyMs: 5_000, run: () => s.integrations.deliverOutbox() },
      {
        name: 'reservation-expiry',
        everyMs: 60_000,
        run: () => ({ expiredOrders: s.orders.expireReservations(actor).length }),
      },
      { name: 'backorders', everyMs: 60_000, run: () => ({ updated: s.orders.retryBackorders(actor) }) },
      {
        name: 'reconciliation',
        everyMs: 6 * hour,
        run: () => {
          // Hostinger may start and stop the process on demand, so the schedule is kept in the database.
          const last = s.db.get<{ at: string }>('SELECT MAX(finished_at) at FROM reconciliation_runs')?.at;
          if (last && Date.now() - Date.parse(last) < 6 * hour) return { skipped: 'ran recently', last };
          const result = s.db.tx(() => s.inventory.reconcile('system:schedule'));
          if (result.mismatches.length)
            s.log.error('stock reconciliation found mismatches', { count: result.mismatches.length });
          return { balancesChecked: result.balancesChecked, mismatches: result.mismatches.length };
        },
      },
      {
        name: 'backup',
        everyMs: s.config.backupIntervalHours * hour,
        run: () => {
          if (s.config.databaseFile === ':memory:' || !s.config.secretKey) return { skipped: true };
          const dir = join(s.config.dataDir, 'backups');
          const latest = listBackups(dir)[0];
          if (latest && Date.now() - Date.parse(latest.modified) < s.config.backupIntervalHours * hour) {
            return { skipped: 'recent backup exists', latest: latest.name };
          }
          const result = createBackup(
            s.db,
            join(s.config.dataDir, 'backups'),
            s.config.secretKey,
            s.config.backupRetentionDays,
          );
          if (!result.verified) s.log.error('backup verification failed', { file: result.file });
          return result;
        },
      },
      { name: 'session-cleanup', everyMs: 6 * hour, run: () => ({ purged: s.auth.purgeSessions() }) },
    ];
  }

  start(): void {
    if (this.timer) return;
    // Long-period jobs (backup, reconciliation) wait one minute after boot so startup stays fast.
    const boot = Date.now();
    for (const job of this.jobs)
      this.lastRun.set(job.name, job.everyMs >= 3_600_000 ? boot - job.everyMs + 60_000 : 0);
    this.timer = setInterval(() => this.tick(), 1_000);
    this.timer.unref();
    this.s.log.info('worker started', { workerId: this.workerId, jobs: this.jobs.map((j) => j.name) });
  }

  private tick(): void {
    const now = Date.now();
    for (const job of this.jobs) {
      if (this.running.has(job.name)) continue;
      if (now - (this.lastRun.get(job.name) ?? 0) < job.everyMs) continue;
      this.lastRun.set(job.name, now);
      const promise = this.runJob(job).finally(() => this.running.delete(job.name));
      this.running.set(job.name, promise);
    }
  }

  async runOnce(name: string): Promise<unknown> {
    const job = this.jobs.find((j) => j.name === name);
    if (!job) throw new Error(`Unknown job ${name}`);
    return this.runJob(job, true);
  }

  private async runJob(job: Job, rethrow = false): Promise<unknown> {
    const startedAt = nowIso();
    try {
      const result = await job.run();
      this.heartbeat(job.name, startedAt, 'ok', null, result);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.s.log.error('worker job failed', { job: job.name, error });
      this.heartbeat(job.name, startedAt, 'error', message, null);
      if (rethrow) throw error;
      return undefined;
    }
  }

  private heartbeat(
    job: string,
    startedAt: string,
    status: string,
    error: string | null,
    result: unknown,
  ): void {
    try {
      this.s.db.run(
        `INSERT INTO worker_heartbeats (job, worker_id, last_started_at, last_finished_at, last_status, last_error, last_result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (job) DO UPDATE SET worker_id = excluded.worker_id, last_started_at = excluded.last_started_at,
           last_finished_at = excluded.last_finished_at, last_status = excluded.last_status, last_error = excluded.last_error,
           last_result_json = excluded.last_result_json`,
        job,
        this.workerId,
        startedAt,
        nowIso(),
        status,
        error,
        JSON.stringify(result ?? null).slice(0, 2000),
      );
    } catch {
      // Heartbeats are best-effort and must never break a job.
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.running.values()]);
  }
}
