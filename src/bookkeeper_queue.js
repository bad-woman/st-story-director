import { detectEcosystem } from './ecosystem_bridge.js';
import { callStructuredSubagent, delay, describeRouteLabel } from './llm_client.js';
import {
    getContext,
    getDetoxSummary,
    getSettings,
    isEffectiveEnabled,
    recordBookkeeperTrace,
    saveChatStore,
    setDetoxSummary,
} from './state.js';
import { hashSanitizedProse, sanitizeProse, truncateText } from './tag_sanitizer.js';

const RATE_LIMIT_ERR_RE = /\b(?:429|503)\b|rate.?limit|quota|resource_exhausted/i;

const DETOX_BATCH_SCHEMA = {
    type: 'object',
    properties: {
        summaries: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    hash: { type: 'string', description: 'Exact hash ID of the floor from the input.' },
                    facts: {
                        type: 'string',
                        description:
                            'Dry, zero-metaphor factual event log (1-3 crisp sentences) preserving all proper nouns, names, places, and items verbatim.',
                    },
                },
                required: ['hash', 'facts'],
                additionalProperties: false,
            },
        },
    },
    required: ['summaries'],
    additionalProperties: false,
};

/** @type {Map<string, { hash: string, text: string, speaker: string, floorLabel: string }>} */
const _queue = new Map();
let _settleTimer = null;
let _activeController = null;
let _isDraining = false;
let _rateLimitBackoffStep = 0;
let _cancelGeneration = 0;

function _hasQvinkIgnoreFlag(item) {
    if (!item?.extra || typeof item.extra !== 'object') {
        return false;
    }
    const ignoreSym = getContext()?.symbols?.ignore;
    if (ignoreSym && item.extra[ignoreSym]) {
        return true;
    }
    const syms = Object.getOwnPropertySymbols(item.extra);
    for (const sym of syms) {
        if (String(sym.description || '').toLowerCase().includes('ignore') && item.extra[sym]) {
            return true;
        }
    }
    return false;
}

function _isDetoxEligibleFloor(item) {
    if (!item || typeof item !== 'object') {
        return false;
    }
    if (item.is_user || item.is_system) {
        return false;
    }
    if (item.extra?.file || (Array.isArray(item.extra?.media) && item.extra.media.length > 0)) {
        return false;
    }
    if (_hasQvinkIgnoreFlag(item)) {
        return false;
    }
    const clean = sanitizeProse(item.original_mes ?? item.mes ?? '');
    return clean.length > 0;
}

/**
 * Scans the active chat for uncached older AI floors eligible for factual summarization.
 * When `respectBatchStep` is true (automatic post-turn trigger), strictly aligns with
 * `boundaryCount = Math.floor(rawCutoff / batchStep) * batchStep` so short chats never
 * fire unnecessary background API calls before the replacement threshold is reached.
 * @param {boolean} [respectBatchStep=true]
 */
function _collectUncachedFromActiveChat(respectBatchStep = true) {
    const ctx = getContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) {
        return [];
    }
    const settings = getSettings();
    const eco = detectEcosystem();
    const effectiveKeepRecent = Math.max(
        Math.max(1, Number(settings.detoxKeepRecent) || 4),
        settings.protectWorldInfoDepth ? (eco.worldInfoDepth || 0) : 0,
    );

    const eligibleIndices = [];
    for (let i = 0; i < chat.length; i++) {
        if (_isDetoxEligibleFloor(chat[i])) {
            eligibleIndices.push(i);
        }
    }

    const rawCutoff = Math.max(0, eligibleIndices.length - effectiveKeepRecent);
    const batchStep = Math.max(1, Number(settings.detoxBatchStep) || 5);
    const cutoff = respectBatchStep
        ? Math.floor(rawCutoff / batchStep) * batchStep
        : rawCutoff;

    if (cutoff <= 0) {
        return [];
    }

    const items = [];
    for (let k = 0; k < cutoff; k++) {
        const idx = eligibleIndices[k];
        const msg = chat[idx];
        const clean = sanitizeProse(msg.original_mes ?? msg.mes ?? '');
        if (clean.length < 40) {
            continue;
        }
        const hash = hashSanitizedProse(clean);
        if (getDetoxSummary(hash)) {
            continue;
        }
        if (settings.reuseQvinkSummaries && msg.extra?.qvink_memory?.memory) {
            continue;
        }
        items.push({
            hash,
            text: clean,
            speaker: String(msg.name || 'Character'),
            floorLabel: `#${idx}`,
        });
    }
    return items;
}

