import { ReportedStream, RetryResult, TTSReport } from "./providers/stream-utils";

// In-memory registry of recent conversions so the client can ask afterwards
// (GET /api/tts/status/:id) which passages, if any, could not be synthesized,
// and ask for just those to be read again (POST /api/tts/retry/:id).
// Entries hold the live report object, so there is nothing to keep in sync.
const TTL_MS = 30 * 60 * 1000;
const MAX_JOBS = 100;
export const MAX_RETRIES_PER_JOB = 5;

export interface Job {
  report: TTSReport;
  retryText: (text: string, index: number) => Promise<RetryResult>;
  /** How many times "read the missing parts again" was used. */
  retries: number;
  retrying: boolean;
  expiresAt: number;
}

const jobs = new Map<string, Job>();

const purge = () => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.expiresAt <= now) jobs.delete(id);
  }
  // Map keeps insertion order, so the first keys are the oldest.
  for (const id of jobs.keys()) {
    if (jobs.size <= MAX_JOBS) break;
    jobs.delete(id);
  }
};

export const registerJob = (stream: ReportedStream): void => {
  purge();
  jobs.set(stream.report.id, {
    report: stream.report,
    retryText: stream.retryText,
    retries: 0,
    retrying: false,
    expiresAt: Date.now() + TTL_MS,
  });
};

export const getJob = (id: string): Job | undefined => {
  purge();
  return jobs.get(id);
};
