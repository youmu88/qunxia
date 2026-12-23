/**
 * Post-processing for scenes imported from archived JYX2-style MODs (`scripts/import-jyx2.ts`).
 *
 * Each fixup corrects a place where the Unity data only worked because of how the original
 * C# runtime used it, so the generated MOD behaves like the original game. Offline tool only.
 */
import type { SceneDef, ShopDef } from '../src/core/schema/modSchema';

/**
 * Unity `MapChest.ID` is meant to be globally unique, but chests duplicated in the editor kept the
 * same GUID (闯王山洞 Box_9/10/11 share one; Box_2 of 闯王山洞, 大轮寺 and 唐诗山洞 share another).
 * The original only used it for the opened look; JYX3 also stops offering a chest whose `chestId`
 * was opened, so opening one copy locked the others' story events (满天花雨, 雪山飞狐, 唐诗选辑…).
 * Every chest of a shared GUID gets a suffix made from its scene and event index, which is stable
 * across imports. None keeps the bare GUID, so saves that recorded it as opened no longer lock
 * any of the copies (each chest's own opened state is kept by its chest id). Returns the number
 * of chests renamed.
 */
export function dedupeChestIds(scenes: SceneDef[]): number {
  const counts = new Map<string, number>();
  for (const scene of scenes) {
    for (const chest of scene.chests) {
      if (chest.chestId) counts.set(chest.chestId, (counts.get(chest.chestId) ?? 0) + 1);
    }
  }
  const used = new Set(counts.keys());
  let renamed = 0;
  for (const scene of scenes) {
    for (const chest of scene.chests) {
      if (!chest.chestId || (counts.get(chest.chestId) ?? 0) < 2) continue;
      const base = `${chest.chestId}#${scene.id}:${chest.eventIndex ?? chest.id}`;
      let next = base;
      for (let n = 2; used.has(next); n++) next = `${base}:${n}`;
      chest.chestId = next;
      used.add(next);
      renamed++;
    }
  }
  return renamed;
}

/**
 * The original fires a trigger's enter event every time the player walks in while that event id
 * is valid (`GameEvent.OnTriggerEnter`); stories turn it off with `ModifyEvent` and advance it
 * with `ModifyEvent` / `Add3EventNum`. A trigger that belongs to a scene event slot (has an
 * `eventIndex`) therefore must never be "once": firing a placeholder event (`ka0`, `ka354`…) once
 * would block the real event a later story sets on the same slot (冰火岛 谢逊 `ka67`, 光明顶 `ka89`,
 * 侠客岛 太玄经 `ka359`). Returns the number of triggers changed.
 */
export function makeSlotTriggersRepeatable(scenes: SceneDef[]): number {
  let changed = 0;
  for (const scene of scenes) {
    for (const trig of scene.triggers) {
      if (trig.eventIndex !== undefined && trig.once) {
        trig.once = false;
        changed++;
      }
    }
  }
  return changed;
}

/**
 * Wei Xiaobao (韦小宝) roams between the inns listed in the shop table (`Jyx2Console.TransportWei`):
 * the original moves him and sets the shop's `Trigger` event slot of the new inn to his merchant
 * event. JYX3 only toggles his visibility, so his hidden copies at the other inns kept no event
 * and could not be talked to. Give each shop's trigger slot without an event the merchant event:
 * the script that opens `WeiShop()` and does not rewrite events (JYX2 `ka938`). Returns the number
 * of NPCs changed.
 */
