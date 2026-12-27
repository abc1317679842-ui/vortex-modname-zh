'use strict';

// Vortex 优先从 userData/locales/zh 加载，缺失的 namespace 回退到 common。
// i18n 早于扩展初始化，文件变更后必须重启 Vortex 才能看到结果。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LANG = 'zh';
const GENERATOR = 'vortex-modname-zh';
const MANIFEST_NAME = '_vortex-modname-zh.json';
const DISABLED_NAME = '_vortex-modname-zh.disabled';
const PACK_FILE = 'common.json';
const LEGACY_BACKUP = /^zh\.backup-(\d+)-(foreign|stale)$/;
const BACKUP = /^zh\.vortex-modname-zh-backup-[a-zA-Z0-9]+$/;
const HASH = /^[a-f0-9]{64}$/;
const DISABLED = Buffer.from('vortex-modname-zh locale disabled\n');

function encode(value) { return Buffer.from(JSON.stringify(value), 'utf8'); }
function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function same(a, b) { return a === b || (a !== null && b !== null && a.equals(b)); }

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

function readFile(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile()) throw new Error('不支持的文件类型：' + file);
  return fs.readFileSync(file);
}

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (e) { return false; }
}

function resolveUserData(va) {
  const cands = [];
  try {
    if (va && va.util && typeof va.util.getVortexPath === 'function') cands.push(va.util.getVortexPath('userData'));
  } catch (e) { /* ignore */ }
  if (process.env.APPDATA) cands.push(path.join(process.env.APPDATA, 'Vortex'));
  if (process.env.HOME) cands.push(path.join(process.env.HOME, '.config', 'Vortex'));
  return cands.find((c) => c && isDir(c)) || cands[0];
}

function foreignPacks(userData, selfDir) {
  if (!userData) return [];
  const plugins = path.join(userData, 'plugins');
  let dirs;
  try { dirs = fs.readdirSync(plugins, { withFileTypes: true }); } catch (e) { return []; }
  const self = path.resolve(selfDir || '');
  return dirs.filter((d) => d.isDirectory()).flatMap((d) => {
    const dir = path.join(plugins, d.name);
    return path.resolve(dir) === self ? [] : [path.join(dir, LANG), path.join(dir, 'locales', LANG)].filter(isDir);
  });
}

function inspect(userData) {
  const parent = path.join(userData, 'locales');
  const dir = path.join(parent, LANG);
  for (const folder of [parent, dir]) {
    const info = stat(folder);
    if (info && !info.isDirectory()) throw new Error('不支持的目录类型：' + folder);
  }
  const packPath = path.join(dir, PACK_FILE);
  const manifestPath = path.join(dir, MANIFEST_NAME);
  const disabledPath = path.join(parent, DISABLED_NAME);
  const rawPack = readFile(packPath);
  const rawManifest = readFile(manifestPath);
  const rawDisabled = readFile(disabledPath);
  if (rawDisabled && !same(DISABLED, rawDisabled)) throw new Error('退出接管状态文件异常：' + disabledPath);
  let manifest = null;
  try { if (rawManifest) manifest = JSON.parse(rawManifest); } catch (e) { /* 由归属检查报告 */ }
  const owned = !!(manifest && manifest.generator === GENERATOR && HASH.test(manifest.hash));
  const active = owned && rawPack !== null && digest(rawPack) === manifest.hash;
  return { parent, dir, packPath, manifestPath, disabledPath, rawPack, rawManifest, rawDisabled, manifest, owned, active };
}

function writeFile(file, bytes) {
  if (bytes === null) {
    fs.unlinkSync(file);
    return;
  }
  const temp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  fs.writeFileSync(temp, bytes, { flag: 'wx' });
  try { fs.renameSync(temp, file); }
  finally { if (stat(temp)) fs.unlinkSync(temp); }
}

function commit(changes) {
  const applied = [];
  try {
    for (const change of changes) {
      const { file, before, after } = change;
      if (same(before, after)) continue;
      if (!same(readFile(file), before)) throw new Error('操作期间文件已变更：' + file);
      writeFile(file, after);
      applied.push(change);
    }
  } catch (e) {
    const unrecovered = [];
    for (const { file, before, after } of applied.reverse()) {
      try {
        if (!same(readFile(file), after)) throw new Error('modified');
        writeFile(file, before);
      } catch (rollbackError) { unrecovered.push(file); }
    }
    e.unrecovered = unrecovered;
    throw e;
  }
}

