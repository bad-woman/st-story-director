import { EXT_PROMPT_KEY } from './constants.js';
import { getContext, getSettings } from './state.js';
import { sanitizeProse, truncateText } from './tag_sanitizer.js';

const TABLE_EDIT_FOOTER_RE =
    /(?:^|\n)(?:<tableEdit\b[\s\S]*|<!--\s*tableEdit[\s\S]*|(?:【|\[)?(?:表格编辑规则|表格更新规则|editRules|Table Edit Rules)(?:】|\])?[\s\S]*|.*(?:insertRow|updateRow|deleteRow)\s*\([\s\S]*)/i;

const QUERY_WORD_RE = /[\u4e00-\u9fff]{2,}|[a-z0-9_'-]{2,}/gi;
const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'been', 'were',
    'what', 'when', 'where', 'which', 'about', 'into', 'your', 'their', 'there',
    '什么', '怎么', '这个', '那个', '他们', '她们', '我们', '自己', '已经', '因为',
    '所以', '但是', '然后', '现在', '这里', '那里', '一下', '一个', '没有', '不是',
]);

function _isTruthyFlag(val) {
    if (typeof val === 'string') {
        const low = val.trim().toLowerCase();
        return Boolean(low && low !== 'false' && low !== 'none' && low !== 'off' && low !== '0');
    }
    return Boolean(val);
}

function _extractLatestMvuFloor(chat) {
    if (!Array.isArray(chat)) {
        return null;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || !msg.variables) {
            continue;
        }
        const swipeIdx = msg.swipe_id ?? 0;
        const slot = msg.variables?.[swipeIdx] ?? msg.variables?.[0];
        if (slot && typeof slot === 'object' && slot.stat_data && typeof slot.stat_data === 'object') {
            return slot.stat_data;
        }
    }
    return null;
}

function _countGuidedInjects(ctx) {
    let count = 0;
    const injects = ctx?.chatMetadata?.script_injects;
    if (injects && typeof injects === 'object') {
        const vals = Array.isArray(injects) ? injects : Object.values(injects);
        for (const item of vals) {
            const text = typeof item === 'string' ? item : item?.value;
            if (typeof text === 'string' && text.trim()) {
                count++;
            }
        }
    }
    const prompts = ctx?.extensionPrompts;
    if (prompts && typeof prompts === 'object') {
        for (const [k, v] of Object.entries(prompts)) {
            if (!k.startsWith('script_inject_') || k === EXT_PROMPT_KEY) {
                continue;
            }
            const text = typeof v === 'string' ? v : v?.value;
            if (typeof text === 'string' && text.trim()) {
                count++;
            }
        }
    }
    return count;
}

/**
 * Live read-only detection of coexisting SillyTavern plugins and settings.
 */