/**
 * Enqueues uncached older AI floors for background factual summarization, deduped by hash.
 * @param {Array<{ hash: string, text: string, speaker?: string, floorLabel?: string }>} items
 * @returns {number}
 */
export function enqueueUncachedFloors(items) {
    if (!Array.isArray(items) || items.length === 0) {
        return 0;
    }
    let added = 0;
    for (const item of items) {
        if (!item || !item.hash || !item.text) {
            continue;
        }
        if (getDetoxSummary(item.hash) || _queue.has(item.hash)) {
            continue;
        }
        _queue.set(item.hash, {
            hash: String(item.hash),
            text: String(item.text),
            speaker: String(item.speaker || 'Character'),
            floorLabel: String(item.floorLabel || ''),
        });
        added++;
    }
    return added;
}

export function getQueueSize() {
    return _queue.size;
}

/**
 * Immediately cancels any pending settle timer and aborts an active background summarization call
 * so foreground Send/Swipe ALWAYS preempts background bookkeeping.
 * Clears queued items when clearQueue is true or reason === 'chat_changed'.
 * @param {string} [reason]
 * @param {boolean} [clearQueue]
 */
export function cancelBookkeeperRun(reason = 'preempted', clearQueue = false) {
    _cancelGeneration++;
    if (_settleTimer !== null) {
        clearTimeout(_settleTimer);
        _settleTimer = null;
    }
    const ctrl = _activeController;
    _activeController = null;
    if (ctrl && !ctrl.signal.aborted) {
        try {
            ctrl.abort(reason);
        } catch {
            // Ignore abort errors.
        }
    }
    if (clearQueue || reason === 'chat_changed') {
        _queue.clear();
    }
    _isDraining = false;
}

/**
 * Schedules a staggered post-turn background summary batch run, yielding 10s when
 * st-memory-enhancement step_by_step, qvink autoSummarize, or MVU is active (4s otherwise).
 * Strictly respects `detoxBatchStep` replacement boundary — never fires on short chats when `boundaryCount === 0`.
 * @param {string} [reason]
 * @returns {boolean}
 */
export function schedulePostTurnBookkeeping(reason = 'auto') {
    const settings = getSettings();
    if (!isEffectiveEnabled() || !settings.enableAsyncBookkeeper || !settings.enableContextDetox) {
        return false;
    }

    const eco = detectEcosystem();
    if (eco.amily2?.present && settings.autoYieldAmily2Detox) {
        return false;
    }

    if (_queue.size === 0) {
        enqueueUncachedFloors(_collectUncachedFromActiveChat(true));
    }
    if (_queue.size === 0) {
        return false;
    }

    if (_settleTimer !== null) {
        clearTimeout(_settleTimer);
        _settleTimer = null;
    }

    const baseSettleMs =
        eco.stMemoryEnhancement.stepByStep || eco.qvinkMemory.autoSummarize || eco.mvu.present
            ? 10000
            : 4000;
    const backoffExtraMs = _rateLimitBackoffStep > 0
        ? Math.min(60000, 8000 * Math.pow(2, _rateLimitBackoffStep - 1))
        : 0;
    const delayMs = baseSettleMs + backoffExtraMs;
    const triggerLabel = reason && reason !== 'post_turn' ? String(reason) : 'auto';

    _settleTimer = setTimeout(() => {
        _settleTimer = null;
        void drainBookkeeperQueue(undefined, triggerLabel);
    }, delayMs);

    return true;
}

function _buildDetoxMessages(batch) {
    const systemPrompt = [
        '你是客观冷静的档案书记员（仅提取事实，绝不续写剧情）。',
        '请将下方每条历史剧情压缩为 1-3 句极简、平实、无修辞的客观事件记录：',
        '1. 只保留具体发生的动作、明确说出的承诺/情报、位置变化、人物伤势/物品增减与因果结果；',
        '2. 略去抒情比喻、环境氛围渲染、心理散文和文学修辞；',
        '3. 【硬性保留】必须原字不改地保留全部专有名词（人名、地名、组织名、道具名、技能名、关键暗号），以便世界书关键词检索；',
        '4. 必须调用 submit_detox_batch 提交结果，每条记录的 hash 必须与输入完全一致。',
    ].join('\n');

    const payloadLines = batch.map((item) => {
        const body = truncateText(item.text, 1800);
        return `### hash=${item.hash} | floor=${item.floorLabel} | speaker=${item.speaker}\n${body}`;
    });

    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: payloadLines.join('\n\n---\n\n') },
    ];
}

