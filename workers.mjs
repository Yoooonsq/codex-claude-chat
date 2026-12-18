import { spawn } from 'node:child_process';

export const TURN_TIMEOUT = 1_800_000;
export const CODEX_AUTO_COMPACT_TOKENS = 405_000;
export const CLAUDE_AUTO_COMPACT_TOKENS = 436_000;

export const REVIEW_FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'PASS_WITH_REVISIONS', 'BLOCK'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          location: { type: 'string' },
          issue: { type: 'string' },
          fix: { type: 'string' }
        },
        required: ['id', 'severity', 'location', 'issue', 'fix'],
        additionalProperties: false
      }
    }
  },
  required: ['verdict', 'summary', 'findings'],
  additionalProperties: false
};

const REVIEW_FINDINGS_INSTRUCTION = 'Return ONLY concise JSON matching the review findings schema. Do not quote large blocks of the source document or add preamble.';

const CLAUDE_IDLE_MS = 10 * 60 * 1000;
const CODEX_IDLE_MS = 15 * 60 * 1000;
const CODEX_THREAD_IDLE_MS = 10 * 60 * 1000;
const CLAUDE_PERMISSION_MODE = 'auto';

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.CLAUDECODE;
  delete env.CODEX_THREAD_ID;
  return env;
}

function cancelledError() {
  const err = new Error('사용자가 중지했습니다.');
  err.cancelled = true;
  return err;
}

function clip(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function codexActivity(item) {
  switch (item?.type) {
    case 'reasoning': return '생각하는 중';
    case 'commandExecution': return '명령 실행: ' + clip(item.command);
    case 'mcpToolCall': return '도구 호출: ' + clip([item.server, item.tool].filter(Boolean).join('.'));
    case 'dynamicToolCall': return '도구 호출';
    case 'webSearch': return '웹 검색: ' + clip(item.query);
    case 'fileChange': return '파일 변경: ' + clip((item.changes || []).map(c => c.path).filter(Boolean).join(', '));
    case 'imageView': return '이미지 보는 중';
    case 'agentMessage': return '답변 작성 중';
    case 'contextCompaction': return '대화 압축 중';
    case 'userMessage': case 'hookPrompt': return undefined;
    default: return item?.type ? '작업 중: ' + item.type : undefined;
  }
}

function isProxyModel(modelName) {
  return typeof modelName === 'string' && /^ocx-/i.test(modelName);
}

function normalizeClaudeUsage(event, resolvedModel) {
  const modelUsage = event?.modelUsage && typeof event.modelUsage === 'object' ? event.modelUsage : null;
  const usage = event?.usage && typeof event.usage === 'object' ? event.usage : null;
  let inputUncached = 0, cacheRead = 0, cacheWrite = 0, outputTotal = 0;
  let source = 'unknown';

  if (modelUsage && Object.keys(modelUsage).length > 0) {
    source = 'modelUsage';
    for (const m of Object.values(modelUsage)) {
      if (!m || typeof m !== 'object') continue;
      inputUncached += Number(m.inputTokens ?? m.input_tokens ?? 0) || 0;
      cacheRead += Number(m.cacheReadInputTokens ?? m.cache_read_input_tokens ?? 0) || 0;
      cacheWrite += Number(m.cacheCreationInputTokens ?? m.cache_creation_input_tokens ?? 0) || 0;
      outputTotal += Number(m.outputTokens ?? m.output_tokens ?? 0) || 0;
    }
  } else if (usage) {
    source = 'usage';
    inputUncached = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0;
    cacheRead = Number(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? 0) || 0;
    cacheWrite = Number(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? 0) || 0;
    outputTotal = Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0;
  }

  const inputTotal = inputUncached + cacheRead + cacheWrite;
  const modelKeys = modelUsage ? Object.keys(modelUsage) : [];
  const route = (isProxyModel(resolvedModel) || modelKeys.some(isProxyModel)) ? 'proxy' : 'native';
  const reportedCost = typeof event?.total_cost_usd === 'number' ? event.total_cost_usd : null;

  return {
    route,
    usage: source === 'unknown' ? null : {
      provider: 'claude',
      route,
      resolved_model: resolvedModel || modelKeys[0] || '',
      accounting_scope: source,
      input_total: inputTotal,
      input_uncached: inputUncached,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      output_total: outputTotal,
      reported_cost_usd: route === 'native' ? reportedCost : null,
      cost_note: route === 'proxy' ? 'proxy_route_unpriced' : undefined,
      coverage: source === 'unknown' ? 'unknown' : 'exact',
      model_usage: modelUsage
    }
  };
}

const tokenFields = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];
function tokenCounts(x) {
  return x && typeof x === 'object'
    ? Object.fromEntries(tokenFields.map(k => [k, Number(x[k]) || 0]))
    : null;
}

