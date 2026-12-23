import type { StoryContext } from './story';
import { RY_LINE_INIT_OPS, RY_LINE5_BOSS_OPS } from './jyRyLineInitData';
import { resolveModAssetUrlSync } from '../assets/assetResolver';
import { withBasePath } from '../platform/basePath';

/**
 * Runtime compatibility layer for the legacy JYX2 Lua story API (workshop mods such as
 * 诗酒芳华录 call ~90 Lua functions and a handful of Lua globals that the typed
 * `StoryContext` does not expose).
 *
 * The Lua→TS transpiler routes every unmapped Lua call to `ctx.jyx2["<name>"](...)`
 * and every Lua global to `ctx.luaGlobals.<name>`. Both are installed here.
 */

export interface Jyx2CompatOptions {
  /** Rows of one of the mod's custom data tables (`v1cfg_case`, `v1cfg_item`, ...). */
  getTableRows?: (tableId: string) => Array<Record<string, unknown>> | undefined;
}

type AnyFn = (...args: any[]) => any;
type Globals = Record<string, any>;

const luaStr = (v: unknown): string => (v === null || v === undefined ? 'nil' : String(v));

export function createJyx2Compat(
  ctx: StoryContext,
  opts: Jyx2CompatOptions = {}
): Record<string, AnyFn> {
  const jy: Record<string, AnyFn> = Object.create(null);

  const num = (v: unknown, fallback = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const globals = (): Globals => (ctx.luaGlobals ??= {});
  // V1 sets `GLOBAL_USEING_ITEM_ROLE_ID` before running an item's afterScrpit (ItemUseScript);
  // every other story context resets it to -1 so a later event cannot reuse a stale role.
  const activeItemRoleId = Number(ctx.useItemRoleId);
  globals().GLOBAL_USEING_ITEM_ROLE_ID =
    String(ctx.useItemRoleId ?? '') !== '' && Number.isFinite(activeItemRoleId) ? activeItemRoleId : -1;
  const rows = (id: string): Array<Record<string, any>> =>
    (opts.getTableRows?.(id) ?? []) as Array<Record<string, any>>;
  const findRow = (tableId: string, id: unknown): Record<string, any> | undefined => {
    const n = num(id, NaN);
    if (Number.isNaN(n)) return undefined;
    return rows(tableId).find((r) => Number(r.Id) === n);
  };
  const roleConfig = (roleId: unknown) => ctx.getRoleConfig?.(num(roleId)) ?? null;
  const skillLevelOf = (roleId: unknown, skillId: unknown): number => {
    const hit = roleConfig(roleId)?.skills?.find((sk) => String(sk.skillId) === String(skillId));
    return hit ? num(hit.level) : 0;
  };
  const log = (msg: string): void => {
    const g = globals();
    if (num(g.GLOBAL_BETA_VERSION) === 1 || num(g.GLOBAL_LOG_SHOW) === 1) {
      console.log(`[jy_ry] ${msg}`);
    }
  };

  // ---------------------------------------------------------------- Lua builtins
  jy.tonumber = (v: unknown) => {
    if (v === null || v === undefined) return undefined;
    const n = Number(v);
    return Number.isNaN(n) ? undefined : n;
  };
  jy.tostring = (v: unknown) => luaStr(v);
  // xLua `typeof(x)` returns a System.Type handle whose GetMethod("X") yields a callable.
  // Scripts that use Unity reflection (马车 92111) just need a non-crashing stand-in.
  jy.typeof = (v: unknown) => ({
    __clrType: typeof v,
    Name: typeof v,
    GetMethod: () => () => undefined,
  });
  // 同一个反射用法还差两个名字（92111 大地图传送）：xlua.tofunction 把 MethodInfo 变成可调用值，
  // func 负责「实例.方法(参数)」。网页版没有 xlua，给不抛错的真实现，让脚本安静走完。
  jy['xlua.tofunction'] = (m: unknown) => (typeof m === 'function' ? m : undefined);
  jy.func = (self: unknown, name: unknown, ...rest: unknown[]) => {
    const fn = (self as Record<string, unknown> | null | undefined)?.[luaStr(name)];
    return typeof fn === 'function' ? (fn as AnyFn).apply(self, rest) : undefined;
  };
  jy.pairs = (t: unknown) => t ?? [];
  jy['table.insert'] = (t: any, ...vals: any[]) => {
    if (Array.isArray(t)) t.push(...vals);
  };
  jy['table.remove'] = (t: any, pos?: unknown) => {
    if (!Array.isArray(t) || t.length === 0) return undefined;
    const idx = pos === undefined ? t.length - 1 : Math.max(0, num(pos) - 1);
    if (idx >= t.length) return undefined;
    return t.splice(idx, 1)[0];
  };
  jy['string.gmatch'] = (s: unknown, _pat: unknown) => String(s ?? '');
  jy['math.min'] = (...a: unknown[]) => Math.min(...a.map((v) => num(v)));
  jy['math.max'] = (...a: unknown[]) => Math.max(...a.map((v) => num(v)));
  jy['math.randomseed'] = () => {};
  jy['os.time'] = () => Math.floor(Date.now() / 1000);
  jy['string.sub'] = (s: unknown, i: unknown, j?: unknown) => {
    const str = String(s ?? '');
    const len = str.length;
    let a = Math.trunc(num(i, 1));
    let b = j === undefined ? len : Math.trunc(num(j, len));
    if (a < 0) a = len + a + 1;
    if (b < 0) b = len + b + 1;
    return str.slice(Math.max(0, a - 1), Math.max(0, b));
  };
  jy['string.format'] = (fmt: unknown, ...args: unknown[]) => {
    let idx = 0;
    return String(fmt ?? '').replace(/%([-+0-9.]*)([disfqx%])/g, (_m, _flags: string, k: string) => {
      if (k === '%') return '%';
      const v = args[idx++];
      if (k === 'd' || k === 'i') return String(Math.trunc(num(v)));
      if (k === 'f') return String(Number(v));
      if (k === 's') return luaStr(v);
      if (k === 'x') return Math.trunc(num(v)).toString(16);
      if (k === 'q') return JSON.stringify(String(v));
      return String(v);
    });
  };
  // 周目随机种子 / 灵气判定（ryRanManager.lua / rySManager.lua 的网页版移植）
  jy.getRandomSeed = (key: unknown) => {
    const k = luaStr(key);
    const curKey = `RS_${k}_current`;
    const reseed = () => {
      for (let i = 1; i <= 50; i++) {
        ctx.setFlagInt(`RS_${k}_${i}`, Math.floor(Math.random() * 100) + 1);
      }
      ctx.setFlagInt(curKey, 1);
    };
    let index = ctx.getFlagInt(curKey);
    if (index === 0) {
      reseed();
      index = 1;
    }
    let n = ctx.getFlagInt(`RS_${k}_${index}`);
    if (n === 0) {
      reseed();
      index = 1;
      n = ctx.getFlagInt(`RS_${k}_${index}`);
    }
    ctx.setFlagInt(curKey, index + 1);
    return n;
  };
  jy.SeedToAddAttr = (seed: unknown) => {
    const s = num(seed);
    if (s > 90) return 1;
    if (s > 60) return 2;
    if (s > 30) return 3;
    return 4;
  };
  jy.JudgeLq = (lqCount: unknown) => num(globals().GLOBAL_LQ_COUNT) >= num(lqCount);
  jy.getLogContent = () => {
    const n = ctx.getFlagInt('GAME_SHOW_LOG_COUNT');
    const out: string[] = [];
    for (let i = n; i >= 1; i--) {
      if (n - i > 500) break;
      out.push(String(ctx.getFlag(`GAME_SHOW_LOG_${i}`) ?? ''));
    }
    return out.join('\n');
  };

  // ------------------------------------------------------- Story case flags (SAVE_CASE_*)
  const caseKey = (caseId: unknown): string => `SAVE_CASE_${num(caseId)}`;
  jy.SetCase = (caseId: unknown, n: unknown) => ctx.setFlagInt(caseKey(caseId), Math.trunc(num(n)));
  jy.GetCase = (caseId: unknown) => ctx.getFlagInt(caseKey(caseId));
  // `not GetCase(x) == 0` in Lua is `(not GetCase(x)) == 0`, which is never true.
  jy.notGetCase = (caseId: unknown) => ctx.getFlagInt(caseKey(caseId)) === 0;

  const checkOneCondition = (caseId: unknown, target: unknown): boolean => {
    const cid = num(caseId, NaN);
    const n = num(target, NaN);
    if (Number.isNaN(cid) || Number.isNaN(n)) return false;
    const cur = ctx.getFlagInt(caseKey(cid));
    return n >= 0 ? cur === n : cur !== -n;
  };

  const checkConditions = (row: Record<string, any> | undefined): boolean => {
    if (!row) return false;
    const cond = luaStr(row.Conditions);
    if (cond === '-1') return true;
    for (const andPart of cond.split('&').filter((x) => x.length > 0)) {
      let anyOk = false;
      for (const orPart of andPart.split('|').filter((x) => x.length > 0)) {
        const parts = orPart.split(',').filter((x) => x.length > 0);
        if (parts.length !== 2) return false;
        if (checkOneCondition(parts[0], parts[1])) {
          anyOk = true;
          break;
        }
      }
      if (!anyOk) return false;
    }
    return true;
  };

  const checkTeammate = (row: Record<string, any> | undefined): boolean => {
    if (!row) return false;
    const tm = luaStr(row.TeamMates);
    if (tm === '-1') return true;
    for (const id of tm.split('|').filter((x) => x.length > 0)) {
      if (!ctx.inTeam(num(id))) return false;
    }
    return true;
  };

  jy.CheckCase = (caseId: unknown) => {
    const row = findRow('v1cfg_case', caseId);
    const ok = checkConditions(row) && checkTeammate(row);
    log(`最终事件${num(caseId)}检测结果:${ok ? '通过' : '不通过'}`);
    return ok;
  };
  jy.notCheckCase = (caseId: unknown) => !(jy.CheckCase as AnyFn)(caseId);

  // ------------------------------------------------------------- Negated predicates
  jy.notTryBattle = async (id: unknown) => !(await ctx.tryBattle(num(id)));
  jy.notAskJoin = async (prompt?: unknown) =>
    !(await ctx.askJoin(prompt === undefined ? undefined : String(prompt)));
  jy.notAskBattle = async (prompt?: unknown) =>
    !(await ctx.askBattle(prompt === undefined ? undefined : String(prompt)));
  jy.notAskRest = async (prompt?: unknown) =>
    !(await ctx.askRest(prompt === undefined ? undefined : String(prompt)));
  jy.notUseItem = (id: unknown) => !ctx.useItem(num(id));
  jy.notHaveItem = (id: unknown) => !ctx.haveItem(num(id));
  jy.notInTeam = (id: unknown) => !ctx.inTeam(num(id));
  jy.notJudgeEventNum = (idx: unknown, v: unknown) => !ctx.judgeEventNum(num(idx), num(v));
  jy.notJudgeMoney = (n: unknown) => !ctx.judgeMoney(num(n));
  jy.notJudge14BooksPlaced = () => !ctx.judge14BooksPlaced();
  jy.notJudgeEthics = (roleId: unknown, lo: unknown, hi: unknown) =>
    !ctx.judgeEthics(num(roleId), num(lo), num(hi));
  jy.notJudgeAttack = (roleId: unknown, lo: unknown, hi: unknown) =>
    !ctx.judgeAttack(num(roleId), num(lo), num(hi));
  jy.notJudgeRoleSkill = (roleId: unknown, skillId: unknown, level: unknown) =>
    !(skillLevelOf(roleId, skillId) >= num(level));
  jy.notTryBattleWithConfig = async (cfg: unknown) => !(await (jy.TryBattleWithConfig as AnyFn)(cfg));
  jy.notJudgeLq = (n: unknown) => num(globals().GLOBAL_LQ_COUNT) < num(n);
  // ryZhouMu.lua: isNewPlayer() = 没有周目存档 且 没有 archive_5.dat（多周目通关存档）。
  // Web 没有 ES3 文件：周目数据落在 `ADD:` flags，用 ADDITION_EXISTS 标记写过周目数据。
  jy.isNewPlayer = () => ctx.getFlagInt('ADDITION_EXISTS') === 0;
  jy.notisNewPlayer = () => !(jy.isNewPlayer as AnyFn)();

  // ---------------------------------------------------------------- Scene / cutscene
  jy.DarkScene = () => ctx.darkScene();
  jy.LightScene = () => ctx.lightScene();

  jy.GetPlayerName = () => ctx.getRoleConfig?.(0)?.name ?? '';
  jy.PlayerName = jy.GetPlayerName;

  jy.RST = () => {
    ctx.restTeam();
  };
  jy.RestTeamAlive = () => {
    ctx.restTeam();
  };

  jy.SaveToGameLog = (msg: unknown) => {
    const count = ctx.getFlagInt('GAME_SHOW_LOG_COUNT') + 1;
    ctx.setFlagInt('GAME_SHOW_LOG_COUNT', count);
    ctx.setFlag(`GAME_SHOW_LOG_${count}`, `<${ctx.sceneId}>    ${luaStr(msg)}`);
  };
  jy.RyLog = (msg: unknown) => log(luaStr(msg));

  jy.TalkNameForHR = () => (ctx.getFlagInt(caseKey(73)) === 1 ? '夫君' : '大哥哥');
  jy.TlakNameForWYY = () => (ctx.getFlagInt(caseKey(74)) === 1 ? '夫君' : '郎君');

  // ------------------------------------------------------------------- RyModifyEvent
  jy.RyModifyEvent = async (...a: any[]) => {
    const n = num;
    if (a.length === 1) {
      await ctx.modifyEvent(-2, -2, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    } else if (a.length === 2) {
      await ctx.modifyEvent(-2, n(a[0]), -2, -2, n(a[1]), -1, -1, -2, -2, -2, -2, -2, -2);
    } else if (a.length === 3) {
      await ctx.modifyEvent(-2, n(a[0]), -2, -2, n(a[1]), n(a[2]), -1, -2, -2, -2, -2, -2, -2);
    } else if (a.length === 4) {
      await ctx.modifyEvent(-2, n(a[0]), -2, -2, n(a[1]), n(a[2]), n(a[3]), -2, -2, -2, -2, -2, -2);
    } else if (a.length === 5) {
      await ctx.modifyEvent(n(a[0]), n(a[1]), -2, -2, n(a[2]), n(a[3]), n(a[4]), -2, -2, -2, -2, -2, -2);
    } else {
      await ctx.modifyEvent(
        n(a[0]),
        n(a[1]),
        n(a[2], -2),
        n(a[3], -2),
        n(a[4], -2),
        n(a[5], -2),
        n(a[6], -2),
        n(a[7], -2),
        n(a[8], -2),
        n(a[9], -2),
        n(a[10], -2),
        n(a[11], -2),
        n(a[12], -2)
      );
    }
  };

  // ------------------------------------------------------------------- Skill helpers
  jy.SkillLearn = (roleId: unknown, skillId: unknown, skillLevel: unknown) => {
    const rid = num(roleId);
    const sid = num(skillId);
    const lv = Math.max(1, num(skillLevel, 1));
    const rc = roleConfig(rid);
    if (!rc) return;
    const existing = (rc.skills ?? []).findIndex((sk) => String(sk.skillId) === String(sid));
    if (existing < 0) ctx.learnMagic2(rid, sid, 1);
    if (skillLevelOf(rid, sid) < lv && existing >= 0) ctx.setOneMagic(rid, existing, sid, lv);
  };
  jy.SkillLearnCount = (roleId: unknown) => roleConfig(roleId)?.skills?.length ?? 0;
  jy.JudgeRoleSkill = (roleId: unknown, skillId: unknown, skillLevel: unknown) =>
    skillLevelOf(roleId, skillId) >= num(skillLevel);
  jy.ReplaceSkillByIndex = (
    roleId: unknown,
    index: unknown,
    skillId: unknown,
    skillLevel: unknown
  ) => {
    const rc = roleConfig(roleId);
    if (!rc) return;
    const idx = Math.trunc(num(index));
    if (idx > (rc.skills?.length ?? 0) - 1) {
      (jy.SkillLearn as AnyFn)(roleId, skillId, skillLevel);
    } else {
      ctx.setOneMagic(num(roleId), idx, num(skillId), Math.max(1, num(skillLevel, 1)));
    }
  };
  jy.ReplaceSkill = (
    roleId: unknown,
    fromSkillId: unknown,
    toSkillId: unknown,
    skillLevel: unknown
  ) => {
    const rc = roleConfig(roleId);
    if (!rc) return;
    const idx = (rc.skills ?? []).findIndex((sk) => String(sk.skillId) === String(fromSkillId));
    if (idx >= 0) ctx.setOneMagic(num(roleId), idx, num(toSkillId), Math.max(1, num(skillLevel, 1)));
  };

  // -------------------------------------------------------------- Attribute helpers
  jy.AddAllExAttr = (roleId: unknown, count: unknown) => {
    const rid = num(roleId);
    const c = num(count);
    ctx.addQuanzhang(rid, c);
    ctx.addYujian(rid, c);
    ctx.addShuadao(rid, c);
    ctx.addQimen(rid, c);
  };
  jy.AddAllBaseAttr = (roleId: unknown, count: unknown) => {
    const rid = num(roleId);
    const c = num(count);
    ctx.addAttack(rid, c);
    ctx.addDefence(rid, c);
    ctx.addSpeed(rid, c);
  };
  jy.SNAddAttr = (roleId: unknown, upCount: unknown) => {
    const n = num(upCount);
    if (n <= 0) return;
    const g = globals();
    const addHp = num(g.GLOBAL_SN_ADD_HP);
    const addAttr = num(g.GLOBAL_SN_ADD_ATTR);
    const rid = num(roleId);
    ctx.addHp(rid, addHp * n);
    ctx.addMp(rid, addHp * n);
    ctx.addAttack(rid, addAttr * n);
    ctx.addDefence(rid, addAttr * n);
    ctx.addSpeed(rid, addAttr * n);
    ctx.addQuanzhang(rid, addAttr * n);
    ctx.addYujian(rid, addAttr * n);
    ctx.addShuadao(rid, addAttr * n);
    ctx.addQimen(rid, addAttr * n);
  };
  jy.SNLevelUp = (roleId: unknown, level: unknown) => {
    (jy.SNAddAttr as AnyFn)(roleId, num(level));
  };
  jy.AddExpAndLvUp = (roleId: unknown, exp: unknown) => {
    const e = num(exp);
    if (e > 0) ctx.addExp(num(roleId), e);
  };
  jy.ShuangXiu = (roleId: unknown) => {
    const exp = 1250;
    ctx.showToast(`获得经验值${exp}`);
    ctx.addHp(0, -10);
    ctx.addMp(num(roleId), 10);
    ctx.addExp(0, exp);
    ctx.addExp(num(roleId), exp);
    ctx.restTeam();
  };
  jy.decreaseHard = () => {
    const g = globals();
    const cur = num(g.GLOBAL_ZHOU_MU_REAL_USE);
    if (cur > 0) {
      g.GLOBAL_ZHOU_MU_REAL_USE = cur - 1;
      ctx.setFlagInt('GLOBAL_ZHOU_MU_REAL_USE', cur - 1);
    }
  };
  jy.ClampSLevel = (level: unknown) =>
    Math.max(1, Math.min(num(globals().GLOBAL_S_MAX_LEVEL, 1) || 1, num(level, 1) || 1));

  // --------------------------------------------------------------- Role-extended flags
  jy.GetRE = (roleId: unknown, key: unknown) => ctx.getFlagInt(`${luaStr(key)}_${num(roleId)}`);
  jy.SetRE = (roleId: unknown, key: unknown, value: unknown) =>
    ctx.setFlagInt(`${luaStr(key)}_${num(roleId)}`, num(value));

  jy.SetZuoyou = (roleId: unknown, zuoyou: unknown) => {
    const v = num(zuoyou);
    if (v !== 0 && v !== 1) return;
    ctx.setFlagInt(`ZUOYOU_${num(roleId)}`, v);
  };
  jy.TzCheck = (roleId: unknown) => {
    const tz = globals().GLOBAL_TZ_ROLES?.[num(roleId)];
    return !!tz && tz.tz1 === 1 && tz.tz2 === 1 && tz.tz3 === 1;
  };
  jy.zlCatch = () => {
    const count = ctx.getFlagInt(caseKey(225));
    if (count < 5) {
      (jy.ReplaceSkillByIndex as AnyFn)(513, count + 1, 1194 + count, 10);
      ctx.addWuchang(225, 10);
      ctx.setFlagInt(caseKey(225), count + 1);
    }
  };
  jy.MaxSkillCount = (role: any) => {
    const rc = roleConfig(role?.Key ?? role?.Id ?? 0);
    return 10 + num(rc?.level, 1) / 5;
  };

  // -------------------------------------------------------------- Multi-page select
  jy.LongSelect = async (roleId: unknown, chartMsg: unknown, selectTable: unknown) => {
    const options = Array.isArray(selectTable) ? selectTable.map(String) : [];
    const rid = num(roleId);
    const msg = String(chartMsg ?? '');
    if (options.length <= 4) {
      options.push('取消');
      return (await ctx.showSelectPanel(rid, msg, options)) + 1;
    }
    let page = 0;
    for (;;) {
      const pageData: string[] = [];
      let lastPage = false;
      for (let i = page * 4 + 1; i <= page * 4 + 4; i++) {
        if (i === options.length) lastPage = true;
        if (options[i - 1] === undefined) break;
        pageData.push(options[i - 1]);
        if (lastPage) break;
      }
      if (lastPage) {
        pageData.push('回第一页', '取消');
      } else {
        pageData.push('下一页');
      }
      const sel = await ctx.showSelectPanel(rid, msg, pageData);
      if (!lastPage) {
        if (sel === pageData.length - 1) page += 1;
        else if (sel < pageData.length - 1) return page * 4 + sel + 1;
      } else if (sel === pageData.length - 1) {
        return 99999;
      } else if (sel === pageData.length - 2) {
        page = 0;
      } else if (sel < pageData.length - 2) {
        return page * 4 + sel + 1;
      }
    }
  };

  // -------------------------------------------------------------------- Battle hooks
  jy.TryBattleWithConfig = async (cfg: unknown) => {
    // Scripts build a C# `CsBattleConfig`; jyx3 has no equivalent dynamic-battle object graph.
    // Accept a jyx3 DynamicBattleConfig when one is passed, otherwise report "lost".
    if (cfg && typeof cfg === 'object' && Array.isArray((cfg as any).enemies)) {
      return await ctx.tryBattleWithConfig(cfg as any);
    }
    log('TryBattleWithConfig: unsupported C# battle config ignored');
    return false;
  };
  jy.StartSBattle = async (_level: unknown) => {
    log('StartSBattle: 试炼塔战斗配置暂不支持，已跳过');
    return false;
  };

  // ------------------------------------------------------------- Video / minigames
  /**
   * 过场视频是否存在。诗酒工坊包的两个 UnityFS bundle（jy_ry_mod / jy_ry_maps）里
   * 一个 MovieTexture/VideoClip 都没有，25 处 `Video/<名字>.mp4` 全是空引用；
   * 照播会每次闪一屏黑罩。探一次记一次；探测本身失败（无 fetch/网络异常）按「存在」处理，
   * 不把真视频吞掉。
   */
  const videoAssetCache = new Map<string, boolean>();
  const hasVideoAsset = async (raw: string): Promise<boolean> => {
    const cached = videoAssetCache.get(raw);
    if (cached !== undefined) return cached;
    let ok = true;
    try {
      const url = withBasePath(resolveModAssetUrlSync(raw) || raw);
      const res = await fetch(url, { method: 'HEAD' });
      ok = res.ok;
    } catch {
      ok = true;
    }
    videoAssetCache.set(raw, ok);
    return ok;
  };
  jy.PlayMP4 = async (path: unknown) => {
    const p = String(path ?? '').trim();
    if (!p) return;
    if (!(await hasVideoAsset(p))) {
      log('PlayMP4: 过场视频资产缺失，已跳过 ' + p);
      return;
    }
    await ctx.playVideo(p);
  };
  jy.ryshuanxiu_start = () => {
    log('ryshuanxiu_start: 双修小游戏（Unity UI）在网页版不可用，已跳过');
  };
  jy.chess_start = () => {
    log('chess_start: 棋局小游戏（Unity UI）在网页版不可用，已跳过');
  };

  // --------------------------------------------------------------------- 周目 (NG+) data
  const additionKey = (key: unknown, path?: unknown): string =>
    `ADD:${path === undefined || path === null ? '' : luaStr(path)}:${luaStr(key)}`;
  jy.SaveAdditionInt = (key: unknown, value: unknown, path?: unknown) => {
    ctx.setFlagInt(additionKey(key, path), Math.trunc(num(value)));
    if (path === undefined || path === null) ctx.setFlagInt('ADDITION_EXISTS', 1);
  };
  jy.LoadAdditionInt = (key: unknown, path?: unknown): number => {
    const raw = ctx.getFlag(additionKey(key, path));
    return raw === '' ? 0 : num(raw);
  };
  jy.SaveAdditionData = (key: unknown, data: unknown, path?: unknown) => {
    ctx.setFlag(additionKey(key, path), JSON.stringify(data ?? null));
    if (path === undefined || path === null) ctx.setFlagInt('ADDITION_EXISTS', 1);
  };
  jy.LoadAdditionTable = (key: unknown, path?: unknown): unknown => {
    const raw = ctx.getFlag(additionKey(key, path));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  };

  jy.ResetAddtionData = () => {
    const g = globals();
    g.GLOBAL_ZHOU_MU = 0;
    g.GLOBAL_S_LEVEL = 0;
    g.GLOBAL_LQ_COUNT = 0;
    g.GLOBAL_S_JY_ADD_COUNT = 0;
    g.S_ITEM = {};
    ctx.setFlagInt('GLOBAL_ZHOU_MU', 0);
    ctx.setFlagInt('ADDITION_EXISTS', 0);
  };

  jy.loadGameConst = () => {
    const g = globals();
    g.GLOBAL_USEING_ITEM_ROLE_ID = -1;
    g.GLOBAL_LAST_BAG_USE_ITEM = -1;
    g.GLOBAL_IGNORE_WC_ADDTION = 0;
    g.GLOBAL_ZHOU_MU = ctx.getFlagInt('GLOBAL_ZHOU_MU');
    g.GLOBAL_ZHOU_MU_REAL_USE = ctx.getFlagInt('GLOBAL_ZHOU_MU_REAL_USE');
    g.GLOBAL_LIMIT_ARR_ADD = ctx.getFlagInt('GLOBAL_LIMIT_ARR_ADD');
    g.GLOBAL_LIMIT_HP_ADD = ctx.getFlagInt('GLOBAL_LIMIT_HP_ADD');
    g.GLOBAL_SN_ADD_ATTR = ctx.getFlagInt('GLOBAL_SN_ADD_ATTR');
    g.GLOBAL_SN_ADD_HP = ctx.getFlagInt('GLOBAL_SN_ADD_HP');
    g.GLOBAL_CONSLE_DISABLE = ctx.getFlagInt('GLOBAL_CONSLE_DISABLE');
    g.GLOBAL_CONSOLE_HIDE = ctx.getFlagInt('GLOBAL_CONSOLE_HIDE');
    g.GLOBAL_MONSTER_ID = ctx.getFlagInt('GLOBAL_MONSTER_ID');
    g.GLOBAL_MONSTER_OWNER_ID = ctx.getFlagInt('GLOBAL_MONSTER_OWNER_ID');
    g.SAVE_S_LEVEL = ctx.getFlagInt('SAVE_S_LEVEL');
    if (num(g.GLOBAL_MONSTER_ID) === 0) {
      g.GLOBAL_MONSTER_ID = -1;
      g.GLOBAL_MONSTER_OWNER_ID = -1;
    }
    if (num(g.GLOBAL_ZHOU_MU) > 0 && num(g.GLOBAL_ZHOU_MU_REAL_USE) === 0) {
      g.GLOBAL_ZHOU_MU_REAL_USE = g.GLOBAL_ZHOU_MU;
      ctx.setFlagInt('GLOBAL_ZHOU_MU_REAL_USE', num(g.GLOBAL_ZHOU_MU_REAL_USE));
    }
    g.GLOBAL_JC_ROLES = (jy.LoadAdditionTable as AnyFn)('ROLES') ?? {};
    g.GLOBAL_TZ_ROLES = (jy.LoadAdditionTable as AnyFn)('TZ_ROLES') ?? {};
    g.GLOBAL_LQ_COUNT = (jy.LoadAdditionInt as AnyFn)('GLOBAL_LQ_COUNT');
    g.GLOBAL_S_LEVEL = (jy.LoadAdditionInt as AnyFn)('GLOBAL_S_LEVEL');
    g.GLOBAL_S_JY_ADD_COUNT = (jy.LoadAdditionInt as AnyFn)('GLOBAL_S_JY_ADD_COUNT');
    g.S_ITEM = (jy.LoadAdditionTable as AnyFn)('S_ITEM') ?? {};
    g.GLOBAL_ROLE_BATTLE_ONCE = 0;
    g.ROLE_BATTLE_ONCE_IDS = {};
    g.ROLE_BATTLE_ONCE_EXCEPT = {};
    g.GLOBAL_BATTLE_LAST_USE_SKILLID = {};
    (jy.refreshConsleShow as AnyFn)();
  };

  jy.startInitGameConst = () => {
    const g = globals();
    g.SAVE_S_LEVEL = g.GLOBAL_S_LEVEL ?? 0;
    ctx.setFlagInt('SAVE_S_LEVEL', num(g.SAVE_S_LEVEL));
    ctx.setFlagInt('GLOBAL_ZHOU_MU', num(g.GLOBAL_ZHOU_MU));
    ctx.setFlagInt('GLOBAL_ZHOU_MU_REAL_USE', num(g.GLOBAL_ZHOU_MU));
    ctx.setFlagInt('GLOBAL_CONSLE_DISABLE', num(g.GLOBAL_BETA_VERSION) === 1 ? 0 : 1);
    ctx.setFlagInt('GLOBAL_CONSOLE_HIDE', num(g.GLOBAL_CONSOLE_HIDE));
    ctx.setFlagInt('GLOBAL_MONSTER_ID', -1);
    ctx.setFlagInt('GLOBAL_MONSTER_OWNER_ID', -1);
    (jy.loadGameConst as AnyFn)();
  };

  jy.RestoreTzData = () => {
    const g = globals();
    const tz = (jy.LoadAdditionTable as AnyFn)('TZ_ROLES');
    if (tz) g.GLOBAL_TZ_ROLES = tz;
  };

  jy.initSceneStatus = (lineId: unknown) => {
    const line = num(lineId);
    for (const m of rows('v1cfg_map')) {
      const allowed = num(m[`Line${line}`]) === 0;
      (jy.SetSceneCanIn as AnyFn)(m.Id, allowed);
    }
  };
  jy.SetSceneCanIn = (mapId: unknown, condition: unknown) => {
    // Same key/shape the engine reads (GameRuntimeData.SetSceneEntraceCondition): 0 = 可进入.
    ctx.setFlagInt(`SceneEntraceCondition_${num(mapId)}`, condition ? 0 : 1);
  };
  jy.refreshConsleShow = () => {
    const g = globals();
    g.GLOBAL_CONSOLE_ENABLE = num(g.GLOBAL_CONSOLE_HIDE) === 0;
  };
  jy.RefreshTopBarHard = () => {
    /* UI-only in the original Unity client. */
  };
  jy.initInStart = () => {
    const g = globals();
    for (const key of ['DC', 'CT', 'JG']) g[`RANDOM_SEED_${key}`] = 50;
    ctx.setFlagInt('DGK', 5000);
    (jy.initSceneStatus as AnyFn)(0);
    g.GLOBAL_XK_SHOW_TYPE = 0;
  };

  jy.increasePlayer = () => {
    const g = globals();
    if (num(g.GLOBAL_ZHOU_MU) < 1) return;
    log('increasePlayer: 周目继承属性在网页版暂未实现');
  };
  jy.increaseBoss = () => {
    const g = globals();
    if (num(g.GLOBAL_ZHOU_MU) < 1) return;
    log('increaseBoss: 周目敌人强化在网页版暂未实现');
  };
  jy.GetSItem = () => {
    log('GetSItem: 传世物品发放暂未实现');
  };
  jy.initZhouMuData = () => {
    const g = globals();
    if (num(g.GLOBAL_ZHOU_MU) < 1) return;
    log('initZhouMuData: 周目玉佩奖励暂未实现');
  };
  jy.ZhoumuAddCalc = () => {
    const g = globals();
    const z = num(g.GLOBAL_ZHOU_MU);
    g.GLOBAL_LIMIT_ARR_ADD = z * 200;
    g.GLOBAL_LIMIT_HP_ADD = z * 1000;
    if (z < 10) {
      g.GLOBAL_SN_ADD_ATTR = (z + 1) * 8;
      g.GLOBAL_SN_ADD_HP = (z + 1) * 50;
    } else {
      g.GLOBAL_SN_ADD_ATTR = 80 + (z - 9);
      g.GLOBAL_SN_ADD_HP = 500 + (z - 9) * 5;
    }
    ctx.setFlagInt('GLOBAL_LIMIT_ARR_ADD', num(g.GLOBAL_LIMIT_ARR_ADD));
    ctx.setFlagInt('GLOBAL_LIMIT_HP_ADD', num(g.GLOBAL_LIMIT_HP_ADD));
    ctx.setFlagInt('GLOBAL_SN_ADD_ATTR', num(g.GLOBAL_SN_ADD_ATTR));
    ctx.setFlagInt('GLOBAL_SN_ADD_HP', num(g.GLOBAL_SN_ADD_HP));
  };

  jy.AddLq = (lqCount: unknown) => {
    const g = globals();
    const n = num(lqCount);
    g.GLOBAL_LQ_COUNT = num(g.GLOBAL_LQ_COUNT) + n;
    (jy.SaveAdditionInt as AnyFn)('GLOBAL_LQ_COUNT', g.GLOBAL_LQ_COUNT);
    ctx.showToast(n > 0 ? `获得灵气${n}点` : `失去灵气${-n}点`);
  };
  jy.HasSItem = (itemId: unknown) => {
    const items = globals().S_ITEM ?? {};
    return Object.values(items).some((v) => num(v) === num(itemId));
  };
  jy.SaveNewSLevel = (lqRewardCount: unknown) => {
    (jy.AddLq as AnyFn)(lqRewardCount);
    (jy.SaveAdditionInt as AnyFn)('GLOBAL_S_LEVEL', globals().GLOBAL_S_LEVEL);
  };
  jy.OpenSShop = async (shopId: unknown) => {
    globals().GLOBAL_S_SHOP_ID = shopId;
    await ctx.openShop(num(shopId));
  };

  jy.NxTalk = async () => {
    const talks = globals().NX_TALK;
    const total = Array.isArray(talks) ? talks.length : 0;
    let index = ctx.getFlagInt('南贤对话序号');
    if (index === 0) index = 1;
    if (index > total) {
      await ctx.talk(73, '我已经没有什么可以告诉你的了，剩下的需要靠你自己努力了。');
    } else {
      await ctx.talk(73, String((talks as unknown[])[index - 1]));
      ctx.setFlagInt('南贤对话序号', index + 1);
    }
  };

  jy.gambleResult = (betCount: unknown) => {
    const bet = num(betCount);
    let ku = ctx.getFlagInt('DGK');
    let rate = 50;
    if (ku - bet > 10000) rate = 80;
    else if (ku - bet > 5000) rate = 70;
    else if (ku - bet > 3000) rate = 60;
    else if (ku - bet > 0) rate = 50;
    else if (ku - bet > -1000) rate = 40;
    else if (ku - bet > -2000) rate = 30;
    else if (ku - bet > -4000) rate = 20;
    else if (ku - bet > -7000) rate = 10;
    else if (ku - bet > -10000) rate = 4;
    else rate = 2;
    if (bet === 100) rate = Math.min(80, rate * 2);
    const ran = ctx.randomInt(0, 99);
    const win = ran < rate;
    ku = win ? ku - bet : ku + bet;
    ctx.setFlagInt('DGK', ku);
    return win;
  };

  jy.GetDistinctRandomNum = (min: unknown, max: unknown, count: unknown) => {
    const lo = num(min);
    const hi = num(max);
    const n = num(count);
    const pool: number[] = [];
    for (let i = lo; i <= hi; i++) pool.push(i);
    const result: number[] = [];
    for (let i = 0; i < n && pool.length > 0; i++) {
      const idx = ctx.randomInt(0, pool.length - 1);
      result.push(pool.splice(idx, 1)[0]);
    }
    return result;
  };
  jy.RyRandom = (probability: unknown) => ctx.randomInt(1, 100) <= num(probability);
  jy.RyStrSplit = (input: unknown, sep: unknown) => {
    const s = luaStr(input);
    const sp = sep === undefined || sep === null ? '%s' : luaStr(sep);
    return s.split(sp).filter((x) => x.length > 0);
  };
  jy.AddFor30Da = () => {
    ctx.addItem(2080, 1);
    ctx.addItem(2125, 1);
    ctx.addItem(174, num(globals().GLOBAL_ZHOU_MU) * 500);
  };

  // --------------------------------------------------- Systems without a web equivalent
  jy.LeaveOthers = () => {
    log('LeaveOthers: 队伍筛选暂未支持');
  };
  jy.AutoLeaveOthers = () => {
    log('AutoLeaveOthers: 队伍筛选暂未支持');
  };
  jy.CheckOthersInTeam = () => false;
  jy.PoisonAllTeam = (_value: unknown) => {
    log('PoisonAllTeam: 暂未支持');
  };
  // Ported 1:1 from rybridge.lua initLine(lineId): the 5 route branches (scene entry rules, NPC
  // show/hide, event rewrites, 邪线 boss buffs). The op table is generated from the Lua source
  // (jyRyLineInitData.ts).
  jy.initLine = async (lineId: unknown) => {
    const line = num(lineId);
    ctx.setFlagInt(caseKey(2), line);
    for (const op of RY_LINE_INIT_OPS[line] ?? []) {
      if (op.t === 'sceneStatus') (jy.initSceneStatus as AnyFn)(line);
      else if (op.t === 'boss5') (jy.increaseBossForLine5 as AnyFn)();
      else if (op.t === 'obj') ctx.replaceSceneObject(op.scene, op.path, op.state);
      else await (jy.RyModifyEvent as AnyFn)(...op.args);
    }
  };
  jy.increaseBossForLine5 = () => {
    for (const [fn, ...args] of RY_LINE5_BOSS_OPS) {
      const rid = args[0];
      const n = args[1] ?? 0;
      switch (fn) {
        case 'AddHp': ctx.addHp(rid, n); break;
        case 'AddMp': ctx.addMp(rid, n); break;
        case 'AddSpeed': ctx.addSpeed(rid, n); break;
        case 'AddHeal': ctx.addHeal(rid, n); break;
        case 'AddAttack': ctx.addAttack(rid, n); break;
        case 'AddWuchang': ctx.addWuchang(rid, n); break;
        case 'AddYujian': ctx.addYujian(rid, n); break;
        case 'AddAllBaseAttr': (jy.AddAllBaseAttr as AnyFn)(rid, n); break;
        case 'AddAllExAttr': (jy.AddAllExAttr as AnyFn)(rid, n); break;
        case 'ReplaceSkillByIndex': (jy.ReplaceSkillByIndex as AnyFn)(...args); break;
        default: log(`increaseBossForLine5: 未映射 ${fn}`);
      }
    }
  };
  jy.LearnByItem = () => {
    log('LearnByItem: 暂未支持');
  };
  jy.RoleLevelUpSpecial = () => {
    log('RoleLevelUpSpecial: 暂未支持');
  };
  jy.SaveZhouMuAndBackToMenu = async () => {
    await ctx.talk(0, '开始保存周目数据，请勿关闭游戏……');
    await ctx.talk(0, '周目信息保存完毕，返回主菜单后，选择‘开始周目’进入下一周目游戏。');
    ctx.backToMainMenu();
  };
  jy.BackToMainMenu = () => {
    ctx.backToMainMenu();
  };

  // Unknown legacy/Unity-only API names (dynamic battle object graphs, `role.Recover`…) degrade to a
  // logged no-op instead of a hard TypeError that would abort the whole event script.
  const warned = new Set<string>();
  return new Proxy(jy, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string' || prop in target) return Reflect.get(target, prop, receiver);
      if (prop === 'then' || prop === 'toJSON' || prop === 'constructor') return undefined;
      return () => {
        if (!warned.has(prop)) {
          warned.add(prop);
          console.warn(`[jyx2Compat] 未实现的 Lua API: ${prop}(…) — 已按空操作处理`);
        }
        return undefined;
      };
    },
  });
}

