import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import {
  ask, cancel, history, readTurn, exportPatch, options, saveOptions, legacyRooms,
  warmup, shutdownWorkers, PROFILES, EFFORT_LEVELS, DEFAULT_MAX_RETURN_CHARS
} from './agents.mjs';
import { sessionList, sessionRoom } from './sessions.mjs';

const labels = { codex: 'Codex', claude: 'Claude Code' };
const agents = Object.keys(labels);
const mimeType = 'text/html;profile=mcp-app';
const uri = a => 'ui://codex-claude-chat/' + a + '.html';

const properties = {
  model: { type: 'string' },
  effort: {
    type: 'string',
    description: 'Reasoning effort (' + EFFORT_LEVELS.join('|') + '). Judge task complexity directly (low: simple Q&A, medium: standard coding/review, high: deep architecture/audit). For Claude, keep effort steady within a session to preserve prompt cache.'
  },
  profile: {
    type: 'string',
    enum: PROFILES,
    description: 'Execution profile. Defaults to light (neutral chatDir, no ComfyUI AGENTS/CLAUDE.md or MCP bloat). Use review for read-only inspection or workspace when editing/running project files.'
  },
  agent: { type: 'string', enum: agents },
  room: { type: 'string', description: 'Session room (auto-bound by hook; omit unless needed).' },
  message: { type: 'string' },
  fresh: { type: 'boolean', default: false, description: 'Start a new session for this turn, keeping room history and settings. Delta relays send the full answer. Later turns resume the new session on success.' },
  id: { type: 'string', description: 'Optional idempotency request id (or turn id for read_turn).' },
  source: { type: 'string', description: 'Completed reply turn id in the same room.' },
  task: { type: 'string', description: 'Expected Patch Spec task ID. Must match exactly when supplied.' },
  snapshot: { type: 'string', description: 'Expected Patch Spec snap ID. Must match exactly when supplied.' },
  attach: {
    type: 'array',
    description: 'Local files to read and inject server-side (saves host output tokens).',
    items: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer' },
        endLine: { type: 'integer' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  returnMode: {
    type: 'string',
    enum: ['full', 'brief', 'receipt'],
    description: 'full (default, plain text auto-truncated at maxChars), brief (1200 chars), or receipt (compact JSON id/meta only for multi-hop relays).'
  },
  maxChars: { type: 'integer', description: 'Max answer characters returned (default 8000, max 24000).' },
  part: { type: 'string', enum: ['answer', 'prompt'], description: 'Turn field to read (default answer).' },
  cursor: { type: 'integer', description: 'Character offset for read_turn pagination (default 0).' },
  view: { type: 'string', enum: ['index', 'full', 'changes'], default: 'index' },
  cwd: { type: 'string', description: 'Existing workspace directory. Empty restores the default.' },
  reviewFormat: { type: 'string', enum: ['default','findings'] },
  tokenBudget: { type: 'integer', minimum: 1, description: 'Non-blocking single-turn token warning threshold.' },
  mode: { type: 'string', enum: ['exact','delta'], default: 'exact' },
  baseSource: { type: 'string', description: 'Previously delivered source turn for delta mode.' },
  ifVersion: { type: 'string' },
  query: { type: 'string' },
  includeNonChat: { type: 'boolean' },
  sinceUpdated: { type: 'integer', minimum: 0 },
  runningId: { type: 'string' },
  partialOffset: { type: 'integer', minimum: 0 },
  partialVersion: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', description: 'Number of recent turns to return.' }
};

const schema = (keys, required = [], overrides = {}) => ({
  type: 'object',
  properties: Object.fromEntries(keys.map(k => [k, overrides[k] || properties[k]])),
  required,
  additionalProperties: false
});

const tools = agents.map(a => ({
  name: 'open_' + a,
  title: labels[a],
  description: 'Open the ' + labels[a] + ' chat panel',
  inputSchema: schema(['room']),
  _meta: {
    ui: { resourceUri: uri(a) },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: labels[a] }, { type: 'global', title: labels[a] }] }
  }
}));

