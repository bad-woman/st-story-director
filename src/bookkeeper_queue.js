import { detectEcosystem } from './ecosystem_bridge.js';
import { callStructuredSubagent, delay } from './llm_client.js';
import { routeWarning } from './prewrite.js';
import {
    getChatStore, getContext, getDetoxSummary, getSettings, isEffectiveEnabled,
    recordBookkeeperTrace, saveChatStore, setDetoxSummary,
} from './state.js';
import { estimateTokens, fnv1a64, sanitizeProse } from './tag_sanitizer.js';
import {
    ledgerMessages, ledgerSchema, parseLedgerRows, publicFacts, selectFacts, splitLedgerText,
} from './ledger.js';

const queue = new Map(); // Floor references only; never reuse a text snapshot after an await.
const digests = new WeakMap();
let owner, active, timer, lastTail, manual;
let backoff = 0;

function legacy(s) {
    return ['fast_signal', '', 'legacy'].includes(s.fastSignalMode) && isEffectiveEnabled();
}
function route(s) {
    const profileChoice = String(s.bookkeeperProfile || '').trim() || 'inherit';
    const modelOverride = String(s.bookkeeperModel || '').trim();
    if (routeWarning(profileChoice, modelOverride)) return null;
    return { profileChoice, modelOverride };
}
function busy(ctx) {
    const streaming = ctx?.streamingProcessor;
    return Boolean(streaming && !streaming.isFinished && !streaming.isStopped)
        || ctx?.isGenerating === true || (typeof ctx?.isGenerating === 'function' && ctx.isGenerating());
}
function chatId(ctx) {
    return JSON.stringify([ctx.groupId, ctx.groupId == null ? ctx.characterId : null, ctx.getCurrentChatId?.() ?? ctx.chatId]);
}
function belongs(scope) {
    const ctx = getContext();
    // A changed map also means /sd clear or the UI clear button. Avoid even
    // initializing metadata in a different chat on a stale callback.
    return Boolean(scope && scope === owner && ctx && ctx.chat === scope.chat
        && chatId(ctx) === scope.id && getChatStore().detox_by_hash === scope.cache);
}
function bind() {
    if (belongs(owner)) return owner;
    cancelBookkeeperRun('chat_changed', true);
    const ctx = getContext();
    if (!Array.isArray(ctx?.chat)) return null;
    owner = { chat: ctx.chat, id: chatId(ctx), cache: getChatStore().detox_by_hash };
    return owner;
}
function eligible(m) {
    if (!m || m.is_user || m.is_system || m.extra?.file || m.extra?.media?.length
        || m.is_streaming || m.extra?.is_streaming || (m.gen_started && !m.gen_finished)) return false;
    const ignore = getContext()?.symbols?.ignore;
    return !(ignore && m.extra?.[ignore]) && !Object.getOwnPropertySymbols(m.extra || {})
        .some(k => m.extra[k] && /ignore/i.test(k.description || ''));
}
function source(m) {
    return typeof m.original_mes === 'string' ? m.original_mes : m.mes;
}
function digest(m) {
    const raw = source(m);
    if (typeof raw !== 'string' || !raw || raw.startsWith('[前情事实记录]')) return '';
    const prior = digests.get(m);
    if (prior?.raw === raw) return prior.hash;
    const text = sanitizeProse(raw);
    const hash = text ? fnv1a64(text) : '';
    digests.set(m, { raw, hash });
    return hash;
}
function reusable(m, s) {
    return s.reuseQvinkSummaries && Boolean(m.extra?.qvink_memory?.memory?.trim?.());
}
function candidate(i, old, expected) {
    const m = owner.chat[i];
    if (!eligible(m) || reusable(m, getSettings())) return null;
    // Detox already paid the hash cost on the outbound copy. Revalidate in
    // the idle worker, not in the foreground interceptor.
    const hash = expected || digest(m);
    if (!hash || getDetoxSummary(hash)) return null;
    return { i, hash, old, swipe: m.swipe_id, mes: m.mes };
}
function valid(item, s) {
    const m = owner.chat[item.i];
    return eligible(m) && !reusable(m, s) && m.swipe_id === item.swipe
        && item.mes === m.mes && digest(m) === item.hash && !getDetoxSummary(item.hash);
}

