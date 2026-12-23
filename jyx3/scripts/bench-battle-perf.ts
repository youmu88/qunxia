/**
 * 战棋热路径基准：肉鸽自动战斗里「每个单位回合同步跑 AI 决策」是卡顿主源
 * （`computeBestAIActionImpl` 的 移动点 × 武功 × 目标 × 覆盖格 四维打分）。
 *
 * 用法：`pnpm tsx scripts/bench-battle-perf.ts`
 * 只度量纯函数热路径（AI 打分 / 可达格 BFS / 物品表构建），不依赖 DOM 与 WebGL。
 */
import { TEST_MOD } from '../src/core/__tests__/fixtures/testModFixture';
import {
  computeBestAIAction,
  createBattleState,
  getActiveUnit,
  getReachableCells,
} from '../src/core/battle/battleEngine';
import { createRoleInstance } from '../src/core/rpg/roleLogic';

const AI_CALLS = Number(process.env.BENCH_AI_CALLS ?? 400);
const BFS_CALLS = Number(process.env.BENCH_BFS_CALLS ?? 400);

function timeIt(label: string, calls: number, fn: (i: number) => void): number {
  fn(0); // warm up: JIT + lazy caches
  const t0 = performance.now();
  for (let i = 0; i < calls; i++) fn(i);
  const ms = performance.now() - t0;
  console.log(`  ${label.padEnd(34)} ${ms.toFixed(1).padStart(9)} ms total   ${(ms / calls).toFixed(3).padStart(8)} ms/call`);
  return ms;
}

function main(): void {
  const battleDef = TEST_MOD.battles[0];
  const party = TEST_MOD.characters.map((c) => createRoleInstance(c));
  const state = createBattleState(battleDef, party, TEST_MOD);
  const unitIds = state.units.filter((u) => u.alive).map((u) => u.unitId);

  console.log(
    `bench-battle-perf | mod=${TEST_MOD.meta.id} grid=${state.grid.cols}x${state.grid.rows} ` +
      `units=${unitIds.length} skills=${TEST_MOD.skills.length} items=${TEST_MOD.items.length}`
  );
  console.log(`  AI calls=${AI_CALLS}  BFS calls=${BFS_CALLS}\n`);

  let aiIdx = 0;
  const aiMs = timeIt('computeBestAIAction (AI 打分)', AI_CALLS, () => {
    computeBestAIAction(state, unitIds[aiIdx++ % unitIds.length], TEST_MOD);
  });

  const firstId = unitIds[0];
  const bfsMs = timeIt('getReachableCells (BFS 可达格)', BFS_CALLS, () => {
    getReachableCells(state, firstId, TEST_MOD);
  });

  // 单位级 AI 全量一遍 = 一个「回合内所有单位决策」的近似成本
  const roundMs = timeIt('one full round (all units decide)', Math.max(1, Math.round(AI_CALLS / unitIds.length)), () => {
    for (const id of unitIds) computeBestAIAction(state, id, TEST_MOD);
  });

  console.log(
    `\n  activeUnit=${getActiveUnit(state)?.unitId ?? '-'}  ` +
      `AI=${aiMs.toFixed(1)}ms BFS=${bfsMs.toFixed(1)}ms round=${roundMs.toFixed(1)}ms`
  );
}

main();