tools.push(
  {
    name: 'ask_agent',
    description: 'Ask Codex or Claude Code directly. Defaults to light profile (no workspace bloat); judge task complexity and pass effort directly. Use attach:[{path,startLine?,endLine?}] instead of pasting files. Long replies auto-truncate with nextCursor for read_turn.',
    inputSchema: schema(['agent', 'room', 'message', 'id', 'fresh', 'cwd', 'reviewFormat', 'tokenBudget', 'effort', 'profile', 'attach', 'returnMode', 'maxChars'], ['agent', 'message'])
  },
  {
    name: 'relay_reply',
    description: 'Forward a completed reply (exact or session-verified delta) to the other agent server-side. Judge effort directly; use returnMode:"receipt" to avoid echoing intermediate replies into host context.',
    inputSchema: schema(['agent', 'room', 'message', 'id', 'fresh', 'source', 'mode', 'baseSource', 'cwd', 'reviewFormat', 'tokenBudget', 'effort', 'profile', 'attach', 'returnMode', 'maxChars'], ['agent', 'message', 'source'])
  },
  {
    name: 'read_turn',
    description: 'Read a paginated slice of a turn answer or prompt by id without loading full chat_history.',
    inputSchema: schema(['room', 'id', 'part', 'cursor', 'maxChars'], ['id'])
  },
  {
    name: 'export_patch',
    description: 'Validate a completed same-room Patch Spec v1 reply and export it as a local JSON artifact. Returns path, SHA-256 and metadata only. Does not execute or apply edits.',
    inputSchema: schema(['room', 'source', 'task', 'snapshot'], ['source'])
  },
  {
    name: 'chat_history',
    description: 'Read recent turns in this room. Defaults to compact index view (no running partial); pass view:"full" for full panel history.',
    inputSchema: schema(['room', 'agent', 'view', 'limit', 'sinceUpdated', 'runningId', 'partialOffset', 'partialVersion'], ['agent'])
  },
  {
    name: 'model_options',
    description: 'List models, reasoning levels, profile and workspace settings for this room.',
    inputSchema: schema(['room', 'agent', 'view', 'ifVersion', 'query', 'includeNonChat'], ['agent'],
      { view: { type: 'string', enum: ['selection','catalog'], default: 'selection' } })
  },
  {
    name: 'set_model_options',
    description: 'Save model, reasoning effort, and optional profile for this room and agent. Empty model/effort uses CLI defaults.',
    inputSchema: schema(['room', 'agent', 'model', 'effort', 'profile', 'cwd'], ['agent', 'model', 'effort'])
  },
  {
    name: 'cancel_turn',
    description: 'Stop the reply that Codex or Claude Code is still writing in this room. Use only when the user asks to stop it.',
    inputSchema: schema(['room', 'agent'], ['agent'])
  }
);

// Keep structuredContent ONLY for open_* panels (panel.html:76 relies on structuredContent.panel) (F8).
const packUi = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj });
const packJson = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });

function formatUsageTag(u) {
  if (!u) return '';
  const parts = [`in=${u.input_total ?? 0}`];
  if (u.cache_read) parts.push(`cached=${u.cache_read}`);
  parts.push(`out=${u.output_total ?? 0}`);
  if (u.reasoning_output) parts.push(`reason=${u.reasoning_output}`);
  return ' | tokens: ' + parts.join(',');
}

// Plain-text escape-free response for host ask_agent/relay_reply (F8, F9).
function packTurnResult(res, { returnMode = 'full', maxChars, fresh } = {}) {
  const answer = String(res.answer || '');
  const details = {};
  if (fresh) details.fresh = true;
  if (res.transferApplied) details.transferApplied = res.transferApplied;
  if (res.savedChars != null) details.savedChars = res.savedChars;
  if (res.budgetWarning) details.budgetWarning = res.budgetWarning;
  if (returnMode === 'receipt') {
    return packJson({
      id: res.id,
      room: res.room,
      agent: res.agent,
      status: 'done',
      ...details,
      profile: res.profile || 'light',
      model: res.model || '',
      effort: res.effort || '',
      route: res.route || 'native',
      answerChars: answer.length,
      ...(res.deduped ? { deduped: true } : {}),
      ...(res.usage ? { usage: { in: res.usage.input_total ?? 0, cached: res.usage.cache_read ?? 0, out: res.usage.output_total ?? 0 } } : {})
    });
  }
  const defaultCap = returnMode === 'brief' ? 1200 : DEFAULT_MAX_RETURN_CHARS;
  const limit = Math.max(200, Math.min(24000, Math.trunc(Number(maxChars) || defaultCap)));
  const truncated = answer.length > limit;
  const body = truncated ? answer.slice(0, limit) : answer;
  const meta = [
    `id: ${res.id}`,
    `agent: ${res.agent}`,
    `profile: ${res.profile || 'light'}`,
    `model: ${res.model || 'cli-default'}`,
    ...(res.effort ? [`effort: ${res.effort}`] : []),
    `chars: ${answer.length}`,
    ...Object.entries(details).map(([key,value]) => key + ': ' + value),
    ...(truncated ? [`truncated: true`, `nextCursor: ${limit}`] : []),
    ...(res.deduped ? ['deduped: true'] : [])
  ].join(' | ') + formatUsageTag(res.usage);
  const hint = truncated ? `\n\n[...${answer.length - limit}자 생략 — 계속 읽으려면 read_turn(id="${res.id}", cursor=${limit}) 호출]` : '';
  return { content: [{ type: 'text', text: `${meta}\n---\n${body}${hint}` }] };
}

