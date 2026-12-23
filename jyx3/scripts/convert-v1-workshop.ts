/**
 * Convert a V1.x (Unity/xLua) Steam Workshop MOD into a 2.0 local MOD project.
 *
 * Unlike `convert-roguelike-workshop.ts` (whose scenes are the archived built-in ones), this takes
 * everything from the MOD's own AssetBundles, unpacked and converted beforehand:
 *   --src <dir>       unpacked `Assets/Mods/<id>` (lua/ka*.lua, configs/lua/*.lua, modsetting.json)
 *   --scenes <dir>    the MOD's scenes exported as `<scene>.glb` + `<scene>.meta.json` (+ textures)
 *   --scripts <dir>   the MOD's TypeScript `scripts/` tree (compiled story events, rules, panels)
 *   --assets <dir>    MOD media to ship under `assets/` (portraits, icons, models, audio, video, ui)
 *   --models <file>   models_report.json: { characters: { id: { gltfUrl } }, modelProfiles }
 *   --displays <file> skill-displays.json keyed by skill id (battle presentation per skill)
 *   --media <file>    media_report.json: { heads: { id: path }, items: { id: path }, titleBg? }
 *
 * Every V1 config table is also kept whole as a custom table `v1cfg_<table>` (all original
 * columns, row id = Id) for the MOD's compatibility layer.
 *
 * Usage (from jyx3/):
 *   pnpm exec tsx scripts/convert-v1-workshop.ts --src <dir> --scenes <dir> --scripts <dir>
 *     --assets <dir> --out local-mods/<id> [--id <mod id>] [--name <name>] [--author <author>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { serializeModToProjectFiles } from '../src/core/mod/modProjectFormat';
import { validateMod } from '../src/core/mod/validateMod';
import type { CustomFieldDef, CustomTableDef, ModPackage, ModRules, SkillDef } from '../src/core/schema/modSchema';
import { buildJyxModPackage } from './import-jyx2';
import { writeProjectToDisk } from './localWorkspaceServer';
import { loadV1ConfigTablesRaw, type V1ConfigTable } from './v1ConfigTables';

const DISPLAY_FIELDS = [
  'animationDelay', 'duration', 'behitDelay', 'weaponCode', 'isGhostShadowOn', 'ghostShadowColor',
  'audio', 'audioDelay', 'audio2', 'audioDelay2', 'castVfx', 'blockVfx', 'blockVfxAdd',
] as const;

function flag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

function readJson<T>(file: string | undefined): T | null {
  if (!file || !fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^﻿/, '')) as T;
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function inferFieldType(values: unknown[]): CustomFieldDef['type'] {
  const present = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (present.length === 0) return 'string';
  if (present.every((v) => typeof v === 'number')) return 'number';
  if (present.every((v) => typeof v === 'boolean')) return 'boolean';
  if (present.every((v) => typeof v === 'string')) return 'string';
  return 'json';
}

/** Every V1 config table, all columns, as `v1cfg_<table>` (row id = Id, deduplicated). */
function buildFullConfigTables(tables: V1ConfigTable[]): CustomTableDef[] {
  return tables.map((table) => {
    const fields: CustomFieldDef[] = table.fields.map((key) => ({
      key,
      label: key,
      type: inferFieldType(table.rows.map((r) => r[key])),
    }));
    const seen = new Map<string, number>();
    const rows = table.rows.map((r) => {
      const base = String(r.Id ?? '');
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const row: Record<string, unknown> = { id: n === 0 ? base : `${base}#${n}` };
      for (const f of fields) row[f.key] = r[f.key] ?? null;
      return row as CustomTableDef['rows'][number];
    });
    return {
      id: `v1cfg_${table.name.toLowerCase()}`,
      name: `V1 ${table.name}`,
      description: `V1.x 配置表 ${table.name} 原样保留（全部列，行 id = Id），供 MOD 兼容层读取。`,
      fields,
      rows: rows.filter((r) => r.id !== ''),
    };
  });
}

