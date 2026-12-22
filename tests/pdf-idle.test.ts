import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdleResource } from '../server/idle';
import { nativeLaunch } from '../server/pdf';

/**
 * Regression for the export failure "Target closed" (seen 2026-12-20 and 2026-12-22): the renderer's idle timer started
 * when an export began, so any export slower than the idle limit had its browser closed midway.
 */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(idleMs = 120_000) {
  const opened: { id: number; closed: boolean }[] = [];
  const open = vi.fn(async () => { const b = { id: opened.length + 1, closed: false }; opened.push(b); return b; });
  const pool = new IdleResource(open, async (b) => { b.closed = true; }, idleMs);
  const job = (ms: number) => pool.use(async (b) => { await wait(ms); if (b.closed) throw new Error('Target closed'); return b.id; });
  return { opened, open, pool, job };
}

describe('PDF renderer lifetime', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('an export slower than the idle limit keeps its browser', async () => {
    const { job, opened } = setup();
    const p = job(300_000);
    await vi.advanceTimersByTimeAsync(300_000);
    await expect(p).resolves.toBe(1);
    expect(opened[0].closed).toBe(false);
  });

  it('a short export finishing does not close the browser under an overlapping longer one', async () => {
    const { job, open } = setup();
    const long = job(400_000);
    const short = job(10_000);
    await vi.advanceTimersByTimeAsync(400_000);
    await expect(Promise.all([long, short])).resolves.toEqual([1, 1]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('closes only after the idle limit, is reused before it, and reopens afterwards', async () => {
    const { job, opened } = setup();
    const run = async () => { const p = job(1_000); await vi.advanceTimersByTimeAsync(1_000); return p; };
    expect(await run()).toBe(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(opened[0].closed).toBe(false);
    expect(await run()).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(opened[0].closed).toBe(true);
    expect(await run()).toBe(2);
  });

  it('a failed start or a crashed browser is not reused', async () => {
    const { job, open, opened, pool } = setup();
    open.mockRejectedValueOnce(new Error('did not start'));
    await expect(pool.use(async () => 1)).rejects.toThrow('did not start');
    let p = job(0); await vi.advanceTimersByTimeAsync(0);
    expect(await p).toBe(1);
    pool.discard(opened[0]);
    await vi.advanceTimersByTimeAsync(0);
    p = job(0); await vi.advanceTimersByTimeAsync(0);
    expect(await p).toBe(2);
  });

  it('starts native Chrome through arch only when Node runs under Rosetta', () => {
    expect(nativeLaunch('/x/Chrome', ['--headless'], false)).toBeNull();
    expect(nativeLaunch('/x/Chrome', ['--headless'], true)).toEqual({ executablePath: '/usr/bin/arch', ignoreDefaultArgs: true, args: ['-arm64', '/x/Chrome', '--headless'] });
  });
});