function packHistory(room, args) {
  const result = history(room, args.agent, args);
  return packJson(args.view === 'changes' ? result : { turns: result });
}

function packTurnSlice(slice) {
  const meta = [
    `id: ${slice.id}`,
    `part: ${slice.part}`,
    `cursor: ${slice.cursor}`,
    `nextCursor: ${slice.nextCursor ?? 'null'}`,
    `eof: ${slice.eof}`,
    `totalChars: ${slice.totalChars}`,
    `sha256: ${slice.sha256}`
  ].join(' | ');
  return { content: [{ type: 'text', text: `${meta}\n---\n${slice.text}` }] };
}

async function handle(method, p) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(p.protocolVersion) ? p.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'codex-claude-chat', version: '1.7.0' }
      };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'resources/list': return { resources: agents.map(a => ({ uri: uri(a), name: labels[a], mimeType })) };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'resources/read': {
      const a = agents.find(a => uri(a) === p.uri); if (!a) throw Error('Unknown resource');
      return {
        contents: [{
          uri: p.uri,
          mimeType,
          text: readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
            .replaceAll('__AGENT__', a)
            .replaceAll('__NAME__', labels[a])
            .replace('__CATALOG__', () => JSON.stringify({ sessions: sessionList(), legacy: legacyRooms() }).replaceAll('<', '\\u003c'))
        }]
      };
    }
    case 'tools/call': {
      const v = { ...p.arguments };
      const meta = p._meta || {};
      const nativeRoom = sessionRoom(meta.conversationId) || sessionRoom(meta['com.google.antigravity/conversationId']);
      const boundRoom = nativeRoom || (typeof v.room === 'string' && v.room.startsWith('ag:') ? sessionRoom(v.room.slice(3)) : null);
      try {
        if (!nativeRoom && p.name === 'chat_history' && typeof v.room === 'string' && v.room.startsWith('old:')) {
          const old = v.room.slice(4); if (!legacyRooms().includes(old)) throw Error('이전 대화방을 찾을 수 없습니다.');
          return packHistory(old, v);
        }
        if (tools.slice(0, 2).some(t => t.name === p.name)) return packUi({ panel: p.name.slice(5), room: boundRoom });
        if (!boundRoom) throw Error('Antigravity 세션을 선택하거나 해당 대화에서 패널을 열어 주세요. 현재 대화에서 도구를 호출할 때는 해당 대화 UUID 앞에 ag:를 붙인 room을 사용할 수 있습니다.');
        v.room = boundRoom;
        if (p.name === 'model_options') return packJson({ ...await options(v.room, v.agent, v), nativeMeta: !!nativeRoom });
        if (p.name === 'set_model_options') return packJson(await saveOptions(v));
        if (p.name === 'chat_history') return packHistory(v.room, v);
        if (p.name === 'read_turn') return packTurnSlice(readTurn(v));
        if (p.name === 'export_patch') return packJson(exportPatch(v));
        if (p.name === 'cancel_turn') return packJson(cancel(v));
        if ((p.name === 'ask_agent' && !v.source) || (p.name === 'relay_reply' && v.source)) {
          const res = await ask(v);
          return packTurnResult(res, v);
        }
        throw Error('Unknown tool or invalid source');
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: e.message }] };
      }
    }
    default: throw Error('Method not found');
  }
}

const input = createInterface({ input: process.stdin });
setImmediate(() => warmup());
input.once('close', shutdownWorkers);
input.on('line', async line => {
  let req;
  try {
    req = JSON.parse(line); if (req.id == null) return;
    const result = await handle(req.method, req.params || {});
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: -32601, message: e.message } }) + '\n');
  }
});