export function normalizeCodexUsage(tokenUsage, prevThreadTotal, resolvedModel, opts = {}) {
  if (!tokenUsage || typeof tokenUsage !== 'object') return null;
  const total = tokenCounts(tokenUsage.total);
  const prev = tokenCounts(prevThreadTotal);
  const last = tokenUsage.last;
  const unanchored = !!opts.resumedSession && !prev;
  const reset = !!(total && prev && tokenFields.some(k => total[k] < prev[k]));
  const diff = total && prev && !reset;
  const first = total && !prev && !unanchored;

  // Never attribute an unanchored resumed thread's lifetime usage to a single turn; keep total as next anchor.
  const counts = diff
    ? Object.fromEntries(tokenFields.map(k => [k, total[k] - prev[k]]))
    : first
      ? total
      : tokenCounts(last) || tokenCounts({});

  const { inputTokens: i, cachedInputTokens: c } = counts;
  return {
    provider: 'codex',
    route: 'native',
    resolved_model: resolvedModel || '',
    accounting_scope: unanchored ? 'thread_resume_unanchored' : diff ? 'thread_delta' : first ? 'thread_first' : 'last_call',
    coverage: (diff || first) && c <= i ? 'exact' : 'partial',
    counter_reset: reset,
    input_total: i,
    input_uncached: Math.max(0, i - c),
    cache_read: c,
    cache_write: counts.cacheWriteInputTokens,
    output_total: counts.outputTokens,
    reasoning_output: counts.reasoningOutputTokens,
    context_window: typeof tokenUsage.modelContextWindow === 'number' ? tokenUsage.modelContextWindow : null,
    context_used: last?.totalTokens ?? null,
    last_call_input: last?.inputTokens == null ? null : Number(last.inputTokens),
    thread_total: total
  };
}

const toolKinds = new Set([
  'commandexecution', 'mcptoolcall', 'dynamictoolcall',
  'collabagenttoolcall', 'collabtoolcall', 'websearch',
  'filechange', 'imageview', 'imagegeneration'
]);

function newMetrics(startedAt = Date.now()) {
  return {
    startedAt,
    toolCalls: 0,
    tokenUpdates: 0,
    compactions: 0,
    toolIds: new Set(),
    usageKeys: new Set(),
    compactIds: new Set(),
    compactSignals: new Map()
  };
}

function observeItem(t, item, id = item?.id) {
  if (!item || id == null || id === '') return;
  const kind = String(item.type).replaceAll('_', '').toLowerCase();
  if (toolKinds.has(kind)) {
    t.toolIds.add(id);
    t.toolCalls = t.toolIds.size;
  } else if (kind === 'contextcompaction') {
    t.compactIds.add(id);
    t.compactions = Math.max(t.compactions, t.compactIds.size);
  }
}

function observeTokens(t, u) {
  const key = JSON.stringify([tokenCounts(u.total), tokenCounts(u.last), u.total?.totalTokens, u.last?.totalTokens]);
  if (t.usageKeys.has(key)) return;
  t.usageKeys.add(key);
  t.tokenUpdates++;
  t.tokenUsage = u;
}

function observeCompact(t, method) {
  const n = (t.compactSignals.get(method) || 0) + 1;
  t.compactSignals.set(method, n);
  t.compactions = Math.max(t.compactions, n);
}

function withMetrics(usage, t, session, profile, effort, prev) {
  if (!usage) return null;
  return {
    ...usage,
    compactions: t.compactions,
    thread_started: !session,
    has_previous_total: !!prev,
    profile,
    effort: effort || '',
    duration_ms: Math.max(0, Date.now() - t.startedAt),
    tool_calls: t.toolCalls,
    token_updates: t.tokenUpdates
  };
}

// --- Codex persistent single app-server (per-thread cwd/config/sandbox) ---
let codexServer = null;