export function detectEcosystem(options = {}) {
    const ctx = getContext();
    const extSettings = ctx?.extensionSettings || {};

    const dt = options.skipDatabase ? null : extSettings.muyoo_dataTable;
    const dtPresent = Boolean(dt && typeof dt === 'object');
    const dtEnabled = Boolean(dtPresent && dt.isExtensionAble !== false);
    const dtStepByStep = Boolean(dtEnabled && dt.step_by_step);
    const dtInlineWrite = Boolean(dtEnabled && dt.isAiWriteTable !== false && !dt.step_by_step);
    const stMemoryEnhancement = {
        present: dtPresent,
        enabled: dtEnabled,
        stepByStep: dtStepByStep,
        inlineWrite: dtInlineWrite,
        aiReadTable: Boolean(dtEnabled && dt.isAiReadTable !== false),
    };

    const floorStat = _extractLatestMvuFloor(ctx?.chat);
    const metaStat = ctx?.chatMetadata?.variables?.stat_data;
    const hasStatData = Boolean(
        (floorStat && Object.keys(floorStat).length > 0) ||
        (metaStat && typeof metaStat === 'object' && Object.keys(metaStat).length > 0),
    );
    const hasMvuRuntime = Boolean(
        extSettings.mvu ||
        extSettings.tavern_helper ||
        extSettings.JS_Slash_Runner ||
        typeof globalThis.TavernHelper !== 'undefined',
    );
    const mvu = {
        present: Boolean(hasStatData || hasMvuRuntime),
        hasStatData,
    };

    const qv = extSettings.qvink_memory;
    const qvPresent = Boolean(qv && typeof qv === 'object');
    const qvEnabled = Boolean(qvPresent && qv.enabled !== false);
    const qvAutoSummarize = Boolean(
        qvEnabled &&
        (_isTruthyFlag(qv.auto_summarize) ||
            _isTruthyFlag(qv.autoSummarize) ||
            _isTruthyFlag(qv.auto_summarize_on_message) ||
            _isTruthyFlag(qv.summarize_automatically)),
    );
    const qvinkMemory = {
        present: qvPresent,
        enabled: qvEnabled,
        autoSummarize: qvAutoSummarize,
        excludeMessages: Boolean(
            qvEnabled &&
            (qv.exclude_messages_after_threshold ?? qv.exclude_messages ?? qv.excludeMessages ?? false),
        ),
    };

    const amily2 = {
        present: typeof globalThis.amily2_generateInterceptor === 'function',
    };

    const stThink = extSettings['st-stepped-thinking'] || extSettings.stepped_thinking;
    const stThinkPresent = Boolean(stThink && typeof stThink === 'object');
    const stThinkEnabled = Boolean(
        stThinkPresent && (stThink.is_enabled ?? stThink.enabled ?? true) !== false,
    );
    const steppedThinking = {
        present: stThinkPresent,
        enabled: stThinkEnabled,
    };

    const guideCount = _countGuidedInjects(ctx);
    const guidedGenerations = {
        present: Boolean(
            guideCount > 0 ||
            extSettings['GuidedGenerations-Extension'] ||
            extSettings.GuidedGenerations ||
            extSettings.guided_generations,
        ),
        guideCount,
    };

    const memoryBooks = {
        present: Boolean(extSettings.memoryBooks || extSettings.memory_books),
    };

    const rawDepth = options.skipWorldInfo ? 4 :
        ctx?.worldInfoSettings?.world_info_depth ??
        ctx?.chatCompletionSettings?.world_info_depth ??
        globalThis.world_info_depth ??
        4;
    const parsedDepth = Number(rawDepth);
    const worldInfoDepth = Number.isFinite(parsedDepth) && parsedDepth >= 0 ? Math.floor(parsedDepth) : 4;

    const isGroupChat = Boolean(ctx?.groupId);
    const activeSpeaker = String(ctx?.name2 || '').trim();

    return {
        stMemoryEnhancement,
        mvu,
        qvinkMemory,
        amily2,
        steppedThinking,
        guidedGenerations,
        memoryBooks,
        worldInfoDepth,
        activeSpeaker,
        isGroupChat,
    };
}

function _stripTableEditFooter(text) {
    const cleaned = String(text ?? '').replace(/\r\n?/g, '\n');
    return cleaned.replace(TABLE_EDIT_FOOTER_RE, '').trim();
}

function _resolveCellHistoryValue(cellMap, uid) {
    if (!uid) {
        return '';
    }
    const raw = cellMap.get(uid);
    if (raw === undefined || raw === null) {
        return '';
    }
    return String(raw).replace(/\s+/g, ' ').trim();
}

