import { describe, expect, it } from 'vitest';

import { BoundedBatchQueue } from '../../src/node/queue.js';

describe('node/bounded-batch-queue', () => {
  it('batches, drops newest when full, purges with count', async () => {
    const batches: number[][] = [];
    let dropped = 0;
    const queue = new BoundedBatchQueue<number>({
      maxQueueSize: 5,
      maxBatchSize: 2,
      scheduledDelayMillis: 60_000,
      exportBatch: async (batch) => {
        batches.push([...batch]);
      },
      onDropQueueFull: () => {
        dropped += 1;
      },
    });
    for (let index = 0; index < 7; index += 1) {
      queue.enqueue(index);
    }
    expect(dropped).toBe(2);
    expect(queue.depth).toBe(5);
    await queue.flush();
    expect(batches).toEqual([[0, 1], [2, 3], [4]]);
    queue.enqueue(10);
    queue.enqueue(11);
    expect(queue.purge()).toBe(2);
    expect(queue.depth).toBe(0);
    expect(queue.close()).toBe(0);
    expect(queue.enqueue(12)).toBe(false);
  });

  it('export failure never rejects flush', async () => {
    const queue = new BoundedBatchQueue<number>({
      exportBatch: async () => {
        throw new Error('export boom');
      },
      onDropQueueFull: () => {},
    });
    queue.enqueue(1);
    await expect(queue.flush()).resolves.toBeUndefined();
  });
});