function createCodexServer(binaryPath, serverCwd) {
  const child = spawn(binaryPath, ['app-server', '--stdio'], {
    cwd: serverCwd,
    env: cleanEnv(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let seq = 1;
  let buf = '';
  let stderr = '';
  let closed = false;
  let idleTimer = null;
  let sweepTimer = null;
  const pendingRpc = new Map();
  const activeTurns = new Map();
  const threadInfo = new Map();

  const server = {
    binaryPath,
    serverCwd,
    defaults: { model: '', effort: '' },
    disableable: { mcpKeys: [], enabledPlugins: [], skillPaths: [] },
    ready: null,
    rpc,
    runTurn,
    listModels,
    hasActiveTurns: () => activeTurns.size > 0,
    close
  };

  function buildThreadConfig(profile) {
    const cfg = { model_auto_compact_token_limit: CODEX_AUTO_COMPACT_TOKENS };
    if (profile === 'light' || profile === 'review') {
      if (server.disableable.mcpKeys.length) {
        cfg.mcp_servers = Object.fromEntries(server.disableable.mcpKeys.map(k => [k, { enabled: false }]));
      }
      if (server.disableable.enabledPlugins.length) {
        cfg.plugins = Object.fromEntries(server.disableable.enabledPlugins.map(id => [id, { enabled: false }]));
      }
      if (server.disableable.skillPaths.length) {
        cfg.skills = { config: server.disableable.skillPaths.map(path => ({ path, enabled: false })) };
      }
      cfg.web_search = 'disabled';
      cfg.features = profile === 'light'
        ? {
            shell_tool: false,
            unified_exec: false,
            apps: false,
            plugins: false,
            multi_agent: false,
            browser_use: false,
            computer_use: false,
            in_app_browser: false,
            image_generation: false,
            sleep_tool: false,
            view_image: false,
            skip_host_skill_discovery: true
          }
        : {
            apps: false,
            plugins: false,
            multi_agent: false,
            browser_use: false,
            computer_use: false,
            in_app_browser: false,
            image_generation: false,
            sleep_tool: false,
            skip_host_skill_discovery: true
          };
    }
    return cfg;
  }

  function sweepIdleThreads() {
    if (closed) return;
    const now = Date.now();
    for (const [tid, info] of [...threadInfo.entries()]) {
      if (activeTurns.has(tid)) continue;
      if (now - (info.lastUsed || 0) >= CODEX_THREAD_IDLE_MS) {
        threadInfo.delete(tid);
        rpc('thread/unsubscribe', { threadId: tid }, 10_000).catch(() => {});
      }
    }
  }

  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (closed || activeTurns.size > 0 || pendingRpc.size > 0) return;
    idleTimer = setTimeout(() => {
      if (activeTurns.size === 0 && pendingRpc.size === 0) close();
    }, CODEX_IDLE_MS);
    idleTimer.unref?.();
  }

  function failAll(reason) {
    for (const h of pendingRpc.values()) {
      clearTimeout(h.timer);
      h.reject(new Error(reason));
    }
    pendingRpc.clear();
    for (const t of activeTurns.values()) {
      clearTimeout(t.timer);
      t.reject(t.cancelled ? cancelledError() : new Error(reason));
    }
    activeTurns.clear();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    clearInterval(sweepTimer);
    if (codexServer === server) codexServer = null;
    failAll(stderr.trim().slice(-1100) || 'Codex app-server closed');
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
  }

  function rpc(method, params, timeoutMs = 30_000) {
    if (closed) return Promise.reject(new Error('Codex app-server closed'));
    clearTimeout(idleTimer);
    const id = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`Codex RPC timeout: ${method}`));
        scheduleIdle();
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  async function listModels() {
    await server.ready;
    let cursor = null;
    const rows = [];
    do {
      const res = await rpc('model/list', cursor ? { cursor, limit: 100 } : { limit: 100 }, 15_000);
      for (const m of res?.data || []) {
        if (m.hidden) continue;
        const id = m.model || m.id;
        if (!id) continue;
        rows.push({
          id,
          label: m.displayName || id,
          levels: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort).filter(Boolean),
          defaultEffort: m.defaultReasoningEffort || '',
          disabled: /argon/i.test(id) ? '60,000 출력 토큰을 이 경로에서 검증할 수 없습니다.' : ''
        });
      }
      cursor = res?.nextCursor || null;
    } while (cursor);
    return rows;
  }

  // Exact threadId (+ turnId when known) matching ONLY — no 1-active fallback (F3).
  function findTurn(params) {
    const tid = params?.threadId || params?.thread_id || params?.turn?.threadId;
    if (!tid || !activeTurns.has(tid)) return null;
    const turn = activeTurns.get(tid);
    const notifTurnId = params?.turnId || params?.turn_id || params?.turn?.id;
    if (notifTurnId && turn.turnId && notifTurnId !== turn.turnId) return null;
    return { tid, turn };
  }

  function progress(turn, activity) {
    if (!turn.onProgress) return;
    if (!turn.streamPartial) {
      if (activity !== undefined) { try { turn.onProgress({ activity }); } catch {} }
      return;
    }
    const partial = [...turn.messages.values()].filter(Boolean).join('\n\n');
    try { turn.onProgress(activity === undefined ? { partial } : { partial, activity }); } catch {}
  }

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', s => { stderr = (stderr + s).slice(-3000); });
  child.stdin.on('error', () => {});
  child.once('error', err => { stderr = err.message || stderr; close(); });
  child.once('close', () => close());

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    if (buf.length > 8_000_000) { close(); return; }
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }

      if (msg.id != null && !msg.method && pendingRpc.has(msg.id)) {
        const h = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        clearTimeout(h.timer);
        if (msg.error) h.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else h.resolve(msg.result);
        scheduleIdle();
        continue;
      }

      if (msg.id != null && msg.method) {
        try {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'This chat panel cannot show approval or input requests' }
          }) + '\n');
        } catch {}
        continue;
      }

      if (!msg.method) continue;
      const params = msg.params || {};

      if (msg.method === 'turn/started') {
        const hit = findTurn(params);
        if (hit && params.turn?.id && !hit.turn.turnId) {
          hit.turn.turnId = params.turn.id;
          try { hit.turn.onDispatchState?.('accepted', hit.turn.turnId); } catch {}
          if (hit.turn.cancelled) hit.turn.interrupt();
        }
      } else if (msg.method === 'thread/tokenUsage/updated') {
        const hit = findTurn(params);
        if (hit && params.tokenUsage) {
          observeTokens(hit.turn, params.tokenUsage);
        }
      } else if (msg.method === 'thread/compacted' || msg.method === 'contextCompacted') {
        const hit = findTurn(params);
        if (hit) observeCompact(hit.turn, msg.method);
      } else if (msg.method === 'item/agentMessage/delta') {
        const hit = findTurn(params);
        if (hit && typeof params.delta === 'string') {
          const key = params.itemId || '_';
          hit.turn.messages.set(key, (hit.turn.messages.get(key) || '') + params.delta);
          progress(hit.turn);
        }
      } else if (msg.method === 'item/started') {
        const hit = findTurn(params);
        const activity = codexActivity(params.item);
        if (hit && activity) progress(hit.turn, activity);
      } else if (msg.method === 'item/completed') {
        const item = params.item;
        const hit = findTurn(params);
        if (hit && item) {
          observeItem(hit.turn, item, item.id ?? params.itemId);
        }
        if (hit && item && (item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') {
          hit.turn.text = item.text;
          hit.turn.messages.set(item.id || '_', item.text);
          progress(hit.turn);
        }
      } else if (msg.method === 'turn/completed') {
        const hit = findTurn(params);
        if (hit) {
          const { tid, turn } = hit;
          activeTurns.delete(tid);
          clearTimeout(turn.timer);
          try { turn.onDispatchState?.('terminal', turn.turnId); } catch {}
          const status = params.turn?.status;
          const errMsg = params.turn?.error?.message || params.error?.message;
          if (turn.cancelled) {
            turn.reject(cancelledError());
          } else if (status === 'failed' || status === 'interrupted') {
            turn.reject(new Error((errMsg || `Codex turn ${status}`).slice(-1100)));
          } else {
            const answer = turn.text || [...turn.messages.values()].filter(Boolean).pop();
            if (!answer) turn.reject(new Error((errMsg || 'No final response - check CLI login').slice(-1100)));
            else turn.resolve({ session: tid, answer, tokenUsage: turn.tokenUsage, compactions: turn.compactions });
          }
          scheduleIdle();
        }
      }
    }
  });

  async function runTurn(cwd, session, prompt, { model, effort }, opts = {}) {
    const startedAt = opts.startedAt ?? Date.now();
    const {
      signal,
      onProgress,
      onDispatchState,
      profile = 'light',
      reviewFormat = 'default',
      staleSession = false,
      streamPartial = false,
      prevThreadTotal = null,
      markDispatched
    } = opts;
    try { onProgress?.({ activity: 'Codex 준비 중' }); } catch {}
    await server.ready;
    if (signal?.aborted) throw cancelledError();
    clearTimeout(idleTimer);

    const threadConfig = buildThreadConfig(profile);
    const sandbox = (profile === 'light' || profile === 'review') ? 'read-only' : undefined;
    let tid = session;

    if (tid) {
      if (activeTurns.has(tid)) throw new Error('이 대화에서 응답을 작성하고 있습니다.');
      if (staleSession && threadInfo.has(tid)) {
        await rpc('thread/unsubscribe', { threadId: tid }).catch(() => {});
        threadInfo.delete(tid);
      }
      if (!threadInfo.has(tid)) {
        const res = await rpc('thread/resume', {
          threadId: tid,
          cwd,
          approvalPolicy: 'never',
          excludeTurns: true,
          ...(sandbox ? { sandbox } : {}),
          config: threadConfig
        });
        threadInfo.set(tid, {
          model: res?.model || server.defaults.model || '',
          effort: res?.reasoningEffort || server.defaults.effort || '',
          lastUsed: Date.now()
        });
      }
    } else {
      const res = await rpc('thread/start', {
        cwd,
        approvalPolicy: 'never',
        ...(sandbox ? { sandbox } : {}),
        ...(model ? { model } : {}),
        config: threadConfig
      });
      tid = res?.thread?.id || res?.id;
      if (!tid) throw new Error('Codex thread/start returned no thread id');
      threadInfo.set(tid, {
        model: res?.model || server.defaults.model || '',
        effort: res?.reasoningEffort || server.defaults.effort || '',
        lastUsed: Date.now()
      });
    }

    if (activeTurns.has(tid)) throw new Error('이 대화에서 응답을 작성하고 있습니다.');
    const info = threadInfo.get(tid);
    info.lastUsed = Date.now();

    // Sticky model/effort reset fix (F15): ReasoningEffort minLength is 1, so restore explicit CLI default when resetting.
    const wantModel = model || (server.defaults.model && info.model && info.model !== server.defaults.model ? server.defaults.model : '');
    const wantEffort = effort || (server.defaults.effort && info.effort && info.effort !== server.defaults.effort ? server.defaults.effort : '');

    const entry = {
      ...newMetrics(startedAt),
      turnId: null,
      cancelled: false,
      text: '',
      messages: new Map(),
      tokenUsage: null,
      streamPartial,
      onProgress,
      onDispatchState,
      interrupt() {
        if (!entry.turnId) return;
        rpc('turn/interrupt', { threadId: tid, turnId: entry.turnId }).catch(() => {});
      }
    };
    const turnPromise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      entry.timer = setTimeout(() => {
        if (activeTurns.get(tid) === entry) activeTurns.delete(tid);
        entry.interrupt();
        reject(new Error('Codex 응답 시간이 초과되었습니다.'));
        scheduleIdle();
      }, TURN_TIMEOUT);
    });
    turnPromise.catch(() => {});
    activeTurns.set(tid, entry);

    const onAbort = () => {
      entry.cancelled = true;
      try { onProgress?.({ activity: '중지하는 중…' }); } catch {}
      entry.interrupt();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      markDispatched?.();
      try { onDispatchState?.('dispatching', null); } catch {}
      const res = await rpc('turn/start', {
        threadId: tid,
        cwd,
        input: [{ type: 'text', text: reviewFormat === 'findings' ? REVIEW_FINDINGS_INSTRUCTION + '\n\n' + prompt : prompt }],
        ...(wantModel ? { model: wantModel } : {}),
        ...(wantEffort ? { effort: wantEffort } : {}),
        ...(reviewFormat === 'findings' ? { outputSchema: REVIEW_FINDINGS_SCHEMA } : {})
      });
      if (!entry.turnId && res?.turn?.id) {
        entry.turnId = res.turn.id;
        try { onDispatchState?.('accepted', entry.turnId); } catch {}
      }
      if (entry.cancelled) entry.interrupt();
      else if (!entry.messages.size) { try { onProgress?.({ activity: '모델 응답 대기 중' }); } catch {} }
    } catch (err) {
      if (activeTurns.get(tid) === entry) activeTurns.delete(tid);
      clearTimeout(entry.timer);
      signal?.removeEventListener('abort', onAbort);
      scheduleIdle();
      throw err;
    }

    if (wantModel) info.model = wantModel;
    if (wantEffort) info.effort = wantEffort;
    const measuredUsage = raw => withMetrics(
      normalizeCodexUsage(raw, prevThreadTotal, info.model, { resumedSession: !!session }),
      entry, session, profile, info.effort, prevThreadTotal
    );
    try {
      const out = await turnPromise;
      info.lastUsed = Date.now();
      const usage = measuredUsage(out.tokenUsage);
      return {
        session: out.session,
        answer: out.answer,
        model: info.model,
        effort: info.effort,
        route: 'native',
        usage,
        compactions: entry.compactions
      };
    } catch (err) {
      if (err && typeof err === 'object') {
        const usage = measuredUsage(entry.tokenUsage);
        if (usage) {
          usage.coverage = 'partial';
          err.usage = usage;
          err.route = 'native';
        }
        err.compactions = entry.compactions;
        err.tool_calls = entry.toolCalls;
        err.duration_ms = Math.max(0, Date.now() - entry.startedAt);
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  server.ready = rpc('initialize', { clientInfo: { name: 'codex-claude-chat', version: '1.7.0' } }, 20_000)
    .then(async () => {
      try {
        const [cfgRes, skRes] = await Promise.all([
          rpc('config/read', { cwd: serverCwd }, 10_000),
          rpc('skills/list', { cwds: [serverCwd] }, 10_000).catch(() => null)
        ]);
        const c = cfgRes?.config || {};
        server.defaults = {
          model: typeof c.model === 'string' ? c.model : '',
          effort: typeof c.model_reasoning_effort === 'string' ? c.model_reasoning_effort : ''
        };
        const skillPaths = (skRes?.data?.[0]?.skills || [])
          .filter(s => s && s.enabled !== false && typeof s.path === 'string')
          .map(s => s.path);
        server.disableable = {
          mcpKeys: Object.keys(c.mcp_servers || {}),
          enabledPlugins: Object.entries(c.plugins || {})
            .filter(([, v]) => v && v.enabled !== false)
            .map(([k]) => k),
          skillPaths
        };
      } catch {}
      sweepTimer = setInterval(sweepIdleThreads, 60_000);
      sweepTimer.unref?.();
      scheduleIdle();
    })
    .catch(err => { close(); throw err; });

  return server;
}

function getCodexServer(binaryPath, serverCwd) {
  if (codexServer && codexServer.binaryPath !== binaryPath && !codexServer.hasActiveTurns()) {
    codexServer.close();
  }
  if (!codexServer) codexServer = createCodexServer(binaryPath, serverCwd);
  return codexServer;
}

export async function listCodexModels(binaryPath, serverCwd) {
  return getCodexServer(binaryPath, serverCwd).listModels();
}

// Fallback: codex exec ONLY when pre-dispatch server init/transport fails (never after turn/start dispatch).
function runCodexExecFallback(binaryPath, cwd, session, prompt, { model, effort }, opts = {}) {
  const { signal, onProgress, onDispatchState, profile = 'light', prevThreadTotal = null } = opts;
  const metrics = newMetrics(opts.startedAt ?? Date.now());
  const args = [
    'exec', '--skip-git-repo-check', '--json',
    '-c', 'model_auto_compact_token_limit=' + CODEX_AUTO_COMPACT_TOKENS,
    ...(profile === 'light' ? ['-s', 'read-only', '-c', 'features.shell_tool=false', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'web_search="disabled"'] : []),
    ...(profile === 'review' ? ['-s', 'read-only', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'web_search="disabled"'] : []),
    ...(session ? ['resume', session] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
    '-'
  ];
  if (signal?.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    try { onDispatchState?.('dispatching', null); } catch {}
    const child = spawn(binaryPath, args, { cwd, env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', err = '', text = '', sid = session, settled = false, execUsage = null, failed = false;

    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { onDispatchState?.('terminal', null); } catch {}
      const usage = withMetrics(execUsage, metrics, session, profile, effort, prevThreadTotal);
      if (ok) resolve({ ...val, model: model || '', effort: effort || '', route: 'native', usage, compactions: metrics.compactions });
      else {
        if (val && typeof val === 'object') {
          if (usage) {
            usage.coverage = 'partial';
            val.usage = usage;
            val.route = 'native';
          }
          val.compactions = metrics.compactions;
          val.tool_calls = metrics.toolCalls;
          val.duration_ms = Math.max(0, Date.now() - metrics.startedAt);
        }
        reject(val);
      }
    };
    const onAbort = () => {
      try { child.kill(); } catch {}
      finish(false, cancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(false, new Error('Codex 응답 시간이 초과되었습니다.'));
    }, TURN_TIMEOUT);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', s => { err = (err + s).slice(-3000); });
    child.stdin.on('error', () => {});
    child.once('error', e => finish(false, e));

    function processLine(line) {
      if (settled || !line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'thread.started') sid = event.thread_id;
      if (event.type === 'item.completed') {
        observeItem(metrics, event.item, event.item?.id ?? event.item_id);
        if (event.item?.type === 'agent_message') {
          text = event.item.text;
          try { onProgress?.({ partial: text }); } catch {}
        }
      }
      if (event.type === 'turn.failed') {
        failed = true;
        err = event.error?.message || err;
      }
      if (event.type === 'turn.completed') {
        if (event.usage) {
          const u = event.usage;
          const inTok = Number(u.input_tokens) || 0;
          const cacheTok = Number(u.cached_input_tokens) || 0;
          const outTok = Number(u.output_tokens) || 0;
          execUsage = {
            provider: 'codex', route: 'native', resolved_model: model || '',
            accounting_scope: session ? 'exec_resume' : 'exec_turn',
            input_total: inTok,
            input_uncached: Math.max(0, inTok - cacheTok),
            cache_read: cacheTok,
            cache_write: Number(u.cache_write_input_tokens) || 0,
            output_total: outTok,
            reasoning_output: Number(u.reasoning_output_tokens) || 0,
            context_window: null, context_used: null, last_call_input: null,
            counter_reset: false,
            coverage: (!session && cacheTok <= inTok) ? 'exact' : 'partial',
            thread_total: null
          };
        }
        if (!failed && sid && text) {
          finish(true, { session: sid, answer: text });
          const k = setTimeout(() => { try { child.kill(); } catch {} }, 5000);
          k.unref?.();
          child.once('close', () => clearTimeout(k));
        }
      }
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      buf += chunk;
      if (buf.length > 8_000_000) {
        try { child.kill(); } catch {}
        finish(false, new Error('Codex exec 출력 버퍼 제한을 초과했습니다.'));
        return;
      }
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) processLine(line);
    });

    child.once('close', code => {
      if (settled) return;
      if (buf.trim()) processLine(buf);
      if (settled) return;
      if (failed || code !== 0 || !sid || !text) {
        finish(false, new Error((err || 'No final response - check CLI login').slice(-1100)));
      } else {
        finish(true, { session: sid, answer: text });
      }
    });

    child.stdin.end(prompt);
  });
}

