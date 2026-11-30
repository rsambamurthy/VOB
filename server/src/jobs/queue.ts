/**
 * Background jobs on Postgres (pg-boss) through the Integrata server kit: retries with backoff, survives restarts,
 * each job runs once across instances. When the queue isn't running (tests, CLI scripts, JOBS_ENABLED=false) jobs run
 * in-process immediately so behaviour stays the same — just synchronous.
 */
import { createJobs } from '@integrata/server-kit';
import { env } from '../lib/env.js';
import { logger } from '../lib/logger.js';

const jobs = createJobs({ databaseUrl: env.databaseUrl, enabled: env.jobsEnabled, schema: 'pgboss', logger });

export const defineJob = jobs.defineJob;
export const enqueue = jobs.enqueue;
/** Start workers + cron schedules. Called from index.ts only. */
export const startQueue = jobs.start;
export const stopQueue = jobs.stop;
export const queueRunning = jobs.running;
