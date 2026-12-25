import { EXT_PROMPT_KEY } from './constants.js';
import { getContext, getSettings } from './state.js';
import { sanitizeProse, truncateText } from './tag_sanitizer.js';

const TABLE_EDIT_FOOTER_RE =
    /(?:^|\n)(?:<tableEdit\b[\s\S]*|<!--\s*tableEdit[\s\S]*|(?:【|\[)?(?:表格编辑规则|表格更新规则|editRules|Table Edit Rules)(?:】|\])?[\s\S]*|.*(?:insertRow|updateRow|deleteRow)\s*\([\s\S]*)/i;

const CJK_SEQ_RE = /[\u4e00-\u9fff]{2,}/g;
const LATIN_WORD_RE = /[a-z0-9_'-]{2,}/gi;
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
export function detectEcosystem() {
    const ctx = getContext();
    const extSettings = ctx?.extensionSettings || {};

    const dt = extSettings.muyoo_dataTable;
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

    const rawDepth =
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

function _tokenizeQuery(text) {
    const clean = String(text ?? '').toLowerCase();
    const tokens = new Set();

    const latinMatches = clean.match(LATIN_WORD_RE) || [];
    for (const w of latinMatches) {
        if (w.length >= 2 && !STOP_WORDS.has(w)) {
            tokens.add(w);
        }
    }

    const cjkSeqs = clean.match(CJK_SEQ_RE) || [];
    for (const seq of cjkSeqs) {
        if (seq.length <= 6 && !STOP_WORDS.has(seq)) {
            tokens.add(seq);
        }
        // Add 2-char and 3-char sliding n-grams for Chinese keyword recall.
        const maxLen = Math.min(seq.length, 24);
        for (let i = 0; i < maxLen - 1; i++) {
            const bi = seq.slice(i, i + 2);
            if (!STOP_WORDS.has(bi)) {
                tokens.add(bi);
            }
            if (i + 3 <= maxLen) {
                const tri = seq.slice(i, i + 3);
                if (!STOP_WORDS.has(tri)) {
                    tokens.add(tri);
                }
            }
        }
    }

    return Array.from(tokens).slice(0, 80);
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

/**
 * Scans all active Lorebooks (global, chat, character) including untriggered non-constant entries,
 * ranking relevance by CJK/Latin key & content overlap.
 * @param {string} queryText
 * @param {number} maxEntries
 * @returns {Promise<Array<{ book: string, comment: string, keys: string[], content: string }>>}
 */
export async function scanAllWorldInfo(queryText, maxEntries = 8) {
    const ctx = getContext();
    if (!ctx || typeof ctx.loadWorldInfo !== 'function') {
        return [];
    }
    const queryRaw = String(queryText ?? '').trim();
    if (!queryRaw) {
        return [];
    }

    const bookNames = _collectActiveLorebookNames(ctx);
    if (!bookNames.length) {
        return [];
    }

    const queryLower = queryRaw.toLowerCase();
    const tokens = _tokenizeQuery(queryRaw);
    const scored = [];

    for (const bookName of bookNames) {
        let bookData = null;
        try {
            bookData = await ctx.loadWorldInfo(bookName);
        } catch {
            continue;
        }
        const entriesObj = bookData?.entries;
        if (!entriesObj || typeof entriesObj !== 'object') {
            continue;
        }
        const entries = Array.isArray(entriesObj) ? entriesObj : Object.values(entriesObj);
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') {
                continue;
            }
            if (entry.disable === true || entry.enabled === false) {
                continue;
            }
            if (entry.constant === true) {
                continue;
            }
            const content = String(entry.content || '').trim();
            if (!content) {
                continue;
            }
            const primaryKeys = Array.isArray(entry.key)
                ? entry.key.map((k) => String(k || '').trim()).filter(Boolean)
                : [];
            const secondaryKeys = Array.isArray(entry.keysecondary)
                ? entry.keysecondary.map((k) => String(k || '').trim()).filter(Boolean)
                : [];
            const comment = String(entry.comment || entry.title || '').trim();

            const contentLower = content.toLowerCase();
            const commentLower = comment.toLowerCase();

            let score = 0;
            for (const key of primaryKeys) {
                const kl = key.toLowerCase();
                if (kl && queryLower.includes(kl)) {
                    score += 10;
                } else if (kl && tokens.some((t) => kl.includes(t) || t.includes(kl))) {
                    score += 4;
                }
            }
            for (const key of secondaryKeys) {
                const kl = key.toLowerCase();
                if (kl && queryLower.includes(kl)) {
                    score += 6;
                } else if (kl && tokens.some((t) => kl.includes(t))) {
                    score += 2;
                }
            }
            if (commentLower) {
                if (queryLower.includes(commentLower)) {
                    score += 6;
                } else {
                    for (const t of tokens) {
                        if (commentLower.includes(t)) {
                            score += 2;
                        }
                    }
                }
            }
            let contentHits = 0;
            for (const t of tokens) {
                if (contentLower.includes(t)) {
                    contentHits++;
                    if (contentHits >= 6) {
                        break;
                    }
                }
            }
            score += contentHits;

            if (score >= 2) {
                scored.push({
                    score,
                    book: bookName,
                    comment,
                    keys: [...primaryKeys, ...secondaryKeys].slice(0, 8),
                    content: truncateText(content, 360),
                });
            }
        }
    }

    scored.sort((a, b) => b.score - a.score);
    const limit = Math.max(1, Math.floor(Number(maxEntries) || 8));
    return scored.slice(0, limit).map(({ book, comment, keys, content }) => ({
        book,
        comment,
        keys,
        content,
    }));
}

/**
 * Combines all read-only ecosystem probes into a single turn snapshot.
 * @param {Array<any>} coreChat
 * @param {string} latestUserText
 */
export async function harvestEcosystemSnapshot(coreChat, latestUserText) {
    const settings = getSettings();
    const eco = detectEcosystem();
    const dbTableText = readDatabaseTableText(eco);
    const mvuText = readMvuStatData();
    const guidedText = readGuidedInstructions();

    let worldInfoHits = [];
    if (settings.scanUntriggeredWorldInfo) {
        const recentParts = [String(latestUserText ?? '')];
        if (Array.isArray(coreChat) && coreChat.length > 0) {
            const tail = coreChat.slice(-3);
            for (const m of tail) {
                const text = sanitizeProse(m?.original_mes ?? m?.mes ?? '');
                if (text) {
                    recentParts.push(truncateText(text, 600));
                }
            }
        }
        worldInfoHits = await scanAllWorldInfo(recentParts.join('\n'), 8);
    }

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