function _resolveSheetsFromMetadata(ctx) {
    const rawSheets = ctx?.chatMetadata?.sheets;
    if (!rawSheets || typeof rawSheets !== 'object') {
        return '';
    }
    const sheetList = Array.isArray(rawSheets) ? rawSheets : Object.values(rawSheets);
    if (!sheetList.length) {
        return '';
    }

    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const blocks = [];

    for (const sheet of sheetList) {
        if (!sheet || typeof sheet !== 'object' || sheet.enable === false) {
            continue;
        }
        const sheetUid = sheet.uid || sheet.id || '';
        const sheetName = String(sheet.name || sheet.title || sheetUid || 'Table').trim();

        const cellMap = new Map();
        const history = Array.isArray(sheet.cellHistory) ? sheet.cellHistory : [];
        for (const cell of history) {
            if (!cell || typeof cell !== 'object') {
                continue;
            }
            const cid = cell.uid || cell.id;
            if (!cid) {
                continue;
            }
            const val = cell.data?.value ?? cell.value ?? '';
            cellMap.set(cid, val);
        }

        // Prefer latest chat floor's hash_sheets snapshot for this sheet UID, falling back to sheet.hashSheet.
        let hashMatrix = null;
        if (sheetUid) {
            for (let i = chat.length - 1; i >= 0; i--) {
                const floorSheets = chat[i]?.hash_sheets;
                if (floorSheets && Array.isArray(floorSheets[sheetUid]) && floorSheets[sheetUid].length > 0) {
                    hashMatrix = floorSheets[sheetUid];
                    break;
                }
            }
        }
        if (!hashMatrix && Array.isArray(sheet.hashSheet) && sheet.hashSheet.length > 0) {
            hashMatrix = sheet.hashSheet;
        }

        const resolvedRows = [];
        if (Array.isArray(hashMatrix)) {
            for (const row of hashMatrix) {
                if (!Array.isArray(row)) {
                    continue;
                }
                const cells = row.map((uid) => _resolveCellHistoryValue(cellMap, uid));
                // st-memory-enhancement keeps column 0 as an internal row-header slot; drop if always empty.
                const trimmed = cells.length > 1 && !cells[0] ? cells.slice(1) : cells;
                if (trimmed.some(Boolean)) {
                    resolvedRows.push(`| ${trimmed.join(' | ')} |`);
                }
            }
        } else if (Array.isArray(sheet.content)) {
            for (const row of sheet.content) {
                if (!Array.isArray(row)) {
                    continue;
                }
                const cells = row.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim());
                if (cells.some(Boolean)) {
                    resolvedRows.push(`| ${cells.join(' | ')} |`);
                }
            }
        }

        if (resolvedRows.length > 0) {
            blocks.push(`[表·${sheetName}]\n${resolvedRows.join('\n')}`);
        }
    }

    return blocks.join('\n\n');
}

/**
 * Reads live st-memory-enhancement database tables via {{tableData}} macro,
 * stripping edit-rule footers, with pure-JS chatMetadata.sheets + cellHistory fallback.
 * @param {ReturnType<typeof detectEcosystem>} [eco]
 * @returns {string}
 */
export function readDatabaseTableText(eco) {
    const ctx = getContext();
    if (!ctx) {
        return '';
    }
    try {
        if (typeof ctx.substituteParams === 'function') {
            const substituted = ctx.substituteParams('{{tableData}}');
            // This macro is synchronous in ST. If a third-party wrapper returns
            // a promise, don't await it or leak its rejection; use local sheets.
            if (typeof substituted?.then === 'function') Promise.resolve(substituted).catch(() => {});
            if (
                typeof substituted === 'string' &&
                substituted.trim() &&
                substituted.trim() !== '{{tableData}}' &&
                !substituted.includes('{{tableData}}')
            ) {
                const cleaned = _stripTableEditFooter(substituted);
                if (cleaned) {
                    return truncateText(cleaned, 2400);
                }
            }
        }
    } catch {
        // Fall through to pure-JS cellHistory resolver.
    }

    if (eco?.stMemoryEnhancement?.present === false && !ctx.chatMetadata?.sheets) {
        return '';
    }

    const fallback = _resolveSheetsFromMetadata(ctx);
    return fallback ? truncateText(fallback, 2400) : '';
}

