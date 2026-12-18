import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const catalogs = new Map();
const inflight = new Map();
const FRESH_TTL = 30 * 60 * 1000;
const STALE_TTL = 24 * 60 * 60 * 1000;
const runFile = promisify(execFile);
const initialize = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } });

async function discover(agent, binary, cwd, discoverCodex) {
  const options = { cwd, windowsHide: true, timeout: 25000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' };
  if (agent === 'codex') {
    // Prefer live Codex app-server model/list RPC to avoid spawning a separate `codex debug models` subprocess (P1).
    if (typeof discoverCodex === 'function') {
      try {
        const rows = await discoverCodex();
        if (Array.isArray(rows) && rows.length) return rows;
      } catch {}
    }
    const { stdout } = await runFile(binary, ['debug', 'models'], options);
    return JSON.parse(stdout).models.filter(m => m.visibility === 'list').map(m => ({
      id: m.slug, label: m.display_name || m.slug, levels: m.supported_reasoning_levels.map(l => l.effort),
      defaultEffort: m.default_reasoning_level || '',
      disabled: /argon/i.test(m.slug) ? '60,000 출력 토큰을 이 경로에서 검증할 수 없습니다.' : ''
    }));
  }
  const probe = runFile(binary, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], options);
  probe.child.stdin.on('error', () => {});
  probe.child.stdin.end(initialize + '\n');
  const { stdout } = await probe;
  const reply = stdout.trim().split(/\r?\n/).map(s => JSON.parse(s)).find(e => e.response?.request_id === 'models');
  return reply.response.response.models.filter(m => m.value !== 'default').map(m => ({
    id: m.resolvedModel || m.value, label: m.displayName, levels: m.supportedEffortLevels || [],
    defaultEffort: '',
    disabled: /argon/i.test(m.resolvedModel || m.value) ? '60,000 출력 토큰을 이 경로에서 검증할 수 없습니다.' : ''
  }));
}

function refresh(agent, binary, cwd, store, discoverCodex) {
  let promise = inflight.get(agent);
  if (promise) return promise;
  promise = discover(agent, binary, cwd, discoverCodex).then(rows => {
    if (!rows.length) throw Error('사용 가능한 모델이 없습니다.');
    const deduped = [...new Map(rows.map(row => [row.id, row])).values()];
    const updated = Date.now();
    catalogs.set(agent, { rows: deduped, updated });
    try { store?.save?.(agent, deduped, updated); } catch {}
    return deduped;
  }).finally(() => {
    if (inflight.get(agent) === promise) inflight.delete(agent);
  });
  inflight.set(agent, promise);
  return promise;
}

function loadCached(agent, store) {
  let entry = catalogs.get(agent);
  if (!entry && store?.load) {
    try {
      const saved = store.load(agent);
      if (Array.isArray(saved?.rows) && saved.rows.length && typeof saved.updated === 'number') {
        entry = { rows: saved.rows, updated: saved.updated };
        catalogs.set(agent, entry);
      }
    } catch {}
  }
  return entry;
}

export async function modelOptions(agent, binary, cwd, { store, force = false, discoverCodex } = {}) {
  const entry = loadCached(agent, store);
  const age = entry ? Date.now() - entry.updated : Infinity;
  if (!force && entry && age < STALE_TTL) {
    if (age >= FRESH_TTL) refresh(agent, binary, cwd, store, discoverCodex).catch(() => {});
    return entry.rows;
  }
  try {
    return await refresh(agent, binary, cwd, store, discoverCodex);
  } catch {
    if (entry && age < STALE_TTL) return entry.rows;
    throw Error('모델 목록을 불러오지 못했습니다 (' + agent + ').');
  }
}

export function warmupModels(agent, binary, cwd, store, discoverCodex) {
  const entry = loadCached(agent, store);
  const age = entry ? Date.now() - entry.updated : Infinity;
  if (!entry || age >= FRESH_TTL) {
    refresh(agent, binary, cwd, store, discoverCodex).catch(() => {});
  }
}