/**
 * Drains one batch (3-5 items) strictly at concurrency=1 with chatId mismatch protection,
 * silent 429/503 exponential backoff, and persistent `last_bookkeeper_trace` recording.
 * @param {(info: { processed: number, remaining: number, status: string }) => void} [onProgress]
 * @param {string} [trigger='auto']
 * @returns {Promise<{ processed: number, remaining: number, aborted?: boolean, rateLimited?: boolean, error?: string | null }>}
 */
export async function drainBookkeeperQueue(onProgress, trigger = 'auto') {
    if (_isDraining) {
        return { processed: 0, remaining: _queue.size, error: null };
    }
    if (_queue.size === 0) {
        return { processed: 0, remaining: 0, error: null };
    }

    const ctx = getContext();
    if (!ctx) {
        return { processed: 0, remaining: _queue.size, error: '未检测到酒馆运行环境' };
    }

    const settings = getSettings();
    const capturedChatId = ctx.chatId ?? null;
    const batchSize = Math.min(6, Math.max(1, Math.floor(Number(settings.bookkeeperBatchSize) || 4)));

    const batch = [];
    for (const [hash, item] of _queue.entries()) {
        batch.push(item);
        _queue.delete(hash);
        if (batch.length >= batchSize) {
            break;
        }
    }

    if (batch.length === 0) {
        return { processed: 0, remaining: 0, error: null };
    }

    _isDraining = true;
    const controller = new AbortController();
    _activeController = controller;
    const startTime = Date.now();
    const fallbackModelLabel = describeRouteLabel(
        settings.bookkeeperProfile || 'inherit',
        settings.bookkeeperModel || '',
    );

    const persistTrace = async ({ processed, modelLabel, durationMs, error }) => {
        const liveChatId = getContext()?.chatId ?? null;
        if (liveChatId !== capturedChatId) {
            return;
        }
        recordBookkeeperTrace({
            ts: Date.now(),
            trigger,
            processed,
            remaining: _queue.size,
            modelLabel: modelLabel || fallbackModelLabel,
            durationMs,
            error: error || null,
        });
        await saveChatStore();
    };

    try {
        const res = await callStructuredSubagent({
            profileChoice: settings.bookkeeperProfile || 'inherit',
            modelOverride: settings.bookkeeperModel || '',
            messages: _buildDetoxMessages(batch),
            maxTokens: 2048,
            reasoningEffort: settings.bookkeeperThinkingEffort || '',
            timeoutMs: 40000,
            signal: controller.signal,
            toolName: 'submit_detox_batch',
            toolDescription: '提交每条旧楼层的简洁客观事件记录。',
            toolSchema: DETOX_BATCH_SCHEMA,
            fallbackJsonSchemaName: 'detox_batch',
        });

        const modelLabel = res.routeLabel || fallbackModelLabel;
        const durationMs = res.durationMs || (Date.now() - startTime);

        if (controller.signal.aborted || res.error === 'aborted') {
            // Re-queue so a later idle window can finish cleanly.
            for (const item of batch) {
                if (!getDetoxSummary(item.hash)) {
                    _queue.set(item.hash, item);
                }
            }
            await persistTrace({ processed: 0, modelLabel, durationMs, error: '已取消整理' });
            return { processed: 0, remaining: _queue.size, aborted: true, error: 'aborted' };
        }

        if (!res.ok) {
            const isRateLimit = RATE_LIMIT_ERR_RE.test(String(res.error || ''));
            if (isRateLimit) {
                _rateLimitBackoffStep = Math.min(4, _rateLimitBackoffStep + 1);
                for (const item of batch) {
                    if (!getDetoxSummary(item.hash)) {
                        _queue.set(item.hash, item);
                    }
                }
                const errMsg = res.error || '请求频率受限，已暂停整理';
                await persistTrace({ processed: 0, modelLabel, durationMs, error: errMsg });
                return {
                    processed: 0,
                    remaining: _queue.size,
                    rateLimited: true,
                    error: errMsg,
                };
            }
            const errMsg = res.error || '整理旧楼层失败';
            await persistTrace({ processed: 0, modelLabel, durationMs, error: errMsg });
            return { processed: 0, remaining: _queue.size, error: errMsg };
        }

        // Strict chatId verification before mutating chatMetadata!
        const liveChatId = getContext()?.chatId ?? null;
        if (liveChatId !== capturedChatId) {
            return { processed: 0, remaining: _queue.size, aborted: true, error: 'chat_changed' };
        }

        const expectedHashes = new Set(batch.map((b) => b.hash));
        const rows = Array.isArray(res.data?.summaries) ? res.data.summaries : [];
        let saved = 0;

        for (const row of rows) {
            const h = String(row?.hash || '').trim();
            const facts = String(row?.facts || '').trim();
            if (!h || !facts || !expectedHashes.has(h)) {
                continue;
            }
            setDetoxSummary(h, truncateText(facts, 480));
            saved++;
        }

        _rateLimitBackoffStep = 0;
        await persistTrace({ processed: saved, modelLabel, durationMs, error: null });

        onProgress?.({
            processed: saved,
            remaining: _queue.size,
            status: 'batch_done',
        });

        return { processed: saved, remaining: _queue.size, error: null };
    } finally {
        if (_activeController === controller) {
            _activeController = null;
        }
        _isDraining = false;
    }
}

