import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, lstatSync, fstatSync, openSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, basename, dirname, parse, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { sessionRoom } from './sessions.mjs';
import { modelOptions, warmupModels } from './models.mjs';
import { runCodex, runClaude, warmupCodex, listCodexModels, invalidateClaude, shutdownWorkers, TURN_TIMEOUT } from './workers.mjs';

export const PROFILES = ['light', 'review', 'workspace'];
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const DEFAULT_MAX_RETURN_CHARS = 8000;
const MAX_PROMPT_CHARS = 60000;
const MAX_ATTACH_FILES = 10;
const MAX_ATTACH_FILE_BYTES = 2 * 1024 * 1024;
const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 3000;

const runFile = promisify(execFile);
const data = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-claude-chat');
mkdirSync(data, { recursive: true });
const chatDir = join(data, 'chat');
mkdirSync(chatDir, { recursive: true });

const IS_WIN = sep === '\\';
function stripWinPrefix(p) {
  if (!IS_WIN) return p;
  return p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}
function pathKey(p) {
  const normalized = stripWinPrefix(p);
  return IS_WIN ? normalized.toLowerCase() : normalized;
}
function under(p, root) {
  const x = pathKey(p);
  const r = pathKey(root);
  return x === r || x.startsWith(r.endsWith(sep) ? r : r + sep);
}

const dataReal = realpathSync.native(data);
const homeReal = realpathSync.native(homedir());
function privateDir(name) {
  const dir = join(dataReal, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || pathKey(realpathSync.native(dir)) !== pathKey(dir)) {
    throw Error('전용 디렉터리 경로 오류: ' + name);
  }
  return dir;
}
const patchesDir = privateDir('patches');
const artifactsDir = privateDir('artifacts');
const attachDataDirs = [join(dataReal, 'chat'), patchesDir, artifactsDir];

const preferredWorkspace = process.env.CHAT_WORKSPACE || join(homedir(), 'Documents', 'ChatGPT', 'ComfyUI');
const defaultWorkspace = realpathSync(statSync(preferredWorkspace, { throwIfNoEntry: false })?.isDirectory() ? preferredWorkspace : chatDir);
const STALE_MS = TURN_TIMEOUT + 2 * 60 * 1000;

const db = new DatabaseSync(join(data, 'chats.sqlite'));
db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, room TEXT, agent TEXT, sender TEXT, prompt TEXT, source TEXT, answer TEXT, session TEXT, status TEXT, error TEXT, started INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS active_turn ON turns(room,agent) WHERE status='running'");
db.exec("CREATE TABLE IF NOT EXISTS preferences (room TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, PRIMARY KEY(room,agent))");
db.exec("CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL)");
{
  const haveTurns = new Set(db.prepare("PRAGMA table_info(turns)").all().map(c => c.name));
  for (const [name, type] of [
    ['model', 'TEXT'], ['effort', 'TEXT'], ['partial', 'TEXT'], ['activity', 'TEXT'],
    ['finished', 'INTEGER'], ['cwd', 'TEXT'], ['owner', 'INTEGER'],
    ['profile', 'TEXT'], ['profile_hash', 'TEXT'], ['context_epoch', 'INTEGER'],
    ['prompt_hash', 'TEXT'], ['dispatch_state', 'TEXT'], ['updated', 'INTEGER'],
    ['route', 'TEXT'], ['usage_json', 'TEXT'], ['request_hash', 'TEXT'],
    ['delivery_epoch', 'INTEGER'], ['transfer_applied', 'TEXT'], ['saved_chars', 'INTEGER'], ['budget_warning', 'TEXT'],
    ['partial_version', 'INTEGER DEFAULT 0']
  ]) {
    if (!haveTurns.has(name)) { try { db.exec(`ALTER TABLE turns ADD COLUMN ${name} ${type}`); } catch {} }
  }
  const havePrefs = new Set(db.prepare("PRAGMA table_info(preferences)").all().map(c => c.name));
  for (const [name, type] of [['profile', 'TEXT'], ['cwd', 'TEXT']]) {
    if (!havePrefs.has(name)) { try { db.exec(`ALTER TABLE preferences ADD COLUMN ${name} ${type}`); } catch {} }
  }
  try { db.exec("CREATE INDEX IF NOT EXISTS turns_room_agent_prompt ON turns(room,agent,prompt_hash,started)"); } catch {}
}

// Give each room/agent a strictly increasing millisecond cursor, even across MCP processes.
const changedAt = 'COALESCE(updated,finished,started)';
db.exec(`CREATE INDEX IF NOT EXISTS turns_change_cursor ON turns(room,agent,${changedAt});
  CREATE INDEX IF NOT EXISTS turns_session_usage ON turns(session,agent);
  CREATE INDEX IF NOT EXISTS turns_request_hash ON turns(room,agent,request_hash,started)`);
