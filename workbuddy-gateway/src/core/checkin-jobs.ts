import { randomBytes } from 'node:crypto';
import { checkinMany, type CheckinBatchItem, type CheckinBatchResult, type CheckinOptions } from './checkin';

export interface CheckinJobSnapshot {
  jobId: string;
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
  running: boolean;
  startedAt: number;
  finishedAt: number;
  total: number;
  results: CheckinBatchResult[];
  error: string;
}

let current: CheckinJob | null = null;

function snapshot(job: CheckinJob): CheckinJobSnapshot {
  return {
    jobId: job.id,
    running: job.running,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    total: job.total,
    completed: job.results.length,
    results: job.results.slice(),
    ...(job.error ? { error: job.error } : {})
  };
}

export function startCheckinJob(
  items: CheckinBatchItem[],
  options: CheckinOptions & { concurrency?: number } = {}
): CheckinJobSnapshot {
  if (current && current.running) return snapshot(current);
  const job: CheckinJob = {
    id: randomBytes(6).toString('hex'),
    running: true,
    startedAt: Date.now(),
    finishedAt: 0,
    total: items.length,
    results: [],
    error: ''
  };
  current = job;
  const run = async (): Promise<void> => {
    try {
      await checkinMany(items, {
        ...options,
        onResult: (result) => {
          job.results.push(result);
        }
      });
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      job.running = false;
      job.finishedAt = Date.now();
    }
  };
  void run();
  return snapshot(job);
}

export function checkinJobSnapshot(): CheckinJobSnapshot | null {
  return current ? snapshot(current) : null;
}

export function resetCheckinJobs(): void {
  current = null;
}