/**
 * Manually scans the active chat for ALL uncached older AI floors (ignoring `detoxBatchStep` snapping)
 * and drains them sequentially at concurrency=1 with progress callbacks.
 * Stops on the first failed batch and surfaces `error` so the UI can show the exact reason.
 * @param {(progress: { done: number, total: number, remaining: number, status: string, message?: string, error?: string | null }) => void} [onProgress]
 * @returns {Promise<{ done: number, total: number, aborted: boolean, rateLimited: boolean, error: string | null }>}
 */
export async function runManualBackfill(onProgress) {
    cancelBookkeeperRun('manual_backfill_restart');
    const myGen = _cancelGeneration;
    _queue.clear();

    const candidates = _collectUncachedFromActiveChat(false);
    const total = enqueueUncachedFloors(candidates);
    if (total === 0) {
        onProgress?.({ done: 0, total: 0, remaining: 0, status: 'empty', message: '暂无需要整理的旧楼层' });
        return { done: 0, total: 0, aborted: false, rateLimited: false, error: null };
    }

    let done = 0;
    let lastError = null;
    onProgress?.({ done: 0, total, remaining: total, status: 'running', message: '正在整理旧楼层...' });

    while (_queue.size > 0) {
        if (_cancelGeneration !== myGen) {
            onProgress?.({ done, total, remaining: _queue.size, status: 'aborted', message: '已取消整理' });
            return { done, total, aborted: true, rateLimited: false, error: null };
        }
        const result = await drainBookkeeperQueue(undefined, 'manual');
        done += result.processed || 0;

        if (result.aborted || _cancelGeneration !== myGen) {
            onProgress?.({ done, total, remaining: _queue.size, status: 'aborted', message: '已取消整理' });
            return { done, total, aborted: true, rateLimited: false, error: null };
        }
        if (result.rateLimited) {
            lastError = result.error || '请求过于频繁，已暂停整理';
            onProgress?.({ done, total, remaining: _queue.size, status: 'rate_limited', message: lastError, error: lastError });
            return { done, total, aborted: false, rateLimited: true, error: lastError };
        }
        if (result.error) {
            lastError = String(result.error);
            onProgress?.({ done, total, remaining: _queue.size, status: 'error', message: lastError, error: lastError });
            return { done, total, aborted: false, rateLimited: false, error: lastError };
        }

        onProgress?.({ done, total, remaining: _queue.size, status: 'running', message: '正在整理旧楼层...' });

        if (_queue.size > 0) {
            const pauseCtrl = new AbortController();
            _activeController = pauseCtrl;
            try {
                await delay(600, pauseCtrl.signal);
            } catch {
                onProgress?.({ done, total, remaining: _queue.size, status: 'aborted', message: '已取消整理' });
                return { done, total, aborted: true, rateLimited: false, error: null };
            } finally {
                if (_activeController === pauseCtrl) {
                    _activeController = null;
                }
            }
        }
    }

    onProgress?.({ done, total, remaining: 0, status: 'done', message: '整理完成' });
    return { done, total, aborted: false, rateLimited: false, error: lastError };
}