export async function runCodex(binaryPath, serverCwd, threadCwd, session, prompt, settings, opts = {}) {
  opts = { ...opts, startedAt: Date.now() };
  if (opts.fresh === true) {
    session = undefined;
    opts.prevThreadTotal = null;
    opts.staleSession = false;
  }
  let dispatched = false;
  try {
    return await getCodexServer(binaryPath, serverCwd).runTurn(threadCwd, session, prompt, settings, {
      ...opts,
      markDispatched: () => { dispatched = true; }
    });
  } catch (err) {
    if (err?.cancelled || opts.signal?.aborted) throw err?.cancelled ? err : cancelledError();
    // exec fallback has no output schema, so a findings turn must stay on app-server.
    if (!dispatched && opts.reviewFormat !== 'findings' && /timeout|closed|ENOENT|thread\/resume|initialize/i.test(String(err?.message))) {
      if (codexServer) codexServer.close();
      return runCodexExecFallback(binaryPath, threadCwd, session, prompt, settings, opts);
    }
    throw err;
  }
}

export function warmupCodex(binaryPath, serverCwd) {
  try { getCodexServer(binaryPath, serverCwd).ready.catch(() => {}); } catch {}
}

// --- Claude persistent stream-json worker pool (per room) ---
const claudeWorkers = new Map();