for (const [event, suffix, floor] of [
  ['INSERT', 'insert', '0'],
  ['UPDATE OF status,partial,activity,dispatch_state', 'update', 'COALESCE(OLD.updated,OLD.finished,OLD.started,0)+1']
]) {
  db.exec(`CREATE TRIGGER IF NOT EXISTS turns_cursor_${suffix} AFTER ${event} ON turns BEGIN
    UPDATE turns SET updated=MAX(COALESCE(NEW.updated,NEW.finished,NEW.started,0), ${floor},
      COALESCE((SELECT MAX(${changedAt})+1 FROM turns
        WHERE room=NEW.room AND agent=NEW.agent AND rowid<>NEW.rowid),0))
    WHERE rowid=NEW.rowid;
  END`);
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function safeJson(str) {
  if (!str) return null;
  try { return JSON.parse(str); } catch { return null; }
}

function preview(text, max) {
  if (typeof text !== 'string' || !text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

const readCache = db.prepare("SELECT value,updated FROM cache WHERE key=?");
const writeCache = db.prepare("INSERT INTO cache VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated=excluded.updated");
const modelStore = {
  load(agent) {
    const row = readCache.get('models:' + agent);
    return row ? { rows: JSON.parse(row.value), updated: row.updated } : null;
  },
  save(agent, rows, updated) {
    writeCache.run('models:' + agent, JSON.stringify(rows), updated);
  }
};

const preference = db.prepare("SELECT model,effort,profile,cwd FROM preferences WHERE room=? AND agent=?");
const hasLegacyTurns = db.prepare("SELECT 1 AS hit FROM turns WHERE room=? AND agent=? AND profile IS NULL LIMIT 1");

function resolveProfile(room, agent, overrideProfile) {
  if (overrideProfile !== undefined && overrideProfile !== '') {
    if (!PROFILES.includes(overrideProfile)) throw Error('지원하지 않는 프로파일입니다: ' + overrideProfile + ' (light|review|workspace)');
    return overrideProfile;
  }
  const pref = preference.get(room, agent);
  if (pref?.profile && PROFILES.includes(pref.profile)) return pref.profile;
  // Preserve backward compatibility for existing pre-v1.5 ComfyUI rooms; new rooms default to 'light'.
  if (hasLegacyTurns.get(room, agent)?.hit) return 'workspace';
  return 'light';
}

function normalizeCwd(value) {
  if (typeof value !== 'string') throw Error('작업 폴더 경로는 문자열이어야 합니다.');
  const path = value.trim() || defaultWorkspace;
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw Error('작업 폴더를 찾을 수 없습니다: ' + path);
  return realpathSync(path);
}

function availableWorkspaces(savedCwd) {
  const parent = join(homedir(), 'Documents', 'ChatGPT');
  let children = [];
  try {
    children = readdirSync(parent, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => entry.name).sort().slice(0, 10).map(name => join(parent, name));
  } catch {}
  const paths = new Map();
  for (const path of [defaultWorkspace, ...children, join(homedir(), '.gemini', 'config', 'plugins'),
    join(homedir(), '.gemini', 'antigravity', 'scratch'), savedCwd]) {
    if (!path) continue;
    try {
      const real = normalizeCwd(path);
      paths.set(real.toLowerCase(), { path: real, name: basename(real) || real });
    } catch {}
  }
  return [...paths.values()];
}

function workspaceFor(profile, savedCwd) {
  const wsCwd = savedCwd && statSync(savedCwd, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(savedCwd) : defaultWorkspace;
  if (profile === 'light') {
    return { path: chatDir, name: '간편 모드 (light)', readOnly: true, policy: '도구 없음', profile: 'light' };
  }
  if (profile === 'review') {
    return { path: wsCwd, name: (wsCwd === chatDir ? '채팅 전용 폴더' : basename(wsCwd)) + ' (검수)', readOnly: true, policy: '읽기 전용', profile: 'review' };
  }
  return { path: wsCwd, name: wsCwd === chatDir ? '채팅 전용 폴더' : basename(wsCwd), readOnly: false, policy: 'CLI 기본 권한', profile: 'workspace' };
}

function computeProfileHash(profile, canonicalCwd, agent) {
  return sha256(JSON.stringify({ profile, cwd: canonicalCwd.toLowerCase(), agent })).slice(0, 16);
}

export function selected(room, agent) {
  check(room, agent);
  const row = preference.get(room, agent);
  const profile = resolveProfile(room, agent);
  return { model: row?.model || '', effort: row?.effort || '', profile, cwd: row?.cwd || '' };
}

async function getModels(agent, opts) {
  const bin = await binary(agent);
  return modelOptions(agent, bin, chatDir, { store: modelStore, discoverCodex: () => listCodexModels(bin, chatDir), ...opts });
}

const NON_CHAT_RE = /deepgram|aura-|nova-\d|whisper|tts|nano-banana|dall-e/i;

export async function options(room, agent, { view = 'selection', ifVersion, query = '', includeNonChat = false } = {}) {
  const selection = selected(room, agent);
  const workspace = workspaceFor(selection.profile, selection.cwd);
  const all = await getModels(agent);
  const filtered = includeNonChat ? all : all.filter(row => !NON_CHAT_RE.test(row.id + ' ' + row.label));
  const catalogVersion = sha256(JSON.stringify(filtered)).slice(0, 12);
  const meta = { selection, workspace, catalogVersion };
  if (view === 'selection') {
    return { ...meta, workspaces: availableWorkspaces(selection.cwd),
      selectedModelMeta: all.find(row => row.id === selection.model) || null, modelCount: filtered.length };
  }
  if (view !== 'catalog') throw Error('지원하지 않는 모델 목록 보기입니다.');
  if (ifVersion === catalogVersion) return { ...meta, unchanged: true };
  const term = query.trim().toLowerCase();
  const models = term ? filtered.filter(row => (row.id + ' ' + row.label).toLowerCase().includes(term)) : filtered;
  return { ...meta, models, totalModels: filtered.length };
}

export async function saveOptions({ room, agent, model, effort, profile, cwd }) {
  check(room, agent);
  if (typeof model !== 'string' || typeof effort !== 'string') throw Error('모델과 추론 강도를 확인하세요.');
  if (model) {
    let models = await getModels(agent);
    let choice = models.find(row => row.id === model);
    if (!choice) {
      models = await getModels(agent, { force: true });
      choice = models.find(row => row.id === model);
    }
    if (!choice || choice.disabled) throw Error(choice?.disabled || '선택할 수 없는 모델입니다.');
    if (effort && !choice.levels.includes(effort)) throw Error('해당 모델이 지원하지 않는 추론 강도입니다.');
  } else if (effort && !EFFORT_LEVELS.includes(effort)) {
    throw Error('지원하지 않는 추론 강도입니다.');
  }
  const existing = selected(room, agent);
  const nextProfile = profile === undefined || profile === '' ? existing.profile : resolveProfile(room, agent, profile);
  const nextCwd = cwd === undefined ? existing.cwd : normalizeCwd(cwd);
  const previousWorkspace = workspaceFor(existing.profile, existing.cwd);
  const nextWorkspace = workspaceFor(nextProfile, nextCwd);
  const changed = existing.model !== model
    || existing.effort !== effort
    || existing.profile !== nextProfile
    || pathKey(previousWorkspace.path) !== pathKey(nextWorkspace.path);
  db.prepare(
    "INSERT INTO preferences (room,agent,model,effort,profile,cwd) VALUES (?,?,?,?,?,?) ON CONFLICT(room,agent) DO UPDATE SET model=excluded.model,effort=excluded.effort,profile=excluded.profile,cwd=excluded.cwd"
  ).run(room, agent, model, effort, nextProfile, nextCwd);
  if (agent === 'claude' && changed) invalidateClaude(room);
  return { model, effort, profile: nextProfile, cwd: nextCwd, workspace: nextWorkspace };
}

const MAX_ATTACH_ITEMS = 30;
const ATTACH_MERGE_GAP = 3;
const BINARY_SNIFF_BYTES = 8192;

const BLOCKED_DIR = /(?:^|[\\/])\.(?:ssh|aws|gnupg|claude|codex)(?:[\\/]|$)/i;
const BLOCKED_BASENAME = /^(?:\.env(?:\..*)?|\.?credentials\.json|oauth_creds\.json|auth\.json|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa).*|settings(?:\.local)?\.json|\.npmrc|\.netrc|\.git-credentials|\.pgpass|known_hosts(?:\.old)?|(?:(?:auth|access|refresh|oauth|api|secret|session|id)[._-]?)?tokens?\.json|chats\.sqlite.*)$/i;
const BLOCKED_EXT = /\.(?:(?:sqlite3?|db)(?:-(?:wal|shm|journal))?|pem|key|p12|pfx|kdbx|jks|der|p8|ppk)$/i;

const geminiProtectedDirs = new Set();
for (const dir of [
  join(homedir(), '.gemini'),
  join(homedir(), '.gemini', 'config'),
  join(homedir(), '.gemini', 'antigravity')
]) {
  geminiProtectedDirs.add(pathKey(resolve(dir)));
  if (existsSync(dir)) {
    geminiProtectedDirs.add(pathKey(realpathSync.native(dir)));
  }
}

// Allowed roots for server-side `attach` file injection (saves host output tokens while blocking arbitrary secret reads).
function allowedAttachRoots(extraCwd) {
  const roots = [
    defaultWorkspace,
    join(homedir(), '.gemini', 'antigravity', 'brain'),
    join(homedir(), '.gemini', 'antigravity', 'scratch'),
    join(homedir(), '.gemini', 'config', 'plugins'),
    ...attachDataDirs
  ];
  if (extraCwd && existsSync(extraCwd)) {
    const p = realpathSync.native(extraCwd);
    const normalized = stripWinPrefix(p);
    const driveRoot = pathKey(parse(normalized).root) === pathKey(normalized);
    const homeOrAncestor = under(homeReal, p);
    if (!driveRoot && !homeOrAncestor) {
      roots.push(p);
    }
  }
  const normalized = new Map();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const real = realpathSync.native(root);
    if (!statSync(real).isDirectory()) continue;
    normalized.set(pathKey(real), real);
  }
  return [...normalized.values()];
}

function guardAttachName(p) {
  const normalized = stripWinPrefix(p);
  const name = basename(normalized);
  if (BLOCKED_DIR.test(normalized) || BLOCKED_BASENAME.test(name) || BLOCKED_EXT.test(name)) {
    throw Error('민감 파일 또는 디렉터리 첨부 차단: ' + name);
  }
  if (geminiProtectedDirs.has(pathKey(dirname(normalized)))) {
    throw Error('Gemini 내부 설정 파일 첨부 차단: ' + name);
  }
  if (IS_WIN) {
    const withoutDrive = normalized.replace(/^[a-z]:/i, '');
    if (withoutDrive.includes(':') || /[. ]$/.test(name) || /^\\\\\.\\/.test(normalized)) {
      throw Error('허용되지 않는 Windows 파일 경로: ' + name);
    }
  }
}

function guardAttachLocation(real, roots) {
  if (!roots.some(root => under(real, root))) {
    throw Error('허용된 첨부 경로가 아닙니다: ' + real);
  }
  if (under(real, dataReal) && !attachDataDirs.some(dir => under(real, dir))) {
    throw Error('플러그인 내부 데이터 첨부 차단');
  }
}

function mergedRanges(items, total, mergeGap = ATTACH_MERGE_GAP) {
  const ranges = items.map(({ startLine, endLine }) => {
    const start = startLine == null ? 1 : Math.max(1, Math.trunc(Number(startLine) || 1));
    const end = endLine == null ? total : Math.min(total, Math.trunc(Number(endLine) || total));
    if (end < start) throw Error(`잘못된 줄 범위입니다 (${start}-${end}).`);
    return { start, end };
  }).sort((a, b) => a.start - b.start || a.end - b.end);

  const out = [];
  for (const r of ranges) {
    const prev = out.at(-1);
    if (prev && r.start - prev.end - 1 <= mergeGap) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      out.push(r);
    }
  }
  return out;
}

function readAttachFile(real, roots) {
  const before = lstatSync(real, { bigint: true });
  if (!before.isFile() || before.size > BigInt(MAX_ATTACH_FILE_BYTES)) {
    throw Error('2MiB 이하 일반 파일만 허용합니다: ' + real);
  }
  const fd = openSync(real, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > BigInt(MAX_ATTACH_FILE_BYTES)) {
      throw Error('첨부 파일이 변경되었습니다: ' + real);
    }
    const current = realpathSync.native(real);
    guardAttachName(current);
    guardAttachLocation(current, roots);
    if (pathKey(current) !== pathKey(real)) {
      throw Error('첨부 파일 경로가 변경되었습니다: ' + real);
    }
    const buf = readFileSync(fd);
    if (buf.length > MAX_ATTACH_FILE_BYTES) {
      throw Error('첨부 파일이 2MiB를 초과합니다: ' + real);
    }
    if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      throw Error('바이너리 파일은 첨부할 수 없습니다: ' + real);
    }
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function resolveAttachments(attach, extraCwd) {
  if (attach == null) return '';
  if (!Array.isArray(attach)) throw Error('attach는 파일 객체 배열이어야 합니다.');
  if (!attach.length) return '';
  if (attach.length > MAX_ATTACH_ITEMS) {
    throw Error(`attach 원본 항목은 최대 ${MAX_ATTACH_ITEMS}개입니다.`);
  }
  const base = (extraCwd && existsSync(extraCwd) ? normalizeCwd(extraCwd) : defaultWorkspace) || defaultWorkspace;
  const roots = allowedAttachRoots(base);
  const groups = new Map();

  for (const item of attach) {
    if (typeof item?.path !== 'string' || !item.path.trim()) {
      throw Error('attach 항목에 올바른 path가 필요합니다.');
    }
    const rawPath = item.path.trim();
    const abs = resolve(base, rawPath);
    guardAttachName(abs);
    if (!existsSync(abs)) throw Error('첨부 파일을 찾을 수 없습니다: ' + rawPath);
    const real = realpathSync.native(abs);
    guardAttachName(real);
    guardAttachLocation(real, roots);

    const key = pathKey(real);
    if (!groups.has(key)) groups.set(key, { real, items: [] });
    groups.get(key).items.push(item);
  }

  if (groups.size > MAX_ATTACH_FILES) {
    throw Error(`고유 첨부 파일은 최대 ${MAX_ATTACH_FILES}개입니다.`);
  }

  const blocks = [];
  for (const { real, items } of groups.values()) {
    const content = readAttachFile(real, roots);
    const lines = content.split(/\r?\n/);
    const total = lines.length;
    for (const { start, end } of mergedRanges(items, total)) {
      const slice = lines.slice(start - 1, end).join('\n');
      blocks.push(`[첨부 파일: ${real} (L${start}-L${end}/${total})]\n${slice}`);
    }
  }
  return '\n\n' + blocks.join('\n\n');
}

// Turns in flight in this process: id -> {room, agent, controller}
const controllers = new Map();
const runningRows = db.prepare("SELECT id,owner,started FROM turns WHERE status='running'");
const markUnknown = db.prepare("UPDATE turns SET status='unknown',error=?,activity=NULL,finished=?,updated=? WHERE id=? AND status='running'");
function alive(pid) {
  if (!pid) return null;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function stale() {
  const now = Date.now();
  for (const row of runningRows.all()) {
    if (row.owner === process.pid) {
      if (!controllers.has(row.id)) markUnknown.run('응답 확인이 중단되었습니다.', now, now, row.id);
    } else if (alive(row.owner) === false) {
      markUnknown.run('패널 서버가 다시 시작되어 응답을 확인할 수 없습니다.', now, now, row.id);
    } else if (now - row.started > STALE_MS) {
      markUnknown.run('응답 확인이 중단되었습니다.', now, now, row.id);
    }
  }
}

const fullColumns = 'id,agent,sender,prompt,source,answer,status,error,model,effort,profile,route,usage_json,partial,partial_version,activity,started,finished,updated';
const recentFull = db.prepare(`SELECT ${fullColumns} FROM turns WHERE room=? AND agent=? ORDER BY rowid DESC LIMIT ?`);
const sinceCursor = db.prepare(`SELECT ${fullColumns} FROM turns WHERE room=? AND agent=? AND ${changedAt}>=? ORDER BY rowid ASC`);
const recentIndex = db.prepare("SELECT id,agent,sender,prompt,source,answer,status,error,model,effort,profile,route,usage_json,activity,started,finished,updated FROM turns WHERE room=? AND agent=? ORDER BY rowid DESC LIMIT ?");

export function check(room, agent) {
  if (typeof room !== 'string' || (!/^[\p{L}\p{N} _.-]{1,64}$/u.test(room) && sessionRoom(room.slice(3)) !== room)) throw Error('대화방 이름은 1~64자로 입력하세요.');
  if (!['codex', 'claude'].includes(agent)) throw Error('Unknown agent');
}
export function legacyRooms() {
  return db.prepare("SELECT room FROM turns UNION SELECT room FROM preferences ORDER BY room").all().map(r => r.room).filter(room => !room.startsWith('ag:'));
}

function summarizeUsage(usageJson) {
  const u = safeJson(usageJson);
  if (!u) return null;
  return {
    in: u.input_total ?? 0,
    cached: u.cache_read ?? 0,
    out: u.output_total ?? 0,
    ...(u.reasoning_output ? { reason: u.reasoning_output } : {}),
    route: u.route || 'native'
  };
}

export function history(room, agent, { view = 'index', limit, sinceUpdated = 0, runningId = '', partialOffset = 0, partialVersion } = {}) {
  check(room, agent);
  stale();
  if (view === 'changes') {
    const changed = sinceUpdated > 0 ? sinceCursor.all(room, agent, sinceUpdated) : recentFull.all(room, agent, 60).reverse();
    let maxUpdated = sinceUpdated;
    for (const row of changed) {
      maxUpdated = Math.max(maxUpdated, row.updated ?? row.finished ?? row.started);
      if (row.status === 'running' && row.id === runningId && Number.isSafeInteger(partialOffset) && partialOffset > 0
        && (partialVersion === undefined || partialVersion === row.partial_version)
        && typeof row.partial === 'string' && row.partial.length >= partialOffset) {
        row.partialLen = row.partial.length;
        row.partialDelta = row.partial.slice(partialOffset);
        delete row.partial;
      }
    }
    return { maxUpdated, changed };
  }
  if (view === 'full') {
    const cap = Math.max(1, Math.min(60, Math.trunc(Number(limit) || 60)));
    return recentFull.all(room, agent, cap).reverse();
  }
  const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 10)));
  // Host index view omits `partial` (up to 200KB) and returns short previews + lengths only.
  return recentIndex.all(room, agent, cap).reverse().map(r => ({
    id: r.id,
    agent: r.agent,
    sender: r.sender,
    source: r.source || undefined,
    status: r.status,
    error: r.error || undefined,
    model: r.model || '',
    effort: r.effort || '',
    profile: r.profile || 'workspace',
    activity: r.status === 'running' ? (r.activity || '') : undefined,
    promptChars: typeof r.prompt === 'string' ? r.prompt.length : 0,
    answerChars: typeof r.answer === 'string' ? r.answer.length : 0,
    promptPreview: preview(r.prompt, 120),
    answerPreview: preview(r.answer, 240),
    usage: summarizeUsage(r.usage_json) || undefined,
    started: r.started,
    finished: r.finished || undefined
  }));
}