function _formatCompactStatData(obj, prefix = '', out = [], depth = 0) {
    if (obj === null || obj === undefined || depth > 4) {
        return out;
    }
    if (typeof obj !== 'object') {
        if (prefix) {
            out.push(`${prefix}: ${String(obj)}`);
        }
        return out;
    }
    if (Array.isArray(obj)) {
        const items = obj
            .filter((v) => v !== null && v !== undefined && v !== '')
            .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)));
        if (prefix && items.length) {
            out.push(`${prefix}: [${items.join(', ')}]`);
        }
        return out;
    }
    for (const [k, v] of Object.entries(obj)) {
        if (!k || k.startsWith('$') || k === 'display_data' || k === 'delta_data') {
            continue;
        }
        const path = prefix ? `${prefix}.${k}` : k;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            _formatCompactStatData(v, path, out, depth + 1);
        } else if (Array.isArray(v)) {
            // MVU often stores [value, description] tuples when $meta is present; flatten cleanly.
            if (v.length === 2 && typeof v[1] === 'string' && typeof v[0] !== 'object') {
                out.push(`${path}: ${String(v[0])}`);
            } else {
                _formatCompactStatData(v, path, out, depth + 1);
            }
        } else if (v !== undefined && v !== null && v !== '') {
            out.push(`${path}: ${String(v)}`);
        }
    }
    return out;
}

/**
 * Scans ctx.chat backwards for the latest floor with MVU stat_data (ignoring display_data),
 * falling back to chatMetadata.variables.stat_data, formatted compactly (<= 1200 chars).
 * @param {number} maxChars
 * @returns {string}
 */
export function readMvuStatData(maxChars = 1200) {
    const ctx = getContext();
    if (!ctx) {
        return '';
    }
    const statData = _extractLatestMvuFloor(ctx.chat) || ctx?.chatMetadata?.variables?.stat_data;
    if (!statData || typeof statData !== 'object') {
        return '';
    }
    const lines = _formatCompactStatData(statData);
    if (!lines.length) {
        return '';
    }
    return truncateText(lines.join('\n'), maxChars);
}

/**
 * Collects active GuidedGenerations / slash-inject instructions from
 * chatMetadata.script_injects and extensionPrompts['script_inject_*'].
 * @returns {string}
 */
export function readGuidedInstructions() {
    const ctx = getContext();
    if (!ctx) {
        return '';
    }
    const seen = new Set();
    const collected = [];

    const pushClean = (raw) => {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text || seen.has(text)) {
            return;
        }
        seen.add(text);
        collected.push(text);
    };

    const injects = ctx?.chatMetadata?.script_injects;
    if (injects && typeof injects === 'object') {
        const vals = Array.isArray(injects) ? injects : Object.values(injects);
        for (const item of vals) {
            pushClean(typeof item === 'string' ? item : item?.value);
        }
    }

    const prompts = ctx?.extensionPrompts;
    if (prompts && typeof prompts === 'object') {
        for (const [key, entry] of Object.entries(prompts)) {
            if (!key.startsWith('script_inject_') || key === EXT_PROMPT_KEY) {
                continue;
            }
            pushClean(typeof entry === 'string' ? entry : entry?.value);
        }
    }

    if (!collected.length) {
        return '';
    }
    return truncateText(collected.join('\n---\n'), 1200);
}

// Give every recent floor a share of the token budget. Work backwards even
// within an uninterrupted CJK run: its first 24 chars may be long out of date.
function _tokenizeQuery(parts) {
    const tokens = new Set();
    const add = (word) => {
        if (!STOP_WORDS.has(word)) tokens.add(word);
    };
    for (let i = 0; i < parts.length; i++) {
        const limit = tokens.size + Math.floor((80 - tokens.size) / (parts.length - i));
        const words = parts[i].toLowerCase().match(QUERY_WORD_RE) || [];
        for (let j = words.length - 1; j >= 0 && tokens.size < limit; j--) {
            const word = words[j];
            if (word.charCodeAt(0) < 128 || word.length <= 6) add(word);
            if (word.charCodeAt(0) < 128) continue;
            for (let k = word.length; k >= 2 && tokens.size < limit; k--) {
                add(word.slice(k - 2, k));
                if (k >= 3 && tokens.size < limit) add(word.slice(k - 3, k));
            }
        }
    }
    return Array.from(tokens);
}