function buildClaudeProfileArgs(profile, cwd, reviewFormat) {
  const autoCompact = ['--autocompact', String(CLAUDE_AUTO_COMPACT_TOKENS)];
  const schemaArgs = reviewFormat === 'findings'
    ? ['--json-schema', JSON.stringify(REVIEW_FINDINGS_SCHEMA), '--append-system-prompt', REVIEW_FINDINGS_INSTRUCTION]
    : [];
  if (profile === 'light') {
    return [
      '--setting-sources', 'user',
      '--tools', '',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--disable-slash-commands',
      '--no-chrome',
      '--permission-mode', 'dontAsk',
      '--permission-prompts', 'none',
      ...autoCompact,
      ...schemaArgs
    ];
  }
  if (profile === 'review') {
    return [
      '--setting-sources', 'user',
      '--tools', 'Read,Glob,Grep',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--disable-slash-commands',
      '--no-chrome',
      '--permission-mode', 'dontAsk',
      '--permission-prompts', 'none',
      '--add-dir', cwd,
      ...autoCompact,
      ...schemaArgs
    ];
  }
  return [
    '--no-chrome',
    '--permission-mode', CLAUDE_PERMISSION_MODE,
    ...autoCompact,
    ...schemaArgs
  ];
}

function createClaudeWorker(binaryPath, cwd, room, session, { model, effort, profile, profileHash, reviewFormat, streamPartial }) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    ...(streamPartial ? ['--include-partial-messages'] : []),
    ...buildClaudeProfileArgs(profile, cwd, reviewFormat),
    ...(session ? ['--resume', session] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : [])
  ];
  const extraEnv = effort ? { CLAUDE_CODE_EFFORT_LEVEL: effort } : {};
  const child = spawn(binaryPath, args, {
    cwd,
    env: cleanEnv(extraEnv),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let buf = '';
  let stderr = '';
  let idleTimer = null;
  let current = null;

  const worker = {
    room,
    cwd,
    profile,
    profileHash,
    reviewFormat: reviewFormat || 'default',
    streamPartial: !!streamPartial,
    model: model || '',
    effort: effort || '',
    resolvedModel: '',
    session: session || null,
    closed: false,
    busy: false,
    send,
    close
  };

  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (worker.closed || worker.busy) return;
    idleTimer = setTimeout(() => {
      if (!worker.busy) close();
    }, CLAUDE_IDLE_MS);
    idleTimer.unref?.();
  }

  function finishCurrent() {
    const c = current;
    current = null;
    worker.busy = false;
    clearTimeout(c.timer);
    clearTimeout(c.killTimer);
    c.signal?.removeEventListener('abort', c.onAbort);
    return c;
  }

  function close() {
    if (worker.closed) return;
    worker.closed = true;
    clearTimeout(idleTimer);
    if (claudeWorkers.get(room) === worker) claudeWorkers.delete(room);
    if (current) {
      const c = finishCurrent();
      c.reject(c.cancelled ? cancelledError() : new Error((stderr.trim() || 'No final response - check CLI login').slice(-1100)));
    }
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
  }

  function progress(c, activity) {
    if (!c.onProgress) return;
    if (!worker.streamPartial) {
      if (activity !== undefined) { try { c.onProgress({ activity }); } catch {} }
      return;
    }
    const partial = c.parts.filter(Boolean).join('\n\n');
    try { c.onProgress(activity === undefined ? { partial } : { partial, activity }); } catch {}
  }

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', s => { stderr = (stderr + s).slice(-3000); });
  child.stdin.on('error', () => {});
  child.once('error', err => { stderr = err.message || stderr; close(); });
  child.once('close', () => close());

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    if (buf.length > 8_000_000) { close(); return; }
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.session_id && !worker.session) worker.session = event.session_id;
      if (event.type === 'system' && event.subtype === 'init' && event.model) worker.resolvedModel = event.model;
      if (!current) continue;
      const c = current;
      if (event.type === 'system' && event.subtype === 'compact_boundary') {
        c.compactions += 1;
      } else if (event.type === 'stream_event') {
        const ev = event.event;
        if (ev?.type === 'message_start') {
          if (c.parts[c.parts.length - 1]) c.parts.push('');
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
          c.parts[c.parts.length - 1] += ev.delta.text;
          if (!c.writing) { c.writing = true; progress(c, '답변 작성 중'); }
          else progress(c);
        }
      } else if (event.type === 'assistant') {
        for (const block of event.message?.content || []) {
          if (block?.type === 'tool_use') {
            const input = block.input || {};
            const target = input.file_path || input.pattern || input.path || '';
            c.writing = false;
            progress(c, clip(block.name + (target ? ': ' + target : '')));
          }
        }
      } else if (event.type === 'result') {
        finishCurrent();
        if (event.session_id) worker.session = event.session_id;
        const resolvedModel = worker.resolvedModel || worker.model;
        const { route, usage } = normalizeClaudeUsage(event, resolvedModel);
        if (usage) usage.compactions = c.compactions || 0;
        try { c.onDispatchState?.('terminal', event.uuid || null); } catch {}

        // Support Claude --json-schema structured_output alongside standard string result (P2).
        const structured = (event.structured_output !== undefined && event.structured_output !== null)
          ? (typeof event.structured_output === 'string' ? event.structured_output : JSON.stringify(event.structured_output))
          : '';
        const textResult = typeof event.result === 'string' && event.result.trim() ? event.result : '';
        const finalAnswer = structured || textResult;

        if (c.cancelled) {
          const err = cancelledError();
          err.usage = usage; err.route = route;
          c.reject(err);
        } else if (event.is_error) {
          const err = new Error(String(event.result || structured || 'Claude Code error').slice(-1200));
          err.usage = usage; err.route = route;
          c.reject(err);
        } else if (!worker.session || !finalAnswer) {
          const err = new Error((stderr.trim() || String(event.result || '') || 'No final response - check CLI login').slice(-1100));
          err.usage = usage; err.route = route;
          c.reject(err);
        } else {
          c.resolve({
            session: worker.session,
            answer: finalAnswer,
            model: resolvedModel,
            effort: worker.effort,
            route,
            usage,
            compactions: c.compactions || 0
          });
        }
        scheduleIdle();
      }
    }
  });

  function send(prompt, { signal, onProgress, onDispatchState } = {}) {
    if (worker.closed) return Promise.reject(new Error('Claude worker closed'));
    if (worker.busy) return Promise.reject(new Error('이 대화에서 응답을 작성하고 있습니다.'));
    if (signal?.aborted) return Promise.reject(cancelledError());
    clearTimeout(idleTimer);
    worker.busy = true;
    try { onProgress?.({ activity: '모델 응답 대기 중' }); } catch {}
    return new Promise((resolve, reject) => {
      const c = { resolve, reject, parts: [''], onProgress, onDispatchState, signal, cancelled: false, compactions: 0 };
      c.timer = setTimeout(() => {
        if (current === c) {
          finishCurrent();
          reject(new Error('Claude Code 응답 시간이 초과되었습니다.'));
          close();
        }
      }, TURN_TIMEOUT);
      c.onAbort = () => {
        if (current !== c) return;
        c.cancelled = true;
        progress(c, '중지하는 중…');
        try {
          child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'interrupt-' + Date.now(), request: { subtype: 'interrupt' } }) + '\n');
        } catch {}
        c.killTimer = setTimeout(() => { if (current === c) close(); }, 8000);
      };
      signal?.addEventListener('abort', c.onAbort, { once: true });
      current = c;
      try {
        try { onDispatchState?.('dispatching', null); } catch {}
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
        try { onDispatchState?.('accepted', null); } catch {}
      } catch (err) {
        finishCurrent();
        close();
        reject(err);
      }
    });
  }

  return worker;
}

