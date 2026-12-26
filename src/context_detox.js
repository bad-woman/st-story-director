import { getContext, getSettings, getDetoxSummary } from './state.js';
import { sanitizeProse, hashSanitizedProse } from './tag_sanitizer.js';
import { enqueueUncachedFloors } from './bookkeeper_queue.js';

/**
 * Non-destructive in-flight older floor compaction.
 * Replaces older eligible AI floors inside `coreChat` (the outbound prompt copy)
 * with neutral, style-free factual event summaries.
 *
 * Safety invariants:
 * - Never touches global `chat[]` or mutates `item.extra` in place.
 * - Respects `qvink_memory`'s `IGNORE_SYMBOL`.
 * - Protects `is_user`, `is_system`, file/media attachment floors, active WI scan depth,
 *   and `keepRecent + 1` on `continue`.
 * - Snaps cutoff boundary to multiples of `detoxBatchStep` to preserve prefix cache stability.
 *
 * @param {Array<object>} coreChat
 * @param {object} ecosystem
 * @param {boolean} [isContinue=false]
 */
export function applyContextDetox(coreChat, ecosystem, isContinue = false) {
    const settings = getSettings();
    const ctx = getContext();

    if (!Array.isArray(coreChat) || coreChat === ctx?.chat || !settings.enableContextDetox || ecosystem?.shouldYieldDetox) {
        return {
            active: false,
            swappedCount: 0,
            reusedQvinkCount: 0,
            missCount: 0,
            effectiveKeepRecent: Math.max(1, Number(settings.detoxKeepRecent) || 4),
            boundaryCount: 0,
        };
    }

    const ignoreSymbol = ctx?.symbols?.ignore;
    const baseKeepRecent = Math.max(1, Number(settings.detoxKeepRecent) || 4);
    const wiDepth = settings.protectWorldInfoDepth
        ? Math.max(0, Number(ecosystem?.worldInfoDepth) || 0)
        : 0;
    const effectiveKeepRecent = Math.max(baseKeepRecent, wiDepth) + (isContinue ? 1 : 0);

    const aiIndices = [];
    for (let i = 0; i < coreChat.length; i++) {
        const item = coreChat[i];
        if (!item) continue;
        if (item.is_user || item.is_system) continue;
        if (ignoreSymbol && item.extra && item.extra[ignoreSymbol]) continue;
        if (item.extra?.file) continue;
        if (Array.isArray(item.extra?.media) && item.extra.media.length > 0) continue;

        const rawText = typeof item.original_mes === 'string' ? item.original_mes : (item.mes ?? '');
        if (!sanitizeProse(rawText)) continue;

        aiIndices.push(i);
    }

    const rawCutoff = Math.max(0, aiIndices.length - effectiveKeepRecent);
    const batchStep = Math.max(1, Number(settings.detoxBatchStep) || 5);
    const boundaryCount = Math.floor(rawCutoff / batchStep) * batchStep;

    let swappedCount = 0;
    let reusedQvinkCount = 0;
    const misses = [];

    for (let k = 0; k < boundaryCount; k++) {
        const idx = aiIndices[k];
        const item = coreChat[idx];
        const rawSource = typeof item.original_mes === 'string' ? item.original_mes : (item.mes ?? '');
        const cleanProse = sanitizeProse(rawSource);
        const hash = hashSanitizedProse(rawSource);

        const cachedSummary = getDetoxSummary(hash);
        if (cachedSummary) {
            coreChat[idx] = {
                ...item,
                mes: `[前情事实记录] ${cachedSummary}`,
            };
            swappedCount++;
            continue;
        }

        const qvinkMem = settings.reuseQvinkSummaries
            ? item.extra?.qvink_memory?.memory
            : null;
        if (typeof qvinkMem === 'string' && qvinkMem.trim().length > 0) {
            coreChat[idx] = {
                ...item,
                mes: `[前情事实记录] ${qvinkMem.trim()}`,
            };
            reusedQvinkCount++;
            continue;
        }

        misses.push({
            hash,
            text: cleanProse,
            speaker: item.name || 'Character',
            floorLabel: `#${idx}`,
        });
    }

    if (misses.length > 0 && settings.enableAsyncBookkeeper) {
        enqueueUncachedFloors(misses);
    }

    return {
        active: true,
        swappedCount,
        reusedQvinkCount,
        missCount: misses.length,
        effectiveKeepRecent,
        boundaryCount,
    };
}