interface ModSettingDump {
  ModId?: string;
  ModName?: string;
  Author?: string;
  Desc?: string;
  Version?: string;
  PlayerName?: string;
  AutoBattleOnly?: number;
  BattleTimeScale?: number;
  StoryIdNameFixes?: Array<{ Id: number; Name: string }>;
}

interface ModelsReport {
  characters?: Record<string, { gltfUrl?: string }>;
  modelProfiles?: NonNullable<ModPackage['modelProfiles']>;
  /** MOD-only weapons and where each model holds them (glTF transform under the hand bone). */
  modWeapons?: Array<{
    url?: string | null;
    builtinWeaponId?: string;
    uses?: Array<{
      characters?: number[];
      partId?: number;
      attach?: { bone?: string; position?: number[]; quaternion?: number[]; scale?: number[] };
    }>;
  }>;
}

interface MediaReport {
  /** Head id -> MOD asset path, or the sentinel `builtin` (the built-in bank already has it). */
  heads?: Record<string, string>;
  /** Same as `heads`; the media extractor writes this key. */
  head?: Record<string, string>;
  /** Character id -> MOD head asset path (or `builtin`), resolved through the V1 role's head id. */
  characterPortraits?: Record<string, string>;
  /** Item id -> MOD icon asset path, or `builtin`. */
  items?: Record<string, string>;
  titleBg?: string;
  titleLogo?: string;
  musics?: Record<string, string>;
}

/** V1 `GameConst.ProItemDic` ids → the engine zh-CN message keys that label the same attribute. */
const V1_PRO_ITEM_TERMS: Record<string, string[]> = {
  '1': ['内力'], '2': ['武力', '攻击力'], '3': ['轻功'], '4': ['防御'], '5': ['生命'], '6': ['医疗'],
  '7': ['使毒', '用毒'], '8': ['解毒'], '9': ['拳掌'], '10': ['剑术', '御剑'], '11': ['刀术', '耍刀'],
  '12': ['暗器'], '18': ['武力', '攻击力'], '19': ['抗毒'], '20': ['奇门', '特殊兵器', '特殊'],
  '21': ['武学常识', '武学'], '22': ['品德'], '25': ['资质'],
};

/**
 * V1 MODs rename attributes at init (`local p = CS.GameConst.ProItemDic:get_Item("2")`,
 * `p.Name = "攻击"`). Collect those renames as zh-CN `uiTerms` so the engine UI shows them.
 */
function collectProItemRenames(luaDir: string): Record<string, string> {
  const terms: Record<string, string> = {};
  if (!fs.existsSync(luaDir)) return terms;
  for (const file of fs.readdirSync(luaDir)) {
    if (!file.endsWith('.lua')) continue;
    const src = fs.readFileSync(path.join(luaDir, file), 'utf-8');
    const vars = new Map<string, string>();
    for (const m of src.matchAll(/local\s+(\w+)\s*=\s*CS\.GameConst\.ProItemDic:get_Item\("(\d+)"\)/g)) vars.set(m[1], m[2]);
    for (const m of src.matchAll(/(\w+)\.Name\s*=\s*"([^"]+)"/g)) {
      const id = vars.get(m[1]);
      for (const key of (id && V1_PRO_ITEM_TERMS[id]) || []) if (key !== m[2]) terms[key] = m[2];
    }
  }
  return terms;
}

/**
 * V1 scene triggers (`Level/Triggers/<n>`) are independent colliders: their `m_EventTargets` only get
 * highlighted (GameEventManager), hiding a target never disables the trigger. The importer binds
 * each trigger to its target node, so when several triggers name one NPC node, the far ones become
 * "the NPC" too: hiding that NPC (jyx2_ReplaceSceneObject) silently disabled them, and their
 * ModifyEvent changes (e.g. 河洛客栈 18 -> 2010) never fired. Keep the node only on the trigger that
 * stands on it; the others become plain interaction points.
 */
