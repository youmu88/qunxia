/**
 * 静态资源加载并发闸门（D）。
 *
 * 场景切换时游戏会瞬间发起数十个纹理 / GLB / meta 请求；公网链路带宽有限，
 * 突发并发会把链路打满（所有请求一起变慢、排队超时）。
 * 所有静态资源加载统一经 runAssetLoad 排队，全局最多同时 ASSET_LOAD_MAX_CONCURRENCY 个。
 */

export const ASSET_LOAD_MAX_CONCURRENCY = 6;

let active = 0;
const waiting: Array<() => void> = [];

function releaseSlot(): void {
  active--;
  const next = waiting.shift();
  if (next) next();
}

/** 在并发闸门内执行一次资源加载任务（slot 在 task 的 Promise settle 后释放）。 */
export function runAssetLoad<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active++;
      let result: Promise<T>;
      try {
        result = task();
      } catch (err) {
        releaseSlot();
        reject(err);
        return;
      }
      result.then(
        (value) => {
          releaseSlot();
          resolve(value);
        },
        (err) => {
          releaseSlot();
          reject(err);
        }
      );
    };
    if (active < ASSET_LOAD_MAX_CONCURRENCY) start();
    else waiting.push(start);
  });
}

/** 当前占用中的 slot 数（诊断/测试用）。 */
export function activeAssetLoads(): number {
  return active;
}