export function readTurn({ room, id, part = 'answer', cursor = 0, maxChars = DEFAULT_MAX_RETURN_CHARS }) {
  if (typeof room !== 'string' || !room) throw Error('대화방을 확인할 수 없습니다.');
  if (typeof id !== 'string' || !id.trim()) throw Error('조회할 턴 id가 필요합니다.');
  if (part !== 'answer' && part !== 'prompt') throw Error('part는 answer 또는 prompt여야 합니다.');
  const row = db.prepare("SELECT id,agent,status,prompt,answer,model,effort,profile FROM turns WHERE room=? AND id=?").get(room, id.trim());
  if (!row) throw Error('해당 대화방에서 턴을 찾을 수 없습니다: ' + id);
  const full = String(part === 'prompt' ? (row.prompt || '') : (row.answer || ''));
  const start = Math.max(0, Math.trunc(Number(cursor) || 0));
  const limit = Math.max(200, Math.min(24000, Math.trunc(Number(maxChars) || DEFAULT_MAX_RETURN_CHARS)));
  const text = full.slice(start, start + limit);
  const next = start + text.length;
  const eof = next >= full.length;
  return {
    id: row.id,
    agent: row.agent,
    status: row.status,
    part,
    cursor: start,
    nextCursor: eof ? null : next,
    eof,
    totalChars: full.length,
    sha256: sha256(full).slice(0, 16),
    text
  };
}