function _recentQuery(coreChat, latestUserText, stopped) {
    const parts = new Set();
    const add = (raw) => {
        // Keep the synchronous sanitation pass bounded even for a novel-length
        // floor. Ignore any partial hidden block crossing the slice boundary.
        const text = String(raw ?? '').trimEnd();
        let tail = text.slice(-8192);
        if (tail.includes('<') || tail.includes('```')) {
            tail = sanitizeProse(tail);
            if (text.length > 8192) {
                tail = tail.replace(/^[\s\S]*<\/(?:tableEdit|tableThink|UpdateVariable|Analysis|status_current_variable|StatusPlaceHolderImpl|status|think|thinking|thought|style|details)>/i, '');
                if (tail.includes('```')) tail = tail.slice(tail.lastIndexOf('```') + 3);
            }
        }
        tail = tail.trim().slice(-600);
        if (tail) parts.add(tail);
    };
    add(latestUserText);
    if (Array.isArray(coreChat)) {
        for (const m of coreChat.slice(-3).reverse()) {
            if (stopped()) break;
            add(m?.original_mes ?? m?.mes ?? '');
        }
    }
    return [...parts];
}

function _collectActiveLorebookNames(ctx) {
    const names = new Set();
    const addName = (val) => {
        if (typeof val === 'string' && val.trim()) {
            names.add(val.trim());
        } else if (Array.isArray(val)) {
            for (const item of val) {
                if (typeof item === 'string' && item.trim()) {
                    names.add(item.trim());
                }
            }
        }
    };

    addName(ctx?.worldInfoSettings?.selected_world_info);
    addName(ctx?.chatCompletionSettings?.world_info);
    addName(globalThis.selected_world_info);
    addName(ctx?.chatMetadata?.world_info);

    const charObj = ctx?.characters?.[ctx?.characterId];
    addName(charObj?.data?.extensions?.world);
    addName(charObj?.data?.extensions?.extra_worlds);

    if (ctx?.groupId && Array.isArray(ctx?.groups) && Array.isArray(ctx?.characters)) {
        const group = ctx.groups.find((g) => g?.id === ctx.groupId);
        const members = Array.isArray(group?.members) ? group.members : [];
        for (const avatar of members) {
            const memberChar = ctx.characters.find((c) => c?.avatar === avatar || c?.name === avatar);
            addName(memberChar?.data?.extensions?.world);
        }
    }

    return Array.from(names);
}

// Session-local normalized indexes only; never hold the host's entry/chat objects.
const WORLD_TTL_MS = 30_000;
const worldIndexes = new Map();
const worldScans = new Set();

/** Invalidate completed books and wake pending reads on chat/book changes. */
export function clearWorldInfoCache() {
    worldIndexes.clear();
    for (const stop of worldScans) stop();
}

function _worldScope(ctx) {
    if (!ctx) return null;
    const id = ctx.chatId ?? ctx.getCurrentChatId?.();
    // Without a stable id, compare references for this scan only; don't cache.
    if (id == null || id === '') return ctx.chat ?? ctx;
    return JSON.stringify([ctx.groupId ?? null, ctx.characterId ?? null, id]);
}

function _cachedRows(key) {
    const hit = worldIndexes.get(key);
    if (!hit) return null;
    worldIndexes.delete(key);
    if (Date.now() >= hit.expires) return null;
    worldIndexes.set(key, hit); // LRU; hits don't extend the TTL.
    return hit.rows;
}

