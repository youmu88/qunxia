/**
 * 肉鸽 MOD 战棋热路径基准。
 *
 * 为什么另开一个：`bench-battle-perf.ts` 量的是示例 MOD（12×10 网格、5 个单位），
 * 格子小、单位少，BFS 与线性查找本来就吃不消多少；用户报的卡顿在肉鸽 MOD 上——
 * 它的观测 hook 挂在 `battle.calcSkillDamage`，AI 每回合的**每一次伤害估算**都会触发它。
 * 所以这条基准必须把 MOD 脚本运行时一起装上，才量得到真实游玩链路。
 *
 * 用法：`pnpm tsx scripts/bench-rogue-perf.ts`
 * 只度量纯函数热路径（AI 打分 / 可达格 BFS），不依赖 DOM 与 WebGL。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ModPackageSchema } from '../src/core/schema/modSchema';
import { TsModRuntime } from '../src/core/runtime/tsModRuntime';
import {
  computeBestAIAction,
  createBattleState,
  getReachableCells,
} from '../src/core/battle/battleEngine';
import { createRoleInstance } from '../src/core/rpg/roleLogic';

const AI_CALLS = Number(process.env.BENCH_AI_CALLS ?? 400);
const BFS_CALLS = Number(process.env.BENCH_BFS_CALLS ?? 400);
const MOD_FILE = process.env.BENCH_MOD_FILE ?? 'public/mods/roguelike.json';

function timeIt(label: string, calls: number, fn: (i: number) => void): number {
  fn(0); // warm up: JIT + lazy caches
  const t0 = performance.now();
  for (let i = 0; i < calls; i++) fn(i);
  const ms = performance.now() - t0;
  console.log(
    `  ${label.padEnd(34)} ${ms.toFixed(1).padStart(9)} ms total   ${(ms / calls).toFixed(3).padStart(8)} ms/call`
  );
  return ms;
}

function main(): void {
  const file = resolve(process.cwd(), MOD_FILE);
  if (!existsSync(file)) {
    // public/mods/ 在 .gitignore 内（本地构建产物），新克隆里并不存在——给句明白话而不是 ENOENT。
    console.error(
      `bench-rogue-perf: 找不到 ${MOD_FILE}。\n` +
        '  public/mods/ 是本地构建产物（.gitignore 内），先跑 mod 构建/导出脚本生成它，再复跑本基准。'
    );
    process.exitCode = 1;
    return;
  }
  const mod = ModPackageSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const rt = TsModRuntime.createSync(mod);

  const battleDef = mod.battles[0];
  const party = mod.characters.map((c) => createRoleInstance(c));
  const state = createBattleState(battleDef, party, mod);
  const unitIds = state.units.filter((u) => u.alive).map((u) => u.unitId);

  console.log(
    `bench-rogue-perf | mod=${mod.meta.id} grid=${state.grid.cols}x${state.grid.rows} ` +
      `units=${unitIds.length} skills=${mod.skills.length} items=${mod.items.length} ` +
      `scripts=${Object.keys(mod.scripts ?? {}).length}`
  );
  console.log(`  AI calls=${AI_CALLS}  BFS calls=${BFS_CALLS}  hooks=${rt ? 'mod runtime' : 'none'}\n`);

  let aiIdx = 0;
  timeIt('computeBestAIAction (AI 打分)', AI_CALLS, () => {
    computeBestAIAction(state, unitIds[aiIdx++ % unitIds.length], mod, rt);
  });

  const firstId = unitIds[0];
  timeIt('getReachableCells (BFS 可达格)', BFS_CALLS, () => {
    getReachableCells(state, firstId, mod, rt);
  });

  const roundCalls = Math.max(1, Math.round(AI_CALLS / Math.max(1, unitIds.length)));
  timeIt('one full round (all units decide)', roundCalls, () => {
    for (const id of unitIds) computeBestAIAction(state, id, mod, rt);
  });

  rt.dispose();
}

main();