import { describe, expect, it, vi } from 'vitest';
import { createTimeoutProbeQueue, isTimeoutProbeBusy } from './timeout-probe-queue';

describe('timeout recovery admission', () => {
  it('bounds queued sources while preserving serialization and releasing rejected jobs', async () => {
    const queue = createTimeoutProbeQueue();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const work = vi.fn(async () => 1);
    const first = queue.enqueue('first', () => gate.then(() => { throw new Error('probe failed'); }));
    const rejected = expect(first).rejects.toThrow('probe failed');
    const queued = Array.from({ length: 7 }, (_, i) => queue.enqueue(String(i), work));
    const overflow = await queue.enqueue('overflow', work).catch((error) => error);
    expect(isTimeoutProbeBusy(overflow)).toBe(true);
    expect(work).not.toHaveBeenCalled();
    finish();
    await rejected;
    await expect(Promise.all(queued)).resolves.toEqual(Array(7).fill(1));
    await expect(queue.enqueue('retry', work)).resolves.toBe(1);
    expect(work).toHaveBeenCalledTimes(8);
  });

  it('bounds retained source bytes without rejecting a single oversized request', async () => {
    const queue = createTimeoutProbeQueue();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const oversized = 'x'.repeat(17 * 1024 * 1024);
    const first = queue.enqueue(oversized, () => gate);
    try {
      const overflow = await queue.enqueue('small', async () => 1).catch((error) => error);
      expect(isTimeoutProbeBusy(overflow)).toBe(true);
    } finally {
      finish();
      await first;
    }
    await expect(queue.enqueue('small', async () => 1)).resolves.toBe(1);
  });
});