function* _worldEntries(entries) {
    if (Array.isArray(entries)) {
        yield* entries;
    } else {
        // Avoid eagerly materializing a second copy of all values/getters.
        for (const id in entries) {
            if (Object.prototype.hasOwnProperty.call(entries, id)) yield entries[id];
        }
    }
}

function _indexRow(entry) {
    if (!entry || entry.disable === true || entry.enabled === false || entry.constant === true) return null;
    const raw = String(entry.content || '');
    // Bound even one synchronous unit (pathological books can have huge fields).
    const text = (raw.length > 8192 ? raw.slice(0, 4096) + '\n' + raw.slice(-4096) : raw).trim();
    if (!text) return null;
    const keys = (list) => Array.isArray(list)
        ? list.slice(0, 32).map((k) => String(k || '').slice(0, 160).trim()).filter(Boolean) : [];
    const primary = keys(entry.key);
    const secondary = keys(entry.keysecondary);
    const comment = String(entry.comment || entry.title || '').slice(0, 256).trim();
    const lower = (k) => k.toLowerCase();
    return {
        primary: primary.map(lower), secondary: secondary.map(lower),
        keys: primary.concat(secondary).slice(0, 8), comment, commentLower: lower(comment),
        content: truncateText(text.slice(0, 724), 360), contentLower: lower(text),
    };
}

function _scoreRow(row, queryLower, tokens) {
    let score = 0;
    for (const k of row.primary) {
        if (queryLower.includes(k)) score += 10;
        else if (tokens.some((t) => k.includes(t) || t.includes(k))) score += 4;
    }
    for (const k of row.secondary) {
        if (queryLower.includes(k)) score += 6;
        else if (tokens.some((t) => k.includes(t))) score += 2;
    }
    if (row.commentLower) {
        if (queryLower.includes(row.commentLower)) score += 6;
        else for (const t of tokens) if (row.commentLower.includes(t)) score += 2;
    }
    let hits = 0;
    for (const t of tokens) {
        if (row.contentLower.includes(t) && ++hits >= 6) break;
    }
    return score + hits;
}

/**
 * Scans all active Lorebooks (global, chat, character) including untriggered non-constant entries,
 * ranking relevance by CJK/Latin key & content overlap.
 * @param {string} queryText
 * @param {number} maxEntries
 * @returns {Promise<Array<{ book: string, comment: string, keys: string[], content: string }>>}
 */
export async function scanAllWorldInfo(queryText, maxEntries = 8, options = {}) {
    return _scanWorld(() => [String(queryText ?? '').trim().slice(-2400)], maxEntries, options);
}

