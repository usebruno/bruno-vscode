import { describe, expect, it, vi } from 'vitest';
import { createTimeoutProbeQueue } from '../utils/timeout-probe-queue';
import { createRequestChanges } from './request-changes';

describe('request watcher backpressure', () => {
  it('coalesces edits while saturated, rereads the latest contents and forgets deleted files', async () => {
    const queue = createTimeoutProbeQueue();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const probe = queue.enqueue('x'.repeat(17 * 1024 * 1024), () => held);
    const files = new Map([['keep.bru', 'first'], ['delete.bru', 'old']]);
    const updates: string[] = [];
    const read = vi.fn(async (path: string, current: () => boolean) => {
      const source = files.get(path)!;
      const value = await queue.enqueue(source, async () => source);
      if (current()) {
        updates.push(value);
      }
    });
    const report = vi.fn();
    const changes = createRequestChanges(read, queue.afterPending, report);
    try {
      await changes.change('keep.bru');
      await changes.change('delete.bru');
      files.set('keep.bru', 'latest');
      await changes.change('keep.bru');
      changes.invalidate('delete.bru');
      files.delete('delete.bru');
      expect(read).toHaveBeenCalledTimes(2);
      release();
      await probe;
      await vi.waitFor(() => expect(updates).toEqual(['latest']));
      expect(read).toHaveBeenCalledTimes(3);
      expect(report).not.toHaveBeenCalled();
    } finally {
      release();
      changes.dispose();
      await probe;
    }
  });

  it.each(['edit', 'delete', 'dispose'])('discards a stale parse after %s', async (action) => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const updates: string[] = [];
    let value = 'old';
    const changes = createRequestChanges(async (_path, current) => {
      const snapshot = value;
      if (snapshot === 'old') {
        await held;
      }
      if (current()) {
        updates.push(snapshot);
      }
    }, async () => {}, vi.fn());
    const older = changes.change('request.bru');
    try {
      if (action === 'edit') {
        value = 'new';
        await changes.change('request.bru');
      } else if (action === 'delete') {
        changes.invalidate('request.bru');
      } else {
        changes.dispose();
      }
    } finally {
      finish();
      await older;
      changes.dispose();
    }
    expect(updates).toEqual(action === 'edit' ? ['new'] : []);
  });

  it('reports a burst exceeding the path bound once, then processes retained and later edits', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'BRUNO_TIMEOUT_PROBE_BUSY' });
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(busy);
    const report = vi.fn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const changes = createRequestChanges(read, () => held, report);
    try {
      await Promise.all(Array.from({ length: 40 }, (_, index) => changes.change(index + '.bru')));
      expect(report).toHaveBeenCalledOnce();
      read.mockResolvedValue(undefined);
      release();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(40 + 32));
      await changes.change('39.bru');
      expect(read).toHaveBeenCalledTimes(40 + 32 + 1);
      expect(report).toHaveBeenCalledOnce();
    } finally {
      release();
      changes.dispose();
    }
  });

  it('reports repeated saturation and allows a later change to succeed', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'BRUNO_TIMEOUT_PROBE_BUSY' });
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(busy);
    const report = vi.fn();
    const changes = createRequestChanges(read, async () => {}, report);
    try {
      await changes.change('request.bru');
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
      expect(read).toHaveBeenCalledTimes(4);
      read.mockResolvedValue(undefined);
      await changes.change('request.bru');
      expect(read).toHaveBeenCalledTimes(5);
    } finally {
      changes.dispose();
    }
  });
});