/**
 * Installs the `CS` / `Jyx2` object shims (Unity/C# API surface the old Lua scripts
 * poke at) into `ctx.luaGlobals`. Idempotent.
 */
export function installJyx2GlobalShims(ctx: StoryContext, opts: Jyx2CompatOptions = {}): void {
  const g: Globals = (ctx.luaGlobals ??= {});
  if (g.CS) return;
  const num = (v: unknown, d = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const findRow = (tableId: string, id: unknown): Record<string, any> | undefined => {
    const n = num(id, NaN);
    if (Number.isNaN(n)) return undefined;
    return (opts.getTableRows?.(tableId) ?? []).find((r) => Number(r.Id) === n) as
      | Record<string, any>
      | undefined;
  };

  const playerProxy: Record<string, any> = {
    get Name() {
      return ctx.getRoleConfig?.(0)?.name ?? '';
    },
    get Level() {
      return ctx.getRoleConfig?.(0)?.level ?? 1;
    },
    get MaxHp() {
      return ctx.getRoleConfig?.(0)?.maxHp ?? 0;
    },
    get MaxMp() {
      return ctx.getRoleConfig?.(0)?.maxMp ?? 0;
    },
    get Wugongs() {
      return ctx.getRoleConfig?.(0)?.skills ?? [];
    },
    Clone: () => ({ ...playerProxy }),
  };

  const runtimeInstance: Record<string, any> = {
    Player: playerProxy,
    GetRole: (id: unknown) => {
      const rid = num(id);
      const base: Record<string, unknown> = { Id: rid, Key: rid };
      const snapshot = (): Record<string, unknown> | null => {
        const r = ctx.getRoleRuntime?.(rid);
        return r ? (r as unknown as Record<string, unknown>) : null;
      };
      // V1 `CS.Jyx2.GameRuntimeData.Instance:GetRole(id)` is a live RoleInstance: the item
      // afterScrpit scripts read AND write it (`role.IQ = IQ`). Property names are PascalCase.
      const V1_ATTR: Record<string, string> = {
        IQ: 'iq', Hp: 'hp', MaxHp: 'maxHp', Mp: 'mp', MaxMp: 'maxMp', Tili: 'tili',
        Heal: 'heal', UsePoison: 'usePoison', DePoison: 'dePoison', AntiPoison: 'antiPoison',
        Attack: 'attack', Defence: 'defence', Qinggong: 'qinggong',
        Quanzhang: 'quanzhang', Yujian: 'yujian', Shuadao: 'shuadao', Qimen: 'qimen', Anqi: 'anqi',
        Wuxuechangshi: 'wuxuechangshi', Pinde: 'pinde', Shengwang: 'shengwang',
        AttackPoison: 'attackPoison', Level: 'level', Exp: 'exp', Hurt: 'hurt', Poison: 'poison',
        HpInc: 'hpInc',
      };
      // V1 RoleInstance views (item afterScrpit scripts read these): Portrait Data.Pic, the
      // 修炼 slot (Xiulianwupin), equipment ids (Weapon/Armor), the skill list as C#-like
      // `List<SkillInstance>` (Count / RemoveAt / skill.GetLevel…), plus the mutators they call.
      const skillViews = (skills: Array<{ skillId: string; level?: number; exp?: number }> | undefined) => {
        const list: any[] = (skills ?? []).map((sk) => {
          const sid = num(sk.skillId);
          const lv = num(sk.level, 1);
          const view: Record<string, any> = {
            Key: sid,
            Id: sid,
            skillId: String(sk.skillId ?? ''),
            level: lv,
            Level: lv,
            exp: num(sk.exp),
            Name: String(findRow('v1cfg_skill', sid)?.Name ?? ''),
            GetLevel: () => lv,
            GetSkill: () => view,
            ResetSkill: () => {},
          };
          return view;
        });
        Object.defineProperty(list, 'Count', { get: () => list.length, enumerable: false });
        (list as any).RemoveAt = (index: unknown) => {
          const i = Math.trunc(num(index));
          if (i < 0 || i >= list.length) return;
          const cur = ctx.getRoleRuntime?.(rid);
          const next = (cur?.skills ?? []).filter((_, k) => k !== i).map((s) => ({ ...s }));
          ctx.setRoleRuntimeField?.(rid, 'skills', next);
        };
        return list;
      };
      return new Proxy(base, {
        get(t, prop) {
          if (typeof prop !== 'string') return Reflect.get(t, prop);
          if (prop in t) return Reflect.get(t, prop);
          const rt = snapshot();
          if (prop === 'Name') return (rt?.name as string) ?? ctx.getRoleConfig?.(rid)?.name ?? '';
          if (prop === 'MpType') return rt?.mpType === 'yin' ? 0 : rt?.mpType === 'yang' ? 1 : 2;
          if (prop === 'Zuoyouhubo') return rt?.zuoyouhubo ? 1 : 0;
          if (prop === 'Data') return { Pic: (rt?.portraitId as string) ?? '', Name: rt?.name ?? '' };
          if (prop === 'Xiulianwupin') {
            const v = rt?.xiulianItemId;
            return v === undefined || v === null || v === '' ? -1 : num(v, -1);
          }
          if (prop === 'Weapon') return rt?.weaponId ? num(rt.weaponId) : -1;
          if (prop === 'Armor') return rt?.armorId ? num(rt.armorId) : -1;
          if (prop === 'Wugongs') return skillViews(rt?.skills as any);
          if (prop === 'Recover') {
            return () => {
              const cur = snapshot();
              if (!cur) return;
              ctx.setRoleRuntimeField?.(rid, 'hp', num(cur.maxHp));
              ctx.setRoleRuntimeField?.(rid, 'mp', num(cur.maxMp));
            };
          }
          if (prop === 'LimitAllAttrs' || prop === 'ResetSkillCasts') return () => {};
          if (prop === 'GetWeaponProperty' || prop === 'GetArmorProperty') {
            const slot = prop === 'GetWeaponProperty' ? 'weaponId' : 'armorId';
            return (name: unknown) => {
              const cur = snapshot();
              const idRaw = cur?.[slot];
              const row = idRaw ? findRow('v1cfg_item', num(idRaw)) : undefined;
              return row ? num(row[luaStr(name)]) : 0;
            };
          }
          const key = V1_ATTR[prop];
          if (key) return rt?.[key] ?? 0;
          return undefined;
        },
        set(t, prop, value) {
          if (typeof prop !== 'string') return true;
          if (prop === 'Id' || prop === 'Key') {
            Reflect.set(t, prop, value);
            return true;
          }
          if (prop === 'MpType') {
            ctx.setPersonMpPro?.(rid, num(value));
            return true;
          }
          if (prop === 'Zuoyouhubo') {
            ctx.setRoleRuntimeField?.(rid, 'zuoyouhubo', num(value) !== 0);
            return true;
          }
          if (prop === 'Xiulianwupin') {
            const n = num(value, -1);
            ctx.setRoleRuntimeField?.(rid, 'xiulianItemId', n >= 0 ? String(n) : undefined);
            return true;
          }
          if (prop === 'Weapon' || prop === 'Armor') {
            const n = num(value, 0);
            ctx.setRoleRuntimeField?.(rid, prop === 'Weapon' ? 'weaponId' : 'armorId', n > 0 ? String(n) : undefined);
            return true;
          }
          const key = V1_ATTR[prop];
          if (key) {
            ctx.setRoleRuntimeField?.(rid, key, num(value));
            return true;
          }
          Reflect.set(t, prop, value);
          return true;
        },
      });
    },
    GetItemCount: (id: unknown) => (ctx.getItemCount ? ctx.getItemCount(num(id)) : ctx.haveItem(num(id)) ? 1 : 0),
    IsRoleInTeam: (id: unknown) => ctx.inTeam(num(id)),
    GetTeamMembersCount: () => ctx.getTeamMembersCount(),
    GetTeamId: () => [],
  };

  g.CS = {
    StoryEngine: {
      DisplayPopInfo: (msg: unknown) => ctx.showToast(String(msg ?? '')),
      BlockPlayerControl: false,
    },
    LevelMaster: {
      IsInBattle: false,
      IsInWorldMap: false,
      GetCurrentGameMap: () => ({ GetShowName: () => ctx.sceneId }),
    },
    Jyx2: {
      GameRuntimeData: { Instance: runtimeInstance },
      Jyx2LuaBridge: {
        NPCGetItem: (rid: unknown, itemId: unknown, count: unknown) =>
          ctx.npcGetItem(num(rid), num(itemId), num(count)),
        jyx2_GetFlagInt: (k: unknown) => ctx.getFlagInt(String(k)),
        Leave: (rid: unknown) => ctx.leave(num(rid)),
      },
      JYX2EventContext: { current: { currentItemId: (ctx as any).useItemId ?? -1 } },
      CsBattleConfig: () => ({ DynamicEnemies: { Add: () => {} }, InitForDynamicData: () => {} }),
      RoleInstance: (id: unknown) => ({
        Id: num(id),
        Key: 0,
        Weapon: 0,
        Armor: 0,
        Wuxuechangshi: 0,
        Wugongs: [],
        Recover: () => {},
      }),
      SkillInstance: (id: unknown) => ({ Key: num(id), Level: 0 }),
      RuntimeEnvSetup: { CurrentModConfig: { IsConsoleEnable: true, BattleTimeScale: 1 } },
    },
    UnityEngine: { GameObject: { Find: () => undefined } },
    System: { String: 'string' },
    MessageBox: {
      ConfirmOrCancel: (msg: unknown, onOk?: () => void, onCancel?: () => void) => {
        const prompt = String(msg ?? '').replace(/<[^>]+>/g, '').trim();
        void (async () => {
          const ok = await ctx.showYesOrNoSelectPanel(prompt);
          try {
            if (ok) onOk?.();
            else onCancel?.();
          } catch (err) {
            console.error('[jy_ry] MessageBox callback failed', err);
          }
        })();
      },
    },
  };

  const configMgr = {
    Item: new Proxy({}, { get: (_t, k) => findRow('v1cfg_item', k) }),
    Skill: new Proxy({}, { get: (_t, k) => findRow('v1cfg_skill', k) }),
    Case: new Proxy({}, { get: (_t, k) => findRow('v1cfg_case', k) }),
    Map: new Proxy({}, { get: (_t, k) => findRow('v1cfg_map', k) }),
    Character: new Proxy({}, { get: (_t, k) => findRow('v1cfg_character', k) }),
  };
  g.Jyx2 = { ConfigMgr: configMgr };
}