function fileName(name) {
  return typeof name === 'string' && /^[a-z0-9_.-]+\.json$/i.test(name) && name.toLowerCase() !== MANIFEST_NAME;
}

function legacyDirs(parent) {
  return stat(parent) ? fs.readdirSync(parent).filter((name) => name.startsWith('zh.backup-')) : [];
}

function backupDirs(parent) {
  return stat(parent) ? fs.readdirSync(parent)
    .filter((name) => name.startsWith('zh.backup-') || BACKUP.test(name))
    .map((name) => path.join(parent, name)) : [];
}

// 旧版日志只用于将备份与一次成功写入关联。读档始终受本用户 locales 目录和文件清单约束。
function legacyBuilds(historyPath) {
  if (!historyPath) return [];
  const builds = [];
  let events = [];
  for (const file of [historyPath + '.1', historyPath]) {
    const info = stat(file);
    if (!info || !info.isFile() || info.size > 1024 * 1024) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^(\S+) \[(info|warn|error)\] (locale pack(?:: backed up foreign files|: migrated stale ns files| built| failed|: backup failed, rebuild aborted|: stale migration failed)) (.*)$/);
      if (!match) continue;
      const [, time, level, action, body] = match;
      if (level !== 'info') { events = []; continue; }
      let data;
      try { data = JSON.parse(body); } catch (e) { events = []; continue; }
      if (!data || typeof data !== 'object') { events = []; continue; }
      if (action === 'locale pack built') {
        if (data.reason === 'created' || data.reason === 'updated') {
          builds.push({ time: Date.parse(time), entries: data.entries, reason: data.reason, events });
        }
        events = [];
      } else {
        events.push({ time: Date.parse(time), kind: action.includes('foreign') ? 'foreign' : 'stale', bak: data.bak, files: data.files });
      }
    }
  }
  return builds;
}

function readBackup(parent, backupDir, name) {
  if (!BACKUP.test(backupDir) && !LEGACY_BACKUP.test(backupDir)) return null;
  const dir = path.join(parent, backupDir);
  const info = stat(dir);
  return info && info.isDirectory() ? readFile(path.join(dir, name)) : null;
}

// Windows 文件时间与同次写入后的 JS 日志实测可相差 1ms。只给文件时间留量，
// 日志顺序、清单 builtAt、目录名时间及整批文件校验仍按原规则。
function modifiedAfter(info, loggedAt) {
  return Math.floor(info.mtimeMs) > loggedAt + 2;
}

