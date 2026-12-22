import { describe, expect, it } from 'vitest';
import {
  ASSET_LOAD_MAX_CONCURRENCY,
  activeAssetLoads,
  runAssetLoad,
} from '../core/assetConcurrency';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('static asset load gate', () => {
  it('caps concurrent loads at ASSET_LOAD_MAX_CONCURRENCY and drains queued work', async () => {
    let running = 0;
    let peak = 0;
    const releasers: Array<() => void> = [];
    const total = ASSET_LOAD_MAX_CONCURRENCY + 3;
    const tasks = Array.from({ length: total }, (_, i) =>
      runAssetLoad(
        () =>
          new Promise<number>((resolve) => {
            running++;
            peak = Math.max(peak, running);
            releasers.push(() => {
              running--;
              resolve(i);
            });
          })
      )
    );

    expect(activeAssetLoads()).toBe(ASSET_LOAD_MAX_CONCURRENCY);
    expect(peak).toBe(ASSET_LOAD_MAX_CONCURRENCY);
    expect(releasers.length).toBe(ASSET_LOAD_MAX_CONCURRENCY);

    while (releasers.length > 0) {
      releasers.shift()!();
      await flush();
    }

    await expect(Promise.all(tasks)).resolves.toEqual(
      Array.from({ length: total }, (_, i) => i)
    );
    expect(peak).toBe(ASSET_LOAD_MAX_CONCURRENCY);
    expect(activeAssetLoads()).toBe(0);
  });

  it('releases the slot when a load rejects or throws synchronously', async () => {
    await expect(runAssetLoad(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(activeAssetLoads()).toBe(0);

    await expect(
      runAssetLoad(() => {
        throw new Error('sync boom');
      })
    ).rejects.toThrow('sync boom');
    expect(activeAssetLoads()).toBe(0);
  });
});