async function _scanWorld(makeParts, maxEntries, { signal, deadlineAt, skipWorldInfo }) {
    const start = Date.now();
    const remaining = Number.isFinite(deadlineAt) ? deadlineAt - start : Infinity;
    const end = start + Math.min(900, Math.floor(remaining / 4));
    if (skipWorldInfo || signal?.aborted || end <= start || typeof setTimeout !== 'function') return [];

    // Race individual host reads, not a detached scan. A late rejection is
    // observed by race; no continuation can advance the scan after stop().
    let cancelled = false;
    let stop;
    const interrupted = new Promise((resolve) => {
        stop = () => { cancelled = true; resolve(null); };
    });
    const stopped = () => cancelled || signal?.aborted || Date.now() >= end;
    const timer = setTimeout(stop, Math.max(0, end - Date.now()));
    worldScans.add(stop);
    try {
        signal?.addEventListener?.('abort', stop, { once: true });
        const ctx = getContext();
        if (!ctx || typeof ctx.loadWorldInfo !== 'function' || stopped()) return [];
        const scope = _worldScope(ctx);
        const stale = () => stopped() || _worldScope(getContext()) !== scope;
        const parts = makeParts(stopped);
        const queryLower = parts.join('\n').toLowerCase();
        if (!queryLower || stale()) return [];
        const tokens = _tokenizeQuery(parts);
        const scored = [];
        const limit = Math.min(64, Math.max(1, Math.floor(Number(maxEntries) || 8)));
        let sliceStart = start;
        for (const book of _collectActiveLorebookNames(ctx)) {
            if (stale()) return [];
            const key = typeof scope === 'string' && scope.length + book.length <= 1024
                ? JSON.stringify([scope, book]) : null;
            const cached = _cachedRows(key);
            let entries = cached;
            if (!cached) {
                try {
                    const data = await Promise.race([interrupted, ctx.loadWorldInfo(book)]);
                    if (stale()) return [];
                    if (!data?.entries || typeof data.entries !== 'object') continue;
                    entries = _worldEntries(data.entries);
                } catch {
                    continue;
                }
            }
            // Cache complete indexes only. Oversized books are still streamed
            // and scored within budget, without retaining a partial index.
            let rows = key && !cached ? [] : null;
            let chars = 0;
            for (const entry of entries) {
                if (stopped()) return [];
                if (Date.now() - sliceStart >= 6) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    if (stale()) return [];
                    sliceStart = Date.now();
                }
                const row = cached ? entry : _indexRow(entry);
                if (!row) continue;
                if (rows) {
                    chars += row.contentLower.length + row.comment.length
                        + row.primary.concat(row.secondary).reduce((n, k) => n + k.length, 0);
                    if (chars > 256_000 || rows.length >= 1024) rows = null;
                    else rows.push(row);
                }
                const score = _scoreRow(row, queryLower, tokens);
                if (score >= 2 && (scored.length < limit || score > scored[limit - 1].score)) {
                    scored.push({ score, book, comment: row.comment, keys: row.keys.slice(), content: row.content });
                    scored.sort((a, b) => b.score - a.score);
                    if (scored.length > limit) scored.pop();
                }
            }
            if (stale()) return [];
            if (rows) {
                worldIndexes.set(key, { rows, expires: Date.now() + WORLD_TTL_MS });
                if (worldIndexes.size > 12) worldIndexes.delete(worldIndexes.keys().next().value);
            }
        }
        return stale() ? [] : scored.map(({ score, ...hit }) => hit);
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
        worldScans.delete(stop);
        signal?.removeEventListener?.('abort', stop);
    }
}

/**
 * Combines all read-only ecosystem probes into a single turn snapshot.
 * @param {Array<any>} coreChat
 * @param {string} latestUserText
 * @param {{signal?: AbortSignal, deadlineAt?: number, skipWorldInfo?: boolean, skipDatabase?: boolean}} [options]
 */
export async function harvestEcosystemSnapshot(coreChat, latestUserText, options = {}) {
    const settings = getSettings();
    const eco = detectEcosystem(options);
    const dbTableText = options.skipDatabase ? '' : readDatabaseTableText(eco);
    const mvuText = readMvuStatData();
    const guidedText = readGuidedInstructions();
    const worldInfoHits = settings.scanUntriggeredWorldInfo && !options.skipWorldInfo
        ? await _scanWorld((stop) => _recentQuery(coreChat, latestUserText, stop), 8, options)
        : [];

    const inlineFormatRequired = Boolean(eco.stMemoryEnhancement.inlineWrite || eco.mvu.hasStatData);
    const shouldYieldDirector = Boolean(eco.steppedThinking.enabled && settings.autoYieldSteppedThinking);
    const shouldYieldDetox = Boolean(eco.amily2.present && settings.autoYieldAmily2Detox);
    const recommendedSettleMs =
        eco.stMemoryEnhancement.stepByStep || eco.qvinkMemory.autoSummarize || eco.mvu.present
            ? 10000
            : 4000;

    return {
        ...eco,
        dbTableText,
        mvuText,
        guidedText,
        worldInfoHits,
        inlineFormatRequired,
        shouldYieldDirector,
        shouldYieldDetox,
        recommendedSettleMs,
    };
}