function detachBorrowedEventTargets(scenes: ModPackage['scenes'], sceneDir: string): number {
  let detached = 0;
  for (const sc of scenes) {
    if (!sc.sceneMetaUrl || !sceneDir) continue;
    const meta = readJson<{ dynamicMarkers?: Array<{ path: string; x: number; z: number }> }>(
      path.join(sceneDir, path.basename(sc.sceneMetaUrl))
    );
    const nodes = new Map<string, { x: number; z: number }>();
    for (const d of meta?.dynamicMarkers ?? []) if (!nodes.has(d.path)) nodes.set(d.path, d);
    const onNode = (npc: (typeof sc.npcs)[number]) =>
      (npc.targetNodePaths ?? []).some((p) => {
        const n = nodes.get(p);
        return n && Math.hypot(n.x - npc.position.x, n.z - npc.position.z) <= (npc.interactRadius ?? 1.6) + 2;
      });
    const borrowed = sc.npcs.filter(
      (npc) =>
        !npc.gltfUrl &&
        npc.targetNodePaths?.some((p) => nodes.has(p)) &&
        !onNode(npc) &&
        sc.npcs.some((o) => o !== npc && o.targetNodePaths?.some((p) => npc.targetNodePaths!.includes(p)) && onNode(o))
    );
    for (const npc of borrowed) {
      delete npc.targetNodePaths;
      npc.entityKind = 'object';
      npc.embeddedInScene = true;
      detached++;
    }
  }
  return detached;
}

/**
 * jyx2 的 `jyx2_ReplaceSceneObject(scene, path, state)` 走 `GameObject.Find("Level/" + path)`：
 * 一条层级路径只命中一个节点（同名节点也只管第一个）。V1 场景 meta 里多个事件常共用同一条
 * `targetNodePaths`（例: 河洛客栈 17/18/19 三个「丐帮弟子」）；网页引擎按路径匹配 NPC，会把同名
 * NPC 一起藏掉（2008 藏小乞丐时连 2010 的入口也一起没了，剧情卡死）。
 * 这里对齐原版单对象语义：同一条路径只留给最先出现（meta.events 顺序）的那一个 NPC。
 */
function dedupeSharedTargetPaths(scenes: ModPackage['scenes']): number {
  let stripped = 0;
  for (const sc of scenes) {
    const claimed = new Set<string>();
    for (const npc of sc.npcs) {
      const paths = npc.targetNodePaths;
      if (!paths || paths.length === 0) continue;
      const remain = paths.filter((p) => !claimed.has(p));
      for (const p of remain) claimed.add(p);
      if (remain.length === paths.length) continue;
      if (remain.length === 0) delete npc.targetNodePaths;
      else npc.targetNodePaths = remain;
      stripped++;
    }
  }
  return stripped;
}

/**
 * 诗酒芳华录 (jy_ry) 场景补丁 —— 该 MOD 的 3D 场景借用了 jyx2 的 GLB 池，V1 场景 meta 里
 * 有些剧情槽没有可落的节点：dedupeSharedTargetPaths 剥掉共享路径后变成「无路径 + embedded」，
 * 引擎把无路径 NPC 当成「已烘焙进 GLB」→ 只剩隐形交互圈（能对话、画面没人）。
 * 河洛客栈 18 号槽就是 2010「黄蓉入队」的入口：2008 给完银子后
 * `ReplaceSceneObject("NPC/黄蓉","1")` 才该让她现身，所以按脚本里的节点名把它补成
 * 黄蓉 的独立模型槽（默认隐藏，显隐交给脚本的 ReplaceSceneObject）。
 */