function legacyFiles(state, historyPath) {
  const { parent, manifest, manifestPath } = state;
  const dirs = legacyDirs(parent);
  const migrated = Array.isArray(manifest.migrated) ? manifest.migrated : [];
  const written = Array.isArray(manifest.written) ? manifest.written : [];
  const backupConflicts = dirs.map((name) => path.join(parent, name));
  const ambiguous = { files: [], conflicts: backupConflicts.length ? backupConflicts : [manifestPath] };
  if (!dirs.length && !migrated.length && !written.some((name) => name !== PACK_FILE)) {
    return { files: [], conflicts: [] };
  }
  if (written.some((name) => name !== PACK_FILE)) return ambiguous;
  let builds;
  try { builds = legacyBuilds(historyPath); } catch (e) { return ambiguous; }
  const current = builds[builds.length - 1];
  const builtAt = Date.parse(manifest.builtAt);
  if (!current || !Number.isFinite(builtAt) || !Number.isFinite(current.time) || current.time < builtAt
      || modifiedAfter(stat(manifestPath), current.time) || current.entries !== manifest.entries) return ambiguous;

  // 旧日志只证明连续且能锚定至当前 manifest 的一次接管。新旧 common/namespace 不跨代拼接。
  let start = builds.length - 1;
  while (start > 0 && builds[start].reason !== 'created') start--;
  const lifecycle = builds.slice(start);
  const withBackups = lifecycle.filter((build) => build.events.length > 0);
  if (withBackups.length !== 1) return ambiguous;
  const transaction = withBackups[0];
  const events = transaction.events;
  if (events.length > 2 || (events.length === 2 && (events[0].kind !== 'foreign' || events[1].kind !== 'stale'))) return ambiguous;
  const linked = new Set(events.filter((event) => typeof event.bak === 'string').map((event) => path.basename(event.bak)));
  const older = dirs.filter((name) => !linked.has(name) && Number(LEGACY_BACKUP.exec(name)?.[1]) <= current.time);
  // 日志轮转可能恰好丢掉同次的第一条备份记录。遇到未绑定的另一半时保留现状。
  if (!events.some((event) => event.kind === 'foreign') && older.some((name) => name.endsWith('-foreign'))) return ambiguous;
  if (!events.some((event) => event.kind === 'stale') && older.some((name) => name.endsWith('-stale')
    && (lifecycle[0].reason !== 'created' || Number(LEGACY_BACKUP.exec(name)[1]) >= lifecycle[0].time))) return ambiguous;
  const files = [];
  for (const { time, kind, bak, files: names } of events) {
    if (typeof bak !== 'string' || !Array.isArray(names) || !names.length
        || !names.every(fileName) || new Set(names.map((name) => name.toLowerCase())).size !== names.length) return ambiguous;
    const backupDir = path.basename(bak);
    const prefix = LEGACY_BACKUP.exec(backupDir);
    if (!prefix || prefix[2] !== kind || !dirs.includes(backupDir)
        || path.relative(path.resolve(parent), path.resolve(bak)) !== backupDir
        || !Number.isFinite(time) || Number(prefix[1]) > time || time > transaction.time) return ambiguous;
    const folder = path.join(parent, backupDir);
    const info = stat(folder);
    if (!info || !info.isDirectory() || modifiedAfter(info, transaction.time)
        || fs.readdirSync(folder).sort().join('\0') !== [...names].sort().join('\0')) return ambiguous;
    if (kind === 'stale') {
      if (names.includes(PACK_FILE) || (transaction === current
          && [...names].sort().join('\0') !== [...migrated].sort().join('\0'))) return ambiguous;
    } else if (events.length === 2 && (names.length !== 1 || names[0] !== PACK_FILE)) return ambiguous;
    for (const name of names) {
      // 旧版首次接管备份了所有 namespace，但只写过 common。
      if (kind === 'foreign' && name !== PACK_FILE) continue;
      const file = path.join(folder, name);
      const info = stat(file);
      if (!info || !info.isFile() || modifiedAfter(info, transaction.time)) return ambiguous;
      const bytes = readBackup(parent, backupDir, name);
      if (bytes === null) return ambiguous;
      files.push({ name, before: { backupDir, hash: digest(bytes) }, after: kind === 'foreign' ? manifest.hash : null });
    }
  }
  if (migrated.length && !events.some((event) => event.kind === 'stale')) return ambiguous;
  return { files, conflicts: [] };
}

function recordedFiles(state, historyPath) {
  const { manifest, manifestPath } = state;
  // 更新插件自己的 common 不等于证明旧备份归属。即使备份目录后来消失，也不能据此删除 common。
  if (manifest.pendingLegacyBackup) {
    return { files: [], conflicts: [manifestPath, ...backupDirs(state.parent)] };
  }
  if (manifest.schema !== 2) {
    if (manifest.schema === undefined) return legacyFiles(state, historyPath);
    return { files: [], conflicts: [manifestPath] };
  }
  const { files } = manifest;
  const valid = Array.isArray(files) && files.every((record) => record && fileName(record.name)
    && (record.name === PACK_FILE ? record.after === manifest.hash : record.after === null)
    && (record.before === null ? record.name === PACK_FILE : record.before
      && typeof record.before.backupDir === 'string'
      && (BACKUP.test(record.before.backupDir) || LEGACY_BACKUP.test(record.before.backupDir))
      && HASH.test(record.before.hash)))
    && new Set(files.map(({ name }) => name.toLowerCase())).size === files.length
    && files.some(({ name }) => name === PACK_FILE);
  return valid ? { files, conflicts: [] } : { files: [], conflicts: [manifestPath] };
}

function failure(opts, result, reason, details) {
  if (opts.log) opts.log('warn', 'locale pack: ' + reason, details);
  return { ...result, ok: false, reason, ...details };
}