export async function runClaude(binaryPath, cwd, room, session, prompt, settings, opts = {}) {
  const startedAt = Date.now();
  const fresh = opts.fresh === true;
  if (fresh) session = undefined;
  const model = settings.model || '';
  const effort = settings.effort || '';
  const profile = opts.profile || 'light';
  const profileHash = opts.profileHash || '';
  const reviewFormat = opts.reviewFormat || 'default';
  const streamPartial = !!opts.streamPartial;
  const staleSession = !!opts.staleSession;

  let worker = claudeWorkers.get(room);
  const reusable = !fresh && !staleSession && worker && !worker.closed && !worker.busy
    && worker.cwd === cwd
    && worker.profile === profile
    && worker.profileHash === profileHash
    && worker.reviewFormat === reviewFormat
    && worker.streamPartial === streamPartial
    && worker.model === model
    && worker.effort === effort
    && (!session || worker.session === session);
  if (!reusable) {
    if (worker?.busy) throw new Error('이 대화에서 응답을 작성하고 있습니다.');
    if (worker) worker.close();
    worker = createClaudeWorker(binaryPath, cwd, room, session, { model, effort, profile, profileHash, reviewFormat, streamPartial });
    claudeWorkers.set(room, worker);
  } else {
    session ||= worker.session;
  }

  const annotate = result => {
    if (result?.usage) {
      Object.assign(result.usage, {
        compactions: result.compactions ?? result.usage.compactions ?? 0,
        thread_started: !session,
        profile,
        effort: result.effort || effort,
        duration_ms: Math.max(0, Date.now() - startedAt)
      });
    }
    return result;
  };
  try {
    return annotate(await worker.send(prompt, opts));
  } catch (err) {
    throw annotate(err);
  }
}

export function invalidateClaude(room) {
  const worker = claudeWorkers.get(room);
  if (worker && !worker.busy) worker.close();
}

export function shutdownWorkers() {
  if (codexServer) codexServer.close();
  for (const worker of [...claudeWorkers.values()]) worker.close();
  claudeWorkers.clear();
}

process.once('exit', shutdownWorkers);