export function getQueueSize() {
    return belongs(owner) ? queue.size : 0;
}

// context_detox already collected the snapped older misses. Do not rescan
// history on each render. Validate its outbound-copy hashes against live ST.
export function enqueueUncachedFloors(items) {
    const s = getSettings();
    if (!Array.isArray(items) || !legacy(s) || !s.enableAsyncBookkeeper
        || !s.enableContextDetox || !route(s) || !bind() || manual) return 0;
    const before = queue.size;
    for (const item of items) {
        if (!item?.hash || queue.has(item.hash) || !/^#\d+$/.test(item.floorLabel)) continue;
        const ref = candidate(Number(item.floorLabel.slice(1)), true, item.hash);
        if (ref) queue.set(ref.hash, ref);
    }
    return queue.size - before;
}

// Each actor owns its own cancellation token (including manual pauses). Late
// promises must never requeue work, clear a newer controller, or save traces.
export function cancelBookkeeperRun(reason = 'preempted', clearQueue = false) {
    const prev = active;
    if (timer) clearTimeout(timer.id);
    if (timer || prev || queue.size) lastTail = null;
    active = timer = manual = null;
    queue.clear();
    if (clearQueue || reason === 'chat_changed') {
        owner = lastTail = null;
        backoff = 0;
    }
    prev?.controller.abort(reason);
}

export function schedulePostTurnBookkeeping(reason = 'auto', mesId) {
    const s = getSettings();
    if (!legacy(s) || !s.enableAsyncBookkeeper || !route(s)) {
        if (!manual && (active || timer || queue.size)) cancelBookkeeperRun('disabled');
        return false;
    }
    const scope = bind();
    if (!scope || manual) return false;
    let i = scope.chat.length - 1;
    while (i >= 0 && scope.chat[i]?.is_system) i--;
    if (mesId != null && Number(mesId) !== i) return false;
    const m = scope.chat[i];
    if (!eligible(m) || !source(m) || source(m) === '...') return false;
    if (lastTail?.i === i && lastTail.raw === source(m) && lastTail.mes === m.mes
        && lastTail.swipe === m.swipe_id) return false;
    if (active || timer) cancelBookkeeperRun('new_tail');
    lastTail = { i, raw: source(m), mes: m.mes, swipe: m.swipe_id };
    // Only inspect runtime presence here: detectEcosystem scans old MVU
    // floors. Do not read database contents or search chat on a render event.
    if (s.autoYieldAmily2Detox && typeof globalThis.amily2_generateInterceptor === 'function') return false;
    const ext = getContext().extensionSettings;
    const settle = 'muyoo_dataTable' in ext || ext.qvink_memory || ext.mvu || ext.tavern_helper
        || ext.JS_Slash_Runner || globalThis.TavernHelper || m.variables ? 10000 : 4000;
    const task = { scope, tail: lastTail, mode: s.fastSignalMode, route: route(s), length: scope.chat.length };
    timer = task;
    task.id = setTimeout(() => {
        if (timer !== task) return;
        timer = null;
        if (!belongs(scope)) return;
        const live = getSettings();
        const msg = scope.chat[i];
        const liveRoute = route(live);
        if (!legacy(live) || !live.enableAsyncBookkeeper || busy(getContext()) || task.mode !== live.fastSignalMode
            || scope.chat.length !== task.length
            || liveRoute?.profileChoice !== task.route.profileChoice || liveRoute.modelOverride !== task.route.modelOverride
            || (live.autoYieldAmily2Detox && typeof globalThis.amily2_generateInterceptor === 'function')
            || !eligible(msg) || task.tail.raw !== source(msg) || task.tail.mes !== msg.mes
            || msg.swipe_id !== task.tail.swipe) {
            lastTail = null;
            return;
        }
        // Always allow the latest completed AI floor, even on short chats and
        // with prompt replacement off. No full-chat collection in this path.
        const latest = candidate(i, false);
        if (latest) queue.set(latest.hash, latest);
        void drainBookkeeperQueue(undefined, reason);
    }, settle + (backoff ? Math.min(60000, 8000 * 2 ** (backoff - 1)) : 0));
    return true;
}

// Batch short floors, but never concatenate several long chunks into a giant
// request. Commit exactly once per floor after ALL parts validated in order.
function nextRequest(batch) {
    const parts = [];
    let tokens = 0;
    for (const item of batch) {
        const index = item.rows.length;
        const text = item.chunks[index];
        if (!text) continue;
        const size = estimateTokens(text);
        if (parts.length && tokens + size > 4900) break;
        tokens += size;
        parts.push({ id: `${item.hash}:${index + 1}/${item.chunks.length}`, text });
    }
    return parts;
}
function commit(item) {
    const summary = [...new Set(item.rows.flatMap(publicFacts))].join('；');
    // A bloated or partly sanitized record must never replace the entire floor.
    if (!summary || summary.length >= item.length) return false;
    setDetoxSummary(item.hash, summary);
    const entry = owner.cache[item.hash];
    if (entry) entry.ledger = {
        complete: true, parts: item.rows, count: item.chunks.length,
        floor: item.i, chat: fnv1a64(owner.id),
    };
    return Boolean(entry);
}

export async function drainBookkeeperQueue(onProgress, trigger = 'auto') {
    const scope = owner;
    const isManual = Boolean(manual);
    let processed = 0;
    const result = (extra = {}) => ({ processed, remaining: getQueueSize(), error: null, ...extra });
    if (!belongs(scope) || active || !queue.size) return result();
    const s = getSettings();
    const connection = route(s);
    const mode = s.fastSignalMode;
    const run = { controller: new AbortController() };
    const { signal } = run.controller;
    const started = Date.now();
    active = run;
    function current() {
        if (active !== run || signal.aborted || !belongs(scope) || busy(getContext())) return false;
        const live = getSettings();
        const endpoint = route(live);
        return connection && endpoint?.profileChoice === connection.profileChoice
            && endpoint.modelOverride === connection.modelOverride && live.fastSignalMode === mode
            && legacy(live) && (isManual || live.enableAsyncBookkeeper);
    }
    const aborted = () => result({ aborted: true, error: 'aborted' });
    const batch = [];
    const size = Math.min(6, Math.max(1, Number(s.bookkeeperBatchSize) || 4));
    let error = null, rateLimited = false, modelLabel = '';
    try {
        if (!current()) return aborted();
        const refs = [...queue.values()].sort((a, b) => Number(a.old) - Number(b.old));
        for (const ref of refs) {
            queue.delete(ref.hash);
            if ((!isManual && ref.old && !s.enableContextDetox) || !valid(ref, s)) continue;
            const text = sanitizeProse(source(scope.chat[ref.i]));
            batch.push({ ...ref, chunks: splitLedgerText(text), length: text.length, rows: [] });
            if (batch.length >= size) break;
        }
        if (!batch.length) return result();
        const safe = () => current() && batch.every(item => valid(item, getSettings())
            && (!item.old || isManual || getSettings().enableContextDetox));
        while (batch.length) {
            if (!safe()) return aborted();
            const parts = nextRequest(batch);
            const res = await callStructuredSubagent({
                ...connection, messages: ledgerMessages(parts), maxTokens: Math.min(4096, 900 * parts.length),
                reasoningEffort: s.bookkeeperThinkingEffort || '', timeoutMs: 40000,
                signal, singleAttempt: true, toolName: 'submit_detox_batch', toolSchema: ledgerSchema,
                toolDescription: '按 ID 提交每段历史的结构化客观记录。',
            });
            if (!safe() || res.error === 'aborted') return aborted();
            modelLabel = res.routeLabel;
            const rows = res.ok && parseLedgerRows(res.data, parts);
            if (!rows) {
                rateLimited = /\b(?:429|503)\b|rate.?limit|quota|resource_exhausted/i.test(String(res.error));
                // Never persist provider errors: these can echo the entire prompt.
                error = rateLimited ? '请求频率受限，已暂停整理' : '未取得完整事实记录，已保留原文';
                break;
            }
            for (let i = rows.length - 1; i >= 0; i--) {
                const item = batch[i];
                item.rows.push(rows[i]);
                if (item.rows.length === item.chunks.length) {
                    if (commit(item)) processed++;
                    batch.splice(i, 1);
                }
            }
        }
        if (!current()) return aborted();
        backoff = rateLimited ? Math.min(4, backoff + 1) : 0;
        recordBookkeeperTrace({ trigger, processed, remaining: queue.size, error, modelLabel, durationMs: Date.now() - started });
        await saveChatStore();
        if (!current()) return aborted();
        onProgress?.({ processed, remaining: queue.size, status: 'batch_done' });
        return result({ rateLimited, error });
    } catch {
        return current() ? result({ error: '整理失败，已保留原文' }) : aborted();
    } finally {
        if (active === run) active = null;
    }
}

export async function runManualBackfill(onProgress) {
    const s = getSettings();
    let done = 0, total = 0;
    const finish = (extra = {}) => ({ done, total, aborted: false, rateLimited: false, error: null, ...extra });
    if (!legacy(s) || !route(s) || busy(getContext()) || !bind()) return finish({ error: '请在旧模式空闲时配置独立整理路由或模型' });
    cancelBookkeeperRun('manual_backfill_restart');
    const scope = owner;
    const token = {};
    manual = token;
    try {
        const keep = Math.max(Number(s.detoxKeepRecent) || 4, s.protectWorldInfoDepth ? detectEcosystem({ skipDatabase: true }).worldInfoDepth || 0 : 0);
        let count = 0;
        for (let i = scope.chat.length - 1; i >= 0; i--) {
            if (!eligible(scope.chat[i]) || ++count <= keep) continue;
            const ref = candidate(i, true);
            if (ref) queue.set(ref.hash, ref);
        }
        total = queue.size;
        while (queue.size && manual === token && belongs(scope)) {
            onProgress?.({ done, total, remaining: queue.size, status: 'running' });
            const r = await drainBookkeeperQueue(undefined, 'manual');
            done += r.processed;
            if (r.aborted || manual !== token || !belongs(scope)) return finish({ aborted: true });
            if (r.error) return finish({ error: r.error, rateLimited: !!r.rateLimited });
            if (queue.size) {
                active = { controller: new AbortController() };
                try { await delay(600, active.controller.signal); } catch { return finish({ aborted: true }); }
                if (manual === token) active = null;
            }
        }
        if (manual !== token || !belongs(scope)) return finish({ aborted: true });
        onProgress?.({ done, total, remaining: 0, status: total ? 'done' : 'empty' });
        return finish();
    } finally {
        if (manual === token) { manual = null; queue.clear(); }
    }
}

export function retrieveLedgerFacts(coreChat, latestUserText, limit = 4) {
    const s = getSettings();
    const live = getContext()?.chat;
    if (s.fastSignalMode !== 'fast_signal' || !s.enableAsyncBookkeeper || !legacy(s)
        || !Array.isArray(live) || !Array.isArray(coreChat) || !latestUserText) return [];
    const map = getChatStore().detox_by_hash;
    const keys = Object.keys(map);
    if (!keys.length) return [];
    const scope = fnv1a64(chatId(getContext()));
    const indexed = new Set();
    let unindexed = false;
    for (const key of keys) {
        const meta = map[key]?.ledger;
        if (!meta?.chat) unindexed = true;
        else if (meta.chat === scope) indexed.add(meta.floor);
    }
    // Avoid a foreground full-history rehash. Index positions are hints only:
    // verify the current hash even on a hit and memoize immutable source strings.
    const facts = [];
    const until = Date.now() + 18;
    for (let i = Math.min(coreChat.length, live.length) - 1, checked = 0; i >= 0 && checked < 24; i--) {
        if (!unindexed && !indexed.has(i)) continue;
        const m = coreChat[i];
        const current = live[i];
        if (!eligible(m) || !eligible(current) || reusable(current, s)) continue;
        if (source(m) !== source(current) || m.swipe_id !== current.swipe_id) continue;
        if (Date.now() > until && digests.get(current)?.raw !== source(current)) continue;
        checked++;
        const hash = digest(current);
        const entry = map[hash];
        if (!entry || !getDetoxSummary(hash)) continue;
        const l = entry.ledger;
        if (l?.chat && l.chat !== scope) continue;
        if (!l) facts.push(...getDetoxSummary(hash).split(/[；。\n]/));
        else if (l.complete && Array.isArray(l.parts) && l.count === l.parts.length) {
            for (let j = l.parts.length - 1; j >= 0; j--) facts.push(...publicFacts(l.parts[j]));
        }
    }
    return selectFacts(facts, latestUserText, Math.min(6, Math.max(0, Math.floor(Number(limit) || 0))));
}