function build(opts) {
  const { userData, selfDir, pack, manual, force, historyPath } = opts;
  const result = { changed: false, entries: 0, removed: [], backupDirs: [] };
  if (!userData) return failure(opts, result, 'no-userdata', {});
  const dir = path.join(userData, 'locales', LANG);
  result.dir = dir;
  let errorReason = 'error';
  try {
    const state = inspect(userData);
    const { parent, packPath, manifestPath, disabledPath, rawPack, rawManifest, rawDisabled, active, manifest } = state;
    if (rawDisabled && !manual) return { ...result, ok: false, reason: 'disabled' };
    if (!pack || typeof pack !== 'object' || Array.isArray(pack) || Object.keys(pack).length === 0) {
      return failure(opts, result, 'empty-pack', {});
    }
    if (rawManifest && (!state.owned || (rawPack && !active))) {
      return failure(opts, result, 'conflict', { conflicts: [state.owned ? packPath : manifestPath, ...backupDirs(parent)] });
    }
    let backup = null;
    if (rawPack && !rawManifest && !rawDisabled) {
      const backups = backupDirs(parent);
      backup = backups.find((folder) => BACKUP.test(path.basename(folder))
        && same(rawPack, readBackup(parent, path.basename(folder), PACK_FILE)));
      if (backups.length && !backup) return failure(opts, result, 'conflict', { conflicts: [packPath, ...backups] });
    }
    const payload = encode(pack);
    const history = rawManifest ? recordedFiles(state, historyPath) : { files: [], conflicts: [] };
    // 日志已轮转的单文件包：仅更新有清单和字节哈希证明的 common。
    // 不接管旧备份，不拼接 namespace，恢复仍须有完整证据。
    const dirs = history.conflicts.length ? legacyDirs(parent) : [];
    const updateOnly = history.conflicts.length && active && manifest.schema === undefined
      && manifest.mode === 'single-file' && manifest.file === PACK_FILE
      && manifest.bytes === rawPack.length && Array.isArray(manifest.written)
      && manifest.written.length === 1 && manifest.written[0] === PACK_FILE
      && Array.isArray(manifest.migrated) && !manifest.migrated.length
      && dirs.length === 1 && LEGACY_BACKUP.exec(dirs[0])?.[2] === 'foreign'
      && (!manifest.pendingLegacyBackup || manifest.pendingLegacyBackup === dirs[0])
      && stat(path.join(parent, dirs[0]))?.isDirectory();
    if (history.conflicts.length && !updateOnly) {
      return failure(opts, result, 'conflict', { conflicts: history.conflicts });
    }
    if (!force && active && same(rawPack, payload) && !rawDisabled && (manifest.schema === 2 || updateOnly)) {
      return { ...result, ok: true, reason: 'up-to-date', entries: manifest.entries };
    }

    fs.mkdirSync(dir, { recursive: true });
    const previous = history.files.find(({ name }) => name === PACK_FILE);
    let before = previous ? previous.before : null;
    if (backup) {
      result.backupDirs.push(backup);
      before = { backupDir: path.basename(backup), hash: digest(rawPack) };
    } else if (!rawManifest && rawPack) {
      errorReason = 'backup-failed';
      const prefix = 'zh.vortex-modname-zh-stage-';
      const staged = fs.mkdtempSync(path.join(parent, prefix));
      result.backupDirs.push(staged);
      const saved = path.join(staged, PACK_FILE);
      fs.writeFileSync(saved, rawPack, { flag: 'wx' });
      const check = readFile(saved);
      if (!same(check, rawPack)) throw new Error('备份校验失败：' + saved);
      const backupDir = 'zh.vortex-modname-zh-backup-' + path.basename(staged).slice(prefix.length);
      const folder = path.join(parent, backupDir);
      fs.renameSync(staged, folder);
      result.backupDirs[0] = folder;
      before = { backupDir, hash: digest(check) };
      errorReason = 'error';
    }
    const hash = digest(payload);
    const files = [...history.files.filter(({ name }) => name !== PACK_FILE), { name: PACK_FILE, before, after: hash }];
    function count(value) {
      if (typeof value === 'string') return 1;
      return value && typeof value === 'object' ? Object.values(value).reduce((total, v) => total + count(v), 0) : 0;
    }
    const next = {
      generator: GENERATOR, schema: 2, mode: 'single-file', written: [PACK_FILE], entries: count(pack),
      bytes: payload.length, hash, file: PACK_FILE, foreign: foreignPacks(userData, selfDir),
      builtAt: new Date().toISOString(), files,
    };
    if (updateOnly) {
      delete next.schema;
      delete next.files;
      next.migrated = [];
      next.pendingLegacyBackup = dirs[0];
    }
    commit([
      { file: packPath, before: rawPack, after: payload },
      { file: manifestPath, before: rawManifest, after: encode(next) },
      { file: disabledPath, before: rawDisabled, after: null },
    ]);
    const changed = !active || !same(rawPack, payload) || !!rawDisabled;
    return { ...result, ok: true, changed, reason: changed ? (rawManifest ? 'updated' : 'created') : 'up-to-date', entries: next.entries };
  } catch (e) {
    return failure(opts, result, errorReason, { error: String(e), conflicts: e.unrecovered || [] });
  }
}

