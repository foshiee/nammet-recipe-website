// Video imports can take minutes, longer than a reverse proxy keeps a request open. They run
// here in the background and the browser asks how they're getting on. In memory only: a
// restart forgets them, and the browser is told to start again.

import crypto from 'node:crypto';

const KEEP_MS = 15 * 60_000; // how long a finished job waits to be collected

const jobs = new Map(); // id -> { owner, stage, result, error }

// work: async (onStage) => result. describeError: (error) => text safe to show.
export function startJob(owner, work, describeError) {
  const id = crypto.randomBytes(16).toString('hex');
  const job = { owner, state: 'running', stage: 'reading' };
  jobs.set(id, job);
  const settle = (fields) => {
    Object.assign(job, fields);
    setTimeout(() => jobs.delete(id), KEEP_MS).unref();
  };
  const done = Promise.resolve()
    .then(() => work((stage) => { job.stage = stage; }))
    .then((result) => settle({ state: 'done', result }), (e) => settle({ state: 'failed', error: describeError(e) }));
  return { id, done };
}

// null when there's no such job, or it's someone else's
export function readJob(id, owner) {
  const job = jobs.get(String(id));
  if (!job || job.owner !== owner) return null;
  if (job.state === 'done') return { state: 'done', result: job.result };
  if (job.state === 'failed') return { state: 'failed', error: job.error };
  return { state: 'running', stage: job.stage };
}
