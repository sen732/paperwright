/**
 * Preloaded into every test-file process by scripts/run-tests.ts (`--import`).
 *
 * It changes nothing about what runs or how it is judged. It only adds a watchdog: shortly before
 * the runner would kill a file for exceeding its time bound, it prints what the process was doing
 * (the test or hook in progress and the kinds of handle keeping the event loop alive), so a stall
 * on a machine we cannot see produces an actionable report instead of silence.
 *
 * The watchdog timer is unref'd, so it never keeps a finished process alive.
 */

import { afterEach, beforeEach } from 'node:test';

const deadlineMs = Number(process.env.PAPERWRIGHT_TEST_DEADLINE_MS ?? 0);
let current = '(no test started yet - stalled before the first test or inside a before() hook)';
const startedAt = Date.now();

beforeEach((context) => {
  current = `${context.name} (started ${((Date.now() - startedAt) / 1000).toFixed(1)}s into the file)`;
});
afterEach(() => {
  current = '(between tests or inside an after() hook)';
});

if (deadlineMs > 0) {
  const lead = Math.min(15_000, Math.floor(deadlineMs / 4));
  setTimeout(() => {
    const handles = process.getActiveResourcesInfo();
    const counts = new Map<string, number>();
    for (const name of handles) counts.set(name, (counts.get(name) ?? 0) + 1);
    const summary = [...counts].map(([name, n]) => `${name} x${n}`).join(', ') || 'none';
    process.stderr.write(
      [
        '',
        '[paperwright-diagnostics] This test file is close to its time bound and has not finished.',
        `[paperwright-diagnostics] In progress: ${current}`,
        `[paperwright-diagnostics] Event-loop handles alive: ${summary}`,
        '[paperwright-diagnostics] "Timeout" only = a pending wait; "ChildProcess"/"Pipe*" = a browser or',
        '[paperwright-diagnostics] helper process is still running; "Worker" = a worker thread is not released.',
        '',
      ].join('\n'),
    );
  }, deadlineMs - lead).unref();
}