function restore(opts) {
  const { userData, historyPath } = opts;
  const result = { removed: 0, restoredFiles: [], restoredFrom: null, backupDirs: [], conflicts: [], keptPack: false, emptied: false };
  if (!userData) return failure(opts, result, 'no-userdata', {});
  result.dir = path.join(userData, 'locales', LANG);
  try {
    const state = inspect(userData);
    const { parent, dir, packPath, manifestPath, disabledPath, rawPack, rawManifest, rawDisabled, active } = state;
    if (!rawManifest && rawDisabled) return { ...result, ok: true, reason: 'already-disabled', keptPack: !!rawPack };
    if ((rawPack || rawManifest) && !active) {
      return failure(opts, result, 'conflict', { keptPack: !!rawPack, conflicts: [state.owned || !rawManifest ? packPath : manifestPath, ...backupDirs(parent)] });
    }
    const history = rawManifest ? recordedFiles(state, historyPath) : { files: [], conflicts: [] };
    if (history.conflicts.length) return failure(opts, result, 'conflict', { conflicts: history.conflicts });
    const changes = [];
    const restoredFiles = [];
    const restoredDirs = new Set();
    const conflicts = [];
    const records = [...history.files];
    if (active && !records.some(({ name }) => name === PACK_FILE)) records.push({ name: PACK_FILE, before: null, after: state.manifest.hash });
    for (const { name, before, after } of records) {
      const file = path.join(dir, name);
      const current = readFile(file);
      if (after === null ? current !== null : current === null || digest(current) !== after) {
        conflicts.push(file);
        continue;
      }
      let next = null;
      if (before) {
        const folder = path.join(parent, before.backupDir);
        restoredDirs.add(folder);
        next = readBackup(parent, before.backupDir, name);
        if (next === null || digest(next) !== before.hash) {
          conflicts.push(path.join(folder, name));
          continue;
        }
        restoredFiles.push(name);
      }
      changes.push({ file, before: current, after: next });
    }
    result.backupDirs = [...restoredDirs];
    if (conflicts.length) return failure(opts, result, 'conflict', { conflicts });

    if (!stat(parent)) fs.mkdirSync(parent, { recursive: true });
    commit([
      { file: disabledPath, before: rawDisabled, after: DISABLED },
      ...changes,
      { file: manifestPath, before: rawManifest, after: null },
    ]);
    let emptied = false;
    try { fs.rmdirSync(dir); emptied = true; } catch (e) { /* 保留任何其他语言文件 */ }
    const removed = changes.filter(({ after }) => after === null).length + Number(!!rawManifest);
    return { ...result, ok: true, reason: 'restored', removed, restoredFiles, restoredFrom: result.backupDirs[0] || null, emptied };
  } catch (e) {
    return failure(opts, result, 'error', { error: String(e), conflicts: e.unrecovered || [] });
  }
}

function status(opts) {
  const { userData, selfDir } = opts;
  const result = { dir: userData && path.join(userData, 'locales', LANG), active: false, disabled: false, manifest: null, foreign: [], userData };
  if (!userData) return result;
  try {
    const { active, manifest, rawDisabled } = inspect(userData);
    return { ...result, active, disabled: !!rawDisabled, manifest, foreign: foreignPacks(userData, selfDir) };
  } catch (e) { return { ...result, error: String(e) }; }
}

module.exports = { build, restore, status, resolveUserData, foreignPacks, LANG, PACK_FILE };