const MAX_PATCH_BYTES = 512 * 1024;
const MAX_PATCH_FILES = 100;
const PATCH_ALIAS = /^[a-zA-Z0-9_-]{1,32}$/;
const CHECK_ID = /^[a-zA-Z0-9_.:-]{1,64}$/;
const PATCH_NAME = /^P_\d{13}_[0-9a-f]{12}_[0-9a-f]{6}\.json$/;
const PATCH_OPS = new Map([
  ['replace', ['target', 'sym']],
  ['span', ['target', 'endTarget', 'sym']],
  ['replaceSymbol', ['sym']],
  ['insert', ['sym', 'pos']],
  ['create', []]
]);

function patchNonblank(x) {
  return typeof x === 'string' && x.trim().length > 0;
}

function patchObject(x, fields, where) {
  if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some(k => !fields.includes(k))) {
    throw Error(where + ' 객체 형식 또는 필드가 잘못되었습니다.');
  }
}

export function parsePatch(answer, task, snapshot) {
  if (!patchNonblank(answer)) throw Error('패치 응답이 비어 있습니다.');
  let body = answer.trim();
  if (body.startsWith('```')) {
    const m = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(body);
    if (!m || /^[ \t]*```/m.test(m[1])) {
      throw Error('단일 json 코드블록만 허용합니다.');
    }
    body = m[1];
  }
  let s;
  try {
    s = JSON.parse(body);
  } catch {
    throw Error('단일 JSON 객체가 필요합니다. 잘림, 복수 JSON 또는 구문 오류를 확인하세요.');
  }
  patchObject(s, ['v', 'status', 'task', 'snap', 'edits', 'checks'], 'Patch Spec');
  if (s.v !== 1 || s.status !== 'patch') {
    throw Error('Patch Spec v1 patch만 허용합니다.');
  }
  for (const [k, expected] of [['task', task], ['snap', snapshot]]) {
    if (Object.hasOwn(s, k) && !patchNonblank(s[k])) {
      throw Error(k + ' 문자열이 필요합니다.');
    }
    if (expected !== undefined && (!patchNonblank(expected) || expected !== s[k])) {
      throw Error(k + ' 불일치 또는 누락입니다.');
    }
  }
  if (!Array.isArray(s.edits) || s.edits.length < 1 || s.edits.length > 50) {
    throw Error('edits는 1~50개여야 합니다.');
  }
  for (const [i, e] of s.edits.entries()) {
    const where = `edits[${i}]`;
    const fields = PATCH_OPS.get(e?.op);
    if (!fields) throw Error(where + ' op 오류');
    patchObject(e, ['f', 'op', 'text', ...fields], where);
    if (typeof e.f !== 'string' || !PATCH_ALIAS.test(e.f)) throw Error(where + ' f 오류');
    if (typeof e.text !== 'string' || (!['replace', 'span', 'create'].includes(e.op) && !patchNonblank(e.text))) {
      throw Error(where + ' text 오류');
    }
    for (const k of fields) {
      if (k === 'sym' && ['replace', 'span'].includes(e.op)) {
        if (Object.hasOwn(e, k) && typeof e.sym !== 'string') throw Error(where + ' sym 오류');
      } else if (k === 'pos') {
        if (!['before', 'after', 'inside'].includes(e.pos)) throw Error(where + ' pos 오류');
      } else if (!patchNonblank(e[k])) {
        throw Error(where + ' ' + k + ' 오류');
      }
    }
  }
  if (Object.hasOwn(s, 'checks') && (!Array.isArray(s.checks) || s.checks.length > 20 || s.checks.some(x => typeof x !== 'string' || !CHECK_ID.test(x)))) {
    throw Error('checks에는 안전한 검사 ID를 최대 20개까지 지정하세요.');
  }
  return s;
}

function cleanupPatchArtifacts(dir, currentArtifact) {
  try {
    const files = readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isFile() && PATCH_NAME.test(d.name))
      .map(d => d.name)
      .sort();
    let excess = files.length - MAX_PATCH_FILES;
    if (excess <= 0) return;
    for (const name of files) {
      if (excess <= 0) break;
      if (name === currentArtifact) continue;
      const target = join(dir, name);
      try {
        const st = lstatSync(target, { throwIfNoEntry: false });
        if (!st) { excess--; continue; }
        if (!st.isFile()) continue;
        unlinkSync(target);
        if (!lstatSync(target, { throwIfNoEntry: false })) excess--;
      } catch (err) {
        if (err.code === 'ENOENT') { excess--; continue; }
        console.warn('patch retention:', name, err.code);
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('patch retention:', err.code);
  }
}

function savePatchArtifact(json, hash) {
  const dir = privateDir('patches');
  for (let attempt = 0; attempt < 5; attempt++) {
    const rand6 = randomBytes(3).toString('hex');
    const artifact = `P_${Date.now()}_${hash.slice(0, 12)}_${rand6}.json`;
    const path = join(dir, artifact);
    const tmp = join(dir, `.${artifact}.tmp`);
    let fd;
    try {
      fd = openSync(tmp, 'wx', 0o600);
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    let published = false;
    try {
      try {
        if (lstatSync(path, { throwIfNoEntry: false })) continue;
        writeFileSync(fd, json, 'utf8');
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
      published = true;
    } finally {
      if (!published) {
        try { unlinkSync(tmp); } catch (err) {
          if (err.code !== 'ENOENT') console.warn('patch temp cleanup:', err.code);
        }
      }
    }
    cleanupPatchArtifacts(dir, artifact);
    return { artifact, path };
  }
  throw Error('고유 패치 파일명을 생성하지 못했습니다.');
}

export function exportPatch({ room, source, task, snapshot }) {
  if (!patchNonblank(room) || !patchNonblank(source)) {
    throw Error('room과 source가 필요합니다.');
  }
  const row = db.prepare("SELECT id, answer FROM turns WHERE room=? AND id=? AND status='done'").get(room, source.trim());
  if (!row) throw Error('같은 대화방의 완료된 턴이 필요합니다.');
  const spec = parsePatch(row.answer, task, snapshot);
  const json = JSON.stringify(spec);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_PATCH_BYTES) throw Error('패치 JSON이 512KiB를 초과합니다.');
  const hash = sha256(json);
  const { artifact, path } = savePatchArtifact(json, hash);
  return {
    artifact,
    path,
    sha256: hash,
    source: row.id,
    task: spec.task ?? null,
    snap: spec.snap ?? null,
    files: [...new Set(spec.edits.map(e => e.f))],
    edits: spec.edits.length,
    checks: spec.checks ?? [],
    bytes,
    valid: true
  };
}

let codex, codexCheckedAt = 0, codexLookup;
const CODEX_BINARY_TTL_MS = 5 * 60 * 1000;
async function binary(agent) {
  if (agent === 'claude') return join(homedir(), '.local', 'bin', 'claude.exe');
  const now = Date.now();
  if (codex && existsSync(codex) && now - codexCheckedAt < CODEX_BINARY_TTL_MS) return codex;
  if (!codexLookup) {
    codexLookup = runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage OpenAI.Codex | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1).InstallLocation'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      .then(({ stdout }) => {
        const base = stdout.trim();
        const found = base ? join(base, 'app', 'resources', 'codex.exe') : '';
        if (base && existsSync(found)) {
          codex = found;
          codexCheckedAt = Date.now();
          try { writeCache.run('binary:codex', found, codexCheckedAt); } catch {}
          return found;
        }
        const cached = readCache.get('binary:codex')?.value;
        if (cached && existsSync(cached)) { codex = cached; codexCheckedAt = Date.now(); return codex; }
        return 'codex.exe';
      })
      .catch(() => {
        const cached = readCache.get('binary:codex')?.value;
        if (cached && existsSync(cached)) { codex = cached; return codex; }
        return 'codex.exe';
      })
      .finally(() => { codexLookup = null; });
  }
  return codexLookup;
}

export function warmup() {
  for (const agent of ['codex', 'claude']) {
    binary(agent).then(bin => {
      warmupModels(agent, bin, chatDir, modelStore, () => listCodexModels(bin, chatDir));
      // Warm single Codex app-server in neutral chatDir (threads select their own cwd/config).
      if (agent === 'codex') warmupCodex(bin, chatDir);
    }).catch(() => {});
  }
}
export { shutdownWorkers };

async function run(room, agent, threadCwd, session, prompt, settings, opts) {
  const bin = await binary(agent);
  if (agent === 'codex') return runCodex(bin, chatDir, threadCwd, session, prompt, settings, opts);
  return runClaude(bin, threadCwd, room, session, prompt, settings, opts);
}

const writeProgress = db.prepare(`UPDATE turns SET partial_version=COALESCE(partial_version,0)+
  CASE WHEN $partial IS NOT NULL AND partial IS NOT NULL AND instr($partial,partial)<>1 THEN 1 ELSE 0 END,
  partial=coalesce($partial,partial),activity=coalesce($activity,activity),updated=$updated WHERE id=$id AND status='running'`);
const writeDispatch = db.prepare("UPDATE turns SET dispatch_state=?,updated=? WHERE id=?");

// Match identical lines in order. Preserve line endings and emit two context lines per hunk.
function buildUnifiedDiff(before, after) {
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const old = lines(before), next = lines(after), positions = new Map();
  for (let i = 0; i < old.length; i++) {
    if (!positions.has(old[i])) positions.set(old[i], []);
    positions.get(old[i]).push(i);
  }
  const ops = [];
  let a = 0, b = 0;
  function emit(op, line) {
    ops.push({op, line, a, b});
    if (op !== '+') a++;
    if (op !== '-') b++;
  }
  while (b < next.length) {
    if (old[a] === next[b]) { emit(' ', next[b]); continue; }
    const hits = positions.get(next[b]) || [];
    let lo = 0, hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hits[mid] < a) lo = mid + 1;
      else hi = mid;
    }
    if (lo === hits.length) { emit('+', next[b]); continue; }
    while (a < hits[lo]) emit('-', old[a]);
    emit(' ', next[b]);
  }
  while (a < old.length) emit('-', old[a]);
  const hunks = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].op === ' ') continue;
    const start = Math.max(0, i - 2), end = Math.min(ops.length, i + 3);
    const prev = hunks.at(-1);
    if (prev && start <= prev.end) prev.end = end;
    else hunks.push({start, end});
  }
  const out = ['--- base\n+++ target\n'];
  for (const {start,end} of hunks) {
    const first = ops[start], stop = ops[end] || {a,b};
    const n = stop.a - first.a, m = stop.b - first.b;
    out.push(`@@ -${first.a + Number(n > 0)},${n} +${first.b + Number(m > 0)},${m} @@\n`);
    for (let i = start; i < end; i++) {
      const {op,line} = ops[i];
      out.push(op + line);
      if (!line.endsWith('\n')) out.push('\n\\ No newline at end of file\n');
    }
  }
  return out.join('');
}

const lastCompleted = db.prepare(`SELECT session,owner,profile_hash,context_epoch,usage_json FROM turns
  WHERE room=? AND agent=? AND status='done' AND (profile_hash=? OR
    (?='workspace' AND profile_hash IS NULL AND COALESCE(cwd,?)=?)) ORDER BY rowid DESC LIMIT 1`);
const completedSource = db.prepare("SELECT agent,answer FROM turns WHERE room=? AND id=? AND status='done'");
const autoBase = db.prepare(`SELECT d.source FROM turns d JOIN turns base ON base.room=d.room AND base.id=d.source
  WHERE d.room=? AND d.agent=? AND d.status='done' AND base.agent=? AND base.status='done'
  ORDER BY d.rowid DESC LIMIT 1`);
const latestDelivery = db.prepare(`SELECT d.source,d.session,d.profile_hash,d.context_epoch,d.delivery_epoch,
    base.answer FROM turns d JOIN turns base ON base.room=d.room AND base.id=d.source
  WHERE d.room=? AND d.agent=? AND d.status='done' AND base.agent=? AND base.status='done'
    AND d.source=? ORDER BY (d.session=? AND d.profile_hash=?) DESC,d.rowid DESC LIMIT 1`);

function relayBody(room, agent, source, mode, baseSource, last, effHash, fresh) {
  const prior = completedSource.get(room, source);
  if (!prior || prior.agent === agent) throw Error('상대방의 완료된 답변을 선택하세요.');
  const exact = { sender: prior.agent, body: '\n\n[' + prior.agent + ' 답변]\n' + prior.answer, transferApplied: 'exact', savedChars: 0 };
  if (mode === 'exact') return exact;
  if (fresh) return { ...exact, transferApplied: 'exact_fresh' };
  const baseId = baseSource ?? autoBase.get(room, agent, prior.agent)?.source;
  const base = baseId && latestDelivery.get(room, agent, prior.agent, baseId, last?.session ?? null, effHash);
  let reason;
  if (!base) reason = 'no_prior_delivery';
  else if (!last?.session || base.session !== last.session || base.profile_hash !== effHash) reason = 'session_changed';
  else if (Number(last.context_epoch || 0) !== Number(base.context_epoch || 0) ||
    (base.delivery_epoch != null && base.delivery_epoch !== base.context_epoch)) reason = 'compacted';
  else if (base.answer === prior.answer) reason = 'identical';
  else {
    const diff = buildUnifiedDiff(base.answer, prior.answer);
    const body = '\n\n[' + prior.agent + ' 답변 변경분 ' + base.source + ' → ' + source + ']\n' + diff;
    if (diff.length < prior.answer.length * 0.85 && body.length < exact.body.length)
      return { sender: prior.agent, body, transferApplied: 'delta', savedChars: exact.body.length - body.length };
    reason = 'size';
  }
  return { ...exact, transferApplied: 'exact_fallback:' + reason };
}

const accumulatedUsage = db.prepare(`SELECT SUM(COALESCE(json_extract(usage_json,'$.input_total'),0)
  + COALESCE(json_extract(usage_json,'$.output_total'),0)) AS total FROM turns
  WHERE session=? AND agent=? AND json_valid(usage_json)`);
function budgetNotice(agent, session, usage, budget) {
  const turn = (usage?.input_total || 0) + (usage?.output_total || 0);
  const total = session ? accumulatedUsage.get(session, agent).total : null;
  const warnings = [];
  if (turn >= budget) warnings.push(`이번 턴 ${turn.toLocaleString()} 토큰 (기준 ${budget.toLocaleString()})`);
  if (total >= 350000) warnings.push(`세션 누적 처리량 ${total.toLocaleString()} 토큰 (캐시 포함, 활성 컨텍스트와 별도)`);
  return warnings.join(' · ') || undefined;
}

export async function ask({ room, agent, message, id, source, baseSource, mode = 'exact', reviewFormat = 'default',
  effort, profile, cwd, attach, returnMode, tokenBudget = 100000, fresh = false }) {
  check(room, agent);
  if (typeof fresh !== 'boolean') throw Error('fresh는 boolean 값(true 또는 false)이어야 합니다.');
  if (typeof message !== 'string' || !message.trim()) throw Error('메시지는 1자 이상 입력하세요.');
  if (effort !== undefined && effort !== '') {
    if (typeof effort !== 'string' || !EFFORT_LEVELS.includes(effort)) {
      throw Error('지원하지 않는 추론 강도입니다: ' + effort + ' (' + EFFORT_LEVELS.join('|') + ')');
    }
  }
  if (!['exact','delta'].includes(mode) || (!source && mode === 'delta')) throw Error('지원하지 않는 전달 모드입니다.');
  if (!['default','findings'].includes(reviewFormat)) throw Error('지원하지 않는 검수 형식입니다.');
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1) throw Error('tokenBudget은 양의 정수여야 합니다.');
  const settings = selected(room, agent);
  const effProfile = resolveProfile(room, agent, profile);
  const requestedCwd = cwd === undefined ? settings.cwd : normalizeCwd(cwd);
  const ws = workspaceFor(effProfile, requestedCwd);
  const threadCwd = ws.path;
  const effHash = computeProfileHash(effProfile, threadCwd, agent);
  const effEffort = (typeof effort === 'string' && effort) ? effort : settings.effort;
  const effSettings = { model: settings.model, effort: effEffort };

  const explicitId = id !== undefined;
  if (!explicitId) id = randomUUID();
  if (!/^[a-zA-Z0-9-]{12,80}$/.test(id)) throw Error('Invalid request id');

  const instructions = message + resolveAttachments(attach, requestedCwd || defaultWorkspace);
  // Preserve pre-1.7 hashes for ordinary requests, including explicit false.
  const requestHash = sha256(JSON.stringify([effHash, effSettings, instructions, source ?? null,
    baseSource ?? null, mode, reviewFormat, tokenBudget, ...(fresh ? [fresh] : [])]));
  stale();
  let last, prompt, transferApplied, savedChars;
  const streamPartial = returnMode === 'receipt';
  const controller = new AbortController();
  db.exec('BEGIN IMMEDIATE');
  try {
    last = fresh ? null : lastCompleted.get(room, agent, effHash, effProfile, chatDir, threadCwd);
    const relay = source ? relayBody(room, agent, source, mode, baseSource, last, effHash, fresh) : null;
    prompt = instructions + (relay?.body || '');
    transferApplied = relay?.transferApplied;
    savedChars = relay?.savedChars;
    const now = Date.now();
    const prior = explicitId ? db.prepare("SELECT * FROM turns WHERE id=?").get(id) : db.prepare(
      "SELECT * FROM turns WHERE room=? AND agent=? AND request_hash=? AND (status='running' OR (status='done' AND finished>=?)) ORDER BY rowid DESC LIMIT 1"
    ).get(room, agent, requestHash, now - DEDUP_WINDOW_MS);
    if (prior) {
      const matches = prior.request_hash ? prior.request_hash === requestHash :
        !fresh && prior.prompt === prompt && mode === 'exact' && reviewFormat === 'default' && (prior.source || null) === (source || null);
      if (!matches || prior.room !== room || prior.agent !== agent || prior.status !== 'done')
        throw Error('기존 요청 상태: ' + prior.status + ' (id: ' + prior.id + ')');
      db.exec('COMMIT');
      return { id: prior.id, room, agent, answer: prior.answer, model: prior.model, effort: prior.effort,
        profile: prior.profile || effProfile, route: prior.route, usage: safeJson(prior.usage_json), deduped: true,
        transferApplied: prior.transfer_applied, savedChars: prior.saved_chars, budgetWarning: prior.budget_warning };
    }
    if (prompt.length > MAX_PROMPT_CHARS)
      throw Error(`최종 전송 프롬프트가 ${MAX_PROMPT_CHARS.toLocaleString()}자를 초과했습니다 (현재 ${prompt.length.toLocaleString()}자).`);
    db.prepare(`INSERT INTO turns (id,room,agent,sender,prompt,source,status,started,updated,model,effort,cwd,owner,
        profile,profile_hash,prompt_hash,request_hash,transfer_applied,saved_chars,delivery_epoch,dispatch_state)
      VALUES(?,?,?,?,?,?,'running',?,?,?,?,?,?,?,?,?,?,?,?,?,'not_sent')`)
      .run(id, room, agent, relay?.sender || 'user', prompt, source || null, now, now, effSettings.model, effSettings.effort,
        threadCwd, process.pid, effProfile, effHash, sha256(prompt), requestHash, transferApplied ?? null,
        savedChars ?? null, relay ? Number(last?.context_epoch || 0) : null);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (String(error).includes('UNIQUE')) throw Error('이 대화에서 응답을 작성하고 있습니다.');
    throw error;
  }
  controllers.set(id, { room, agent, controller });
  let pending = null, flushTimer = null, lastWrite = 0;
  const flush = () => {
    flushTimer = null;
    if (!pending) return;
    const p = pending; pending = null; lastWrite = Date.now();
    try {
      const partialVal = streamPartial && typeof p.partial === 'string' ? p.partial.slice(-200000) : null;
      writeProgress.run({partial: partialVal, activity: p.activity ?? null, updated: lastWrite, id});
    } catch {}
  };
  const onProgress = p => {
    pending = { ...pending, ...p };
    if (!flushTimer) flushTimer = setTimeout(flush, Math.max(0, PROGRESS_THROTTLE_MS - (Date.now() - lastWrite)));
  };
  const onDispatchState = state => {
    try { writeDispatch.run(state, Date.now(), id); } catch {}
  };

  try {
    const session = last?.session || undefined;
    const staleSession = !!(last && last.owner && last.owner !== process.pid);
    const prevUsage = safeJson(last?.usage_json);
    const prevThreadTotal = (agent === 'codex' && session && prevUsage?.thread_total) ? prevUsage.thread_total : null;
    const prevEpoch = Number(last?.context_epoch) || 0;

    const result = await run(room, agent, threadCwd, session, prompt, effSettings, {
      signal: controller.signal,
      onProgress,
      onDispatchState,
      profile: effProfile,
      profileHash: effHash,
      reviewFormat,
      fresh,
      staleSession,
      streamPartial,
      prevThreadTotal
    });
    clearTimeout(flushTimer);
    const doneAt = Date.now();
    const model = result.model || effSettings.model || '';
    const finalEffort = result.effort || effSettings.effort || '';
    const route = result.route || 'native';
    const nextEpoch = prevEpoch + (Number(result.compactions) || 0);
    const usageJson = result.usage ? JSON.stringify(result.usage) : null;

    db.prepare(
      "UPDATE turns SET answer=?,session=?,status='done',error=NULL,partial=NULL,activity=NULL,model=?,effort=?,route=?,usage_json=?,context_epoch=?,dispatch_state='terminal',finished=?,updated=? WHERE id=?"
    ).run(result.answer, result.session, model, finalEffort, route, usageJson, nextEpoch, doneAt, doneAt, id);

    let budgetWarning;
    try {
      budgetWarning = budgetNotice(agent, result.session, result.usage, tokenBudget);
      if (budgetWarning) db.prepare('UPDATE turns SET budget_warning=? WHERE id=?').run(budgetWarning, id);
    } catch (error) {
      // Accounting is advisory. The completed turn is already durable.
      console.error('Token budget accounting:', error.message);
    }
    return {
      transferApplied, savedChars, budgetWarning,
      id, room, agent, answer: result.answer, model, effort: finalEffort,
      profile: effProfile, route, usage: result.usage || null
    };
  } catch (error) {
    clearTimeout(flushTimer); flush();
    const doneAt = Date.now();
    const cancelled = controller.signal.aborted || error?.cancelled;
    const errUsage = error?.usage ? JSON.stringify(error.usage) : null;
    const errRoute = error?.route || null;
    db.prepare(
      "UPDATE turns SET status=?,error=?,activity=NULL,route=coalesce(?,route),usage_json=coalesce(?,usage_json),dispatch_state='terminal',finished=?,updated=? WHERE id=?"
    ).run(cancelled ? 'cancelled' : 'error', cancelled ? '사용자가 중지했습니다.' : error.message, errRoute, errUsage, doneAt, doneAt, id);
    throw cancelled ? Error('사용자가 중지했습니다.') : error;
  } finally {
    controllers.delete(id);
  }
}

export function cancel({ room, agent }) {
  check(room, agent);
  stale();
  const row = db.prepare("SELECT id FROM turns WHERE room=? AND agent=? AND status='running'").get(room, agent);
  if (!row) throw Error('진행 중인 응답이 없습니다.');
  const entry = controllers.get(row.id);
  if (!entry) throw Error('다른 패널 서버가 처리 중인 응답이라 여기서 중지할 수 없습니다.');
  try { writeProgress.run({partial: null, activity: '중지하는 중…', updated: Date.now(), id: row.id}); } catch {}
  entry.controller.abort();
  return { id: row.id, cancelling: true };
}