export function assignRoamingShopEvents(
  scenes: SceneDef[],
  shops: ShopDef[],
  luaScripts: Record<string, string>
): number {
  const merchantKeys = Object.entries(luaScripts)
    .filter(([, code]) => /\bWeiShop\s*\(/.test(code) && !/\bModifyEvent\s*\(/.test(code))
    .map(([key]) => key);
  if (merchantKeys.length !== 1) return 0;
  const merchantEventId = `lua:${merchantKeys[0]}`;
  let changed = 0;
  for (const shop of shops) {
    const slot = Number(shop.triggerEventId);
    if (shop.triggerEventId === undefined || !Number.isInteger(slot) || slot < 0) continue;
    const scene = scenes.find((s) => s.id === shop.id);
    const npc = scene?.npcs.find((n) => n.eventIndex === slot);
    if (!npc || npc.eventId || npc.useItemEventId || npc.enterEventId) continue;
    npc.eventId = merchantEventId;
    changed++;
  }
  return changed;
}

type SceneNpc = SceneDef['npcs'][number];

/** 剧本里第一个非 0 的角色号 = 这个剧本主要跟谁说话（0 是主角，不算宿主）。 */
function mainCharacterId(code: string): string | null {
  for (const m of code.matchAll(/\b(?:Talk|Join|Leave|InTeam|AskJoin)\(\s*(\d+)/g)) {
    if (m[1] !== '0') return m[1];
  }
  return null;
}

/**
 * 没有入口的剧本补链。审计（`qx-r18-audit.mjs`）在 1527 个剧本里量出 273 个谁都没引用，
 * 玩家永远走不到。其中两类能无歧义地补回来：
 *
 * 1. **用道具问答链的链头**。南贤（武道大会）和北丑各带 49 条提示，本体形如
 *    `if not UseItem(186) then return end; AddItemWithoutHint(186,-1); Talk(73,"…"); Add3EventNum(-2,0,0,1,-1)`。
 *    `Add3EventNum` 的增量作用在事件号上（`addLegacyEventDelta`：delta≥0 即 current+delta），
 *    所以每用一次智慧果就把槽位指向下一条：702→703→…→750（「我已经没有东西教你了」）。
 *    源 meta 里南贤的槽三个事件号全是 -1，链头没挂上去 ⇒ 整条链 49 条全部触发不到。
 *    链头判据：本体含 `UseItem(n)` 守卫 + `Add3EventNum`，且前一号剧本不是链身（说明它另有入口）。
 *
 * 2. **普通对话孤儿**。剧本的主要角色在全部场景里有且仅有一个「三个事件入口全空」的人形
 *    实体时，挂接没有歧义，补成它的交互事件。候选多于一个就跳过 —— 宁可留空也不挂错。
 *
 * 返回改动的实体数。
 */
export function wireOrphanScripts(scenes: SceneDef[], luaScripts: Record<string, string>): number {
  const ids = Object.keys(luaScripts)
    .map(Number)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const idSet = new Set(ids);
  const isChainBody = (n: number): boolean => {
    const code = luaScripts[String(n)];
    return code !== undefined && /\bUseItem\(\s*\d+\s*\)/.test(code) && /\bAdd3EventNum\(/.test(code);
  };

  // 已被引用的剧本号：剧本之间写槽 / 自增 / 直跑里出现的号（宁可多算，少挂几个）
  const referenced = new Set<string>();
  for (const code of Object.values(luaScripts)) {
    for (const m of code.matchAll(/\b(?:RyModifyEvent|Add3EventNum|UseLuaScript)\(([^)]*)\)/g)) {
      for (const n of m[1].match(/-?\d+/g) ?? []) if (Number(n) > 0) referenced.add(n);
    }
  }

  const npcsByChar = new Map<string, SceneNpc[]>();
  for (const scene of scenes) {
    for (const npc of scene.npcs) {
      const cid = String(npc.characterId ?? '');
      if (!cid) continue;
      if (!npcsByChar.has(cid)) npcsByChar.set(cid, []);
      npcsByChar.get(cid)!.push(npc);
    }
  }

  const claimed = new Set<SceneNpc>();
  /** 已有事件数：越小说明越是「纯宿主位」，多个候选时用它择优。 */
  const eventCount = (n: SceneNpc) => [n.eventId, n.useItemEventId, n.enterEventId].filter(Boolean).length;
  const claim = (
    cid: string,
    field: 'eventId' | 'useItemEventId',
    scriptId: number,
    free: (n: SceneNpc) => boolean,
    /** true = 候选必须唯一（宁缺勿滥）；false = 取最空的一个（链头必须有宿主，否则整条链都死） */
    unique: boolean
  ): boolean => {
    const cands = (npcsByChar.get(cid) ?? []).filter((n) => !claimed.has(n) && free(n));
    if (!cands.length) return false;
    if (cands.length > 1) {
      if (unique) return false;
      // 同分取 id 小的，保证每次导入结果一致
      cands.sort((a, b) => eventCount(a) - eventCount(b) || String(a.id).localeCompare(String(b.id)));
    }
    cands[0][field] = `lua:${scriptId}`;
    claimed.add(cands[0]);
    return true;
  };

  let changed = 0;
  const done = new Set<number>();

  // (1) 问答链链头 → 该角色某个「对道具使用」入口还空着的实体
  for (const n of ids) {
    if (!isChainBody(n)) continue;
    if (idSet.has(n - 1) && isChainBody(n - 1)) continue;
    const cid = mainCharacterId(luaScripts[String(n)]);
    if (!cid) continue;
    if (claim(cid, 'useItemEventId', n, (x) => !x.useItemEventId, false)) {
      done.add(n);
      changed++;
    }
  }

  // (2) 普通对话孤儿 → 三入口全空的唯一实体
  for (const n of ids) {
    const key = String(n);
    if (referenced.has(key) || done.has(n) || isChainBody(n)) continue;
    const cid = mainCharacterId(luaScripts[key]);
    if (!cid) continue;
    if (claim(cid, 'eventId', n, (x) => !x.eventId && !x.useItemEventId && !x.enterEventId, true)) {
      done.add(n);
      changed++;
    }
  }

  return changed;
}