function applyJyRySceneFixups(pkg: ModPackage): number {
  if (pkg.meta.id !== 'jy_ry') return 0;
  const scene = pkg.scenes.find((s) => s.id === '1');
  const slot = scene?.npcs.find((n) => n.id === 'npc_1_18_21');
  if (!slot || slot.eventIndex !== 18) return 0;
  slot.characterId = '56';
  slot.displayName = '黄蓉';
  slot.gltfUrl = pkg.characters.find((c) => c.id === '56')?.gltfUrl ?? '/assets/jyx2-3d/models/Huangrong.glb';
  slot.hiddenByDefault = true;
  slot.embeddedInScene = false;
  slot.targetNodePaths = ['NPC/黄蓉', 'NPC/黄蓉2'];
  return 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const jyx3Root = process.cwd();
  const srcArg = flag(args, '--src');
  const outArg = flag(args, '--out');
  if (!srcArg || !outArg) {
    throw new Error('用法: convert-v1-workshop --src <解包目录> --out local-mods/<id> [--scenes <dir>] [--scripts <dir>] [--assets <dir>]');
  }
  const srcDir = path.resolve(srcArg);
  const outDir = path.resolve(jyx3Root, outArg);
  const sceneDir = flag(args, '--scenes') ? path.resolve(flag(args, '--scenes')!) : '';
  const scriptsDir = flag(args, '--scripts') ? path.resolve(flag(args, '--scripts')!) : '';
  const assetsDir = flag(args, '--assets') ? path.resolve(flag(args, '--assets')!) : '';
  const configDir = path.join(srcDir, 'configs', 'lua');
  if (!fs.existsSync(configDir)) throw new Error(`缺少配置表目录: ${configDir}`);

  const setting = readJson<ModSettingDump>(path.join(srcDir, 'modsetting.json')) ?? {};
  const modId = flag(args, '--id') ?? path.basename(outDir);
  // V1 lets hooks raise caps far past the classic 999 / 100 limits; the MOD's own
  // `rpg.limitAttrs` rule enforces its real caps, so the engine defaults stay out of the way.
  const rules: ModRules = {
    maxSkillLevel: 10,
    maxTeamSize: 30,
    maxBattlePartySize: 30,
    defaultMaxLevel: 999,
    attrCaps: {
      maxHp: 999999, maxMp: 999999, attack: 99999, defence: 99999, qinggong: 99999, iq: 9999,
      heal: 9999, usePoison: 9999, dePoison: 9999, antiPoison: 9999, quanzhang: 9999,
      yujian: 9999, shuadao: 9999, qimen: 9999, anqi: 9999, wuxuechangshi: 9999, pinde: 9999,
      shengwang: 9999, attackPoison: 9999,
    },
  };

  const pkg = await buildJyxModPackage({
    modFolder: 'JYX2',
    modId,
    modName: flag(args, '--name') ?? setting.ModName ?? modId,
    modAuthor: flag(args, '--author') ?? setting.Author ?? '',
    modDesc: flag(args, '--desc') ?? setting.Desc ?? '',
    tags: ['wuxia', 'jyx2', 'v1-workshop'],
    assetHeadPrefix: 'head',
    assetMusicPrefix: 'musics',
    titleBgUrl: '/assets/jyx2/ui/jyx2-bg.png',
    defaultRoleName: setting.PlayerName?.trim() || '小虾米',
    useJyx2Roller: true,
    autoBattleOnly: setting.AutoBattleOnly ? true : undefined,
    battleTimeScale: setting.BattleTimeScale ?? undefined,
    configDirOverride: configDir,
    rules,
    external: {
      luaDir: path.join(srcDir, 'lua'),
      luaFilePattern: /^ka\d+\.lua$/i,
      sceneDir: sceneDir || path.join(outDir, '__no_scenes__'),
      sceneUrlPrefix: '/assets/jyx2-3d/scenes/jyx2/',
      sceneMetaUrlPrefix: `/assets/jyx2-3d/scenes/${modId}/`,
      skipScriptTranspile: true,
    },
  });
  pkg.meta.version = setting.Version ? `${setting.Version.replace(/^V/i, '')}-v2` : pkg.meta.version;
  if (pkg.jyx2Meta && setting.StoryIdNameFixes?.length) {
    pkg.jyx2Meta.storyIdNameFixes = Object.fromEntries(
      setting.StoryIdNameFixes.map((f) => [String(f.Id), f.Name])
    );
  }

  const detached = detachBorrowedEventTargets(pkg.scenes, sceneDir);
  if (detached) console.log(`  triggers detached from another trigger's NPC node: ${detached}`);
  const dedupedPaths = dedupeSharedTargetPaths(pkg.scenes);
  if (dedupedPaths) console.log(`  shared npc targetNodePaths deduped (keep first): ${dedupedPaths}`);
  const sceneFixups = applyJyRySceneFixups(pkg);
  if (sceneFixups) console.log(`  jy_ry scene slot fixups: ${sceneFixups}`);

  // Every V1 config table, all columns (compat layer), replacing same-named partial tables.
  const full = buildFullConfigTables(await loadV1ConfigTablesRaw(configDir));
  const fullIds = new Set(full.map((t) => t.id));
  pkg.customTables = [...(pkg.customTables ?? []).filter((t) => !fullIds.has(t.id)), ...full];
  const extraTables = readJson<CustomTableDef[]>(flag(args, '--tables'));
  if (extraTables) {
    const ids = new Set(extraTables.map((t) => t.id));
    pkg.customTables = [...pkg.customTables.filter((t) => !ids.has(t.id)), ...extraTables];
  }

  // Models: MOD-own GLBs, re-skins of built-in ones, and per-role bindings.
  const models = readJson<ModelsReport>(flag(args, '--models'));
  if (models) {
    for (const ch of pkg.characters) {
      const m = models.characters?.[ch.id];
      if (m?.gltfUrl) ch.gltfUrl = m.gltfUrl;
    }
    if (models.modelProfiles && Object.keys(models.modelProfiles).length > 0) {
      pkg.modelProfiles = { ...(pkg.modelProfiles ?? {}), ...models.modelProfiles };
    }
    // MOD-only weapons → weapon catalog overlay. Entries wrapping a built-in weapon
    // (builtinWeaponId) are already mounted by the built-in catalog's byModel/byRoleName.
    const weapons: Record<string, { url: string }> = {};
    const byCharacterId: Record<string, Record<string, Record<string, unknown>>> = {};
    const charIds = new Set(pkg.characters.map((c) => c.id));
    for (const w of models.modWeapons ?? []) {
      if (!w.url || w.builtinWeaponId) continue;
      const weaponId = path.basename(w.url).replace(/\.[^.]+$/, '');
      weapons[weaponId] = { url: w.url };
      for (const use of w.uses ?? []) {
        const a = use.attach;
        if (!a) continue;
        for (const cid of use.characters ?? []) {
          const id = String(cid);
          if (!charIds.has(id)) continue;
          (byCharacterId[id] ??= {})[String(use.partId ?? 1)] = {
            weaponId,
            ...(a.bone ? { bindBone: a.bone } : {}),
            ...(a.position ? { position: a.position } : {}),
            ...(a.quaternion ? { quaternion: a.quaternion } : {}),
            ...(a.scale ? { scale: a.scale } : {}),
          };
        }
      }
    }
    if (Object.keys(weapons).length > 0) {
      pkg.weaponCatalog = { version: 1, weapons, byCharacterId } as NonNullable<ModPackage['weaponCatalog']>;
      console.log(`  MOD weapons: ${Object.keys(weapons).length}, characters mounted: ${Object.keys(byCharacterId).length}`);
    }
  }

  // Battle presentation the MOD tuned per skill (its own Jyx2SkillDisplayAssets).
  type Display = Partial<Pick<SkillDef, (typeof DISPLAY_FIELDS)[number]>> & {
    motion?: Record<string, number>;
  };
  const displays = readJson<Record<string, Display>>(flag(args, '--displays'));
  let displayCount = 0;
  if (displays) {
    for (const sk of pkg.skills) {
      const d = displays[sk.id];
      if (!d) continue;
      for (const key of DISPLAY_FIELDS) {
        if (d[key] !== undefined) (sk as Record<string, unknown>)[key] = d[key];
      }
      if (d.motion) {
        const { idle, attack, move, hurt, stun } = d.motion;
        sk.motion = { idle, attack, move, hurt, stun };
      }
      displayCount++;
    }
  }

  // Media the built-in banks lack or the MOD repainted.
  const media = readJson<MediaReport>(flag(args, '--media'));
  if (media) {
    // `builtin` means "keep the numeric id, the built-in bank has the picture"; writing it
    // literally made every item a generic scroll and left MOD-only heads unresolved.
    const asset = (p: string | undefined) => (p && p !== 'builtin' ? p : undefined);
    const heads = { ...(media.head ?? {}), ...(media.heads ?? {}) };
    for (const ch of pkg.characters) {
      const p = asset(media.characterPortraits?.[ch.id]) ?? asset(heads[String(ch.portraitId ?? '')]);
      if (p) ch.portraitId = p;
    }
    // V1 draws an item with its `PicId` sprite (null = the item's own id); the media report is
    // keyed by that sprite id. Built-in sprites keep the numeric id (`/assets/jyx2/items/<id>.png`).
    const itemTable = pkg.customTables?.find((t) => t.id === 'v1cfg_item');
    const picIds = new Map<string, string>();
    for (const row of (itemTable?.rows ?? []) as Array<Record<string, unknown>>) {
      if (row.PicId !== null && row.PicId !== undefined && row.PicId !== '') picIds.set(String(row.id), String(row.PicId));
    }
    for (const it of pkg.items) {
      const key = picIds.get(it.id) ?? String(it.iconId ?? it.id);
      it.iconId = asset(media.items?.[key]) ?? key;
    }
    // Story-only speakers (StoryIdNameFixes) talk with the head of the same id; MOD heads need a URL.
    if (pkg.jyx2Meta?.storyIdNameFixes) {
      const fixes: Record<string, string> = {};
      for (const id of Object.keys(pkg.jyx2Meta.storyIdNameFixes)) {
        const p = asset(heads[id]);
        if (p) fixes[id] = p;
      }
      if (Object.keys(fixes).length > 0) pkg.jyx2Meta.storyIdHeadFixes = fixes;
    }
    if (pkg.jyx2Meta && media.titleBg) pkg.jyx2Meta.titleBgUrl = media.titleBg;
    if (pkg.jyx2Meta && media.titleLogo) pkg.jyx2Meta.titleLogoUrl = media.titleLogo;
    const music = (id: string | undefined) => (id && media.musics?.[id]) || id;
    for (const sc of pkg.scenes) {
      sc.bgmId = music(sc.bgmId) ?? sc.bgmId;
      if (sc.outMusicId) sc.outMusicId = music(sc.outMusicId);
    }
    for (const b of pkg.battles ?? []) b.bgmId = music(b.bgmId) ?? b.bgmId;
  }

  // V1 ItemType 99: used straight from the bag with no target (MainUIPanel.OnUseItem).
  // The MOD's `rpg.onUseItemNoTarget` hook runs the item's afterScrpit.
  let bagUsable = 0;
  for (const it of pkg.items) {
    if (Number(it.jyx2ItemType) === 99) {
      it.usableFromBag = true;
      bagUsable++;
    }
  }
  if (bagUsable) console.log(`  usableFromBag items (V1 ItemType 99): ${bagUsable}`);

  // The MOD's TypeScript (compiled story events + rules + panels).
  const scripts: Record<string, string> = {};
  for (const file of walkFiles(scriptsDir)) {
    if (!file.endsWith('.ts')) continue;
    const key = path.relative(scriptsDir, file).replace(/\\/g, '/').replace(/\.ts$/, '');
    scripts[key] = fs.readFileSync(file, 'utf-8');
  }
  // V1 main menu 更新日志 (buildsource/release_note.txt) → data module for the MOD's title panel.
  const notesFile = path.join(srcDir, 'buildsource', 'release_note.txt');
  if (fs.existsSync(notesFile)) {
    const text = fs.readFileSync(notesFile, 'utf-8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const entries: Array<[string, string[]]> = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\s+$/, '');
      if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(line.trim())) entries.push([line.trim(), []]);
      else (entries[entries.length - 1] ?? (entries[0] = ['', []]))[1].push(line);
    }
    for (const e of entries) while (e[1].length && !e[1][e[1].length - 1].trim()) e[1].pop();
    scripts['ui/releaseNotes'] =
      '// @mod-owned\n// V1 原版 buildsource/release_note.txt（更新日志），按日期拆分；原文不翻译。\n' +
      '// 每项：[日期, 该版本的说明行]\n' +
      'export const RY_RELEASE_NOTES: ReadonlyArray<readonly [string, readonly string[]]> = [\n' +
      entries.map(([d, ls]) => `  [${JSON.stringify(d)}, [\n${ls.map((l) => `    ${JSON.stringify(l)},\n`).join('')}  ]],\n`).join('') +
      '];\n';
  }
  pkg.scripts = scripts;

  const renames = collectProItemRenames(path.join(srcDir, 'lua'));
  if (Object.keys(renames).length > 0) {
    pkg.uiTerms = { ...(pkg.uiTerms ?? {}), 'zh-CN': { ...(pkg.uiTerms?.['zh-CN'] ?? {}), ...renames } };
    console.log(`  uiTerms (V1 ProItemDic renames): ${Object.keys(renames).join(', ')}`);
  }
  if (scripts['index']) pkg.entryScript = 'index';

  const report = validateMod(pkg as ModPackage);
  if (!report.valid) {
    const msg = report.errors
      .slice(0, 12)
      .map((e) => `${e.path}: ${e.message}`)
      .join('\n');
    throw new Error(`转换后的 MOD 校验失败:\n${msg}`);
  }

  if (fs.existsSync(outDir)) {
    const isEarlier = fs.existsSync(path.join(outDir, 'mod.manifest.json'));
    const isEmpty = fs.readdirSync(outDir).length === 0;
    if (!isEarlier && !isEmpty) {
      throw new Error(`输出目录已存在且不是之前转换的工程，为避免误删已中止: ${outDir}`);
    }
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  const written = writeProjectToDisk(outDir, serializeModToProjectFiles(pkg as ModPackage), true);

  let copied = 0;
  const copyTree = (from: string, toRel: string) => {
    for (const file of walkFiles(from)) {
      const rel = path.relative(from, file);
      if (/report\.json$/i.test(rel)) continue;
      const to = path.join(outDir, toRel, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(file, to);
      copied++;
    }
  };
  if (sceneDir) copyTree(sceneDir, path.join('assets', 'scenes'));
  if (assetsDir) copyTree(assetsDir, 'assets');

  // Exported metas drive runtime portals/chests/nav/events. The GLBs stay in the shared jyx2 asset
  // pool, but each MOD's metas are published under its own URL prefix
  // (`/assets/jyx2-3d/scenes/<id>/`, see external.sceneMetaUrlPrefix above).
  if (sceneDir) {
    const publicMetaDir = path.resolve('public', 'assets', 'jyx2-3d', 'scenes', modId);
    fs.mkdirSync(publicMetaDir, { recursive: true });
    let metas = 0;
    for (const file of walkFiles(sceneDir)) {
      if (!file.endsWith('.meta.json')) continue;
      fs.copyFileSync(file, path.join(publicMetaDir, path.basename(file)));
      metas++;
    }
    console.log(`  scene metas published: ${metas} -> ${path.relative(process.cwd(), publicMetaDir)}`);
  }

  const real3d = pkg.scenes.filter((s) => s.sceneGltfUrl).length;
  const battle3d = (pkg.battles ?? []).filter((b) => b.battleSceneGltfUrl).length;
  console.log(`[V1 Workshop Convert] ${pkg.meta.name} -> ${outDir}`);
  console.log(
    `  characters=${pkg.characters.length} skills=${pkg.skills.length} items=${pkg.items.length} battles=${(pkg.battles ?? []).length} (3D ${battle3d}) scenes=${pkg.scenes.length} (3D ${real3d})`
  );
  console.log(
    `  scripts=${Object.keys(scripts).length} customTables=${pkg.customTables.length} skill displays=${displayCount} project files=${written.writtenCount} copied assets=${copied}`
  );
  if (report.warnings?.length) console.log(`  warnings=${report.warnings.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
