import { randomBytes } from 'node:crypto';
import { checkinMany, type CheckinBatchItem, type CheckinBatchResult, type CheckinOptions } from './checkin';

export interface CheckinJobSnapshot {
  jobId: string;
  batch: boolean;
  ids: string[];
  running: boolean;
  startedAt: number;
  finishedAt: number;
  total: number;
  completed: number;
  results: CheckinBatchResult[];
  error?: string;
}

interface CheckinJob {
  id: string;
  batch: boolean;
  ids: string[];
  running: boolean;
  startedAt: number;
  finishedAt: number;
  total: number;
  results: CheckinBatchResult[];
  error: string;
}

const MAX_JOBS = 20;
const jobs = new Map<string, CheckinJob>();
const runningIds = new Set<string>();

function snapshot(job: CheckinJob): CheckinJobSnapshot {
  return {
    jobId: job.id,
    batch: job.batch,
    ids: job.ids.slice(),
    running: job.running,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    total: job.total,
    completed: job.results.length,
    results: job.results.slice(),
    ...(job.error ? { error: job.error } : {})
  };
}

function pruneJobs(): void {
  for (const job of jobs.values()) {
    if (jobs.size <= MAX_JOBS) return;
    if (job.running) continue;
    jobs.delete(job.id);
  }
}

export function startCheckinJob(
  items: CheckinBatchItem[],
  options: CheckinOptions & { concurrency?: number; batch?: boolean } = {}
): CheckinJobSnapshot {
  const fresh = items.filter((item) => !runningIds.has(item.id));
  if (fresh.length === 0) {
    const running = items.length
      ? [...jobs.values()]
          .reverse()
          .find((job) => job.running && items.some((item) => job.ids.includes(item.id)))
      : undefined;
    if (running) return snapshot(running);
    return {
      jobId: '',
      batch: options.batch === true,
      ids: [],
      running: false,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      total: 0,
      completed: 0,
      results: []
    };
  }
  const job: CheckinJob = {
    id: randomBytes(6).toString('hex'),
    batch: options.batch === true,
    ids: fresh.map((item) => item.id),
    running: true,
    startedAt: Date.now(),
    finishedAt: 0,
    total: fresh.length,
    results: [],
    error: ''
  };
  jobs.set(job.id, job);
  pruneJobs();
  for (const id of job.ids) runningIds.add(id);
  const run = async (): Promise<void> => {
    try {
      await checkinMany(fresh, {
        ...options,
        onResult: (result) => {
          job.results.push(result);
        }
      });
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      for (const id of job.ids) runningIds.delete(id);
      job.running = false;
      job.finishedAt = Date.now();
    }
  };
  void run();
  return snapshot(job);
}

export function checkinJobSnapshot(jobId?: string): CheckinJobSnapshot | null {
  if (jobId) {
    const job = jobs.get(jobId);
    return job ? snapshot(job) : null;
  }
  const list = [...jobs.values()];
  const latest = list[list.length - 1];
  return latest ? snapshot(latest) : null;
}

export function checkinJobSnapshots(): CheckinJobSnapshot[] {
  return [...jobs.values()].map(snapshot);
}

export function resetCheckinJobs(): void {
  jobs.clear();
  runningIds.clear();
}
