import { DEFAULT_SETTINGS, EXT_KEY } from './constants.js';

const MAIN_OVERRIDE_TTL_MS = 5 * 60 * 1000;

let _fallbackSettings = { ...DEFAULT_SETTINGS };
let _fallbackChatStore = _createEmptyChatStore();
let _armedMainOverride = null;
let _pendingTrace = null;
let _activeAbortController = null;

function _createEmptyChatStore() {
    return {
        detox_by_hash: {},
        cadence_history: [],
        turn_counter: 0,
        chat_enabled: null,
        last_trace: null,
    };
}

/**
 * Safely returns SillyTavern's global context regardless of install path depth.
 * @returns {any | null}
 */
export function getContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

/**
 * Initializes/merges DEFAULT_SETTINGS onto ctx.extensionSettings[EXT_KEY] and returns it.
 * @returns {Record<string, any>}
 */
export function getSettings() {
    const ctx = getContext();
    if (!ctx) {
        return _fallbackSettings;
    }
    if (!ctx.extensionSettings || typeof ctx.extensionSettings !== 'object') {
        ctx.extensionSettings = {};
    }
    if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
        ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
    } else {
        const target = ctx.extensionSettings[EXT_KEY];
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
            if (target[k] === undefined) {
                target[k] = v;
            }
        }
    }
    return ctx.extensionSettings[EXT_KEY];
}

/**
 * Persists global extension settings via SillyTavern's debounced saver.
 */
export function saveSettings() {
    try {
        getContext()?.saveSettingsDebounced?.();
    } catch {
        // Ignore save errors in non-ST mock environments.
    }
}

/**
 * Initializes/returns ctx.chatMetadata[EXT_KEY].
 * @returns {{
 *   detox_by_hash: Record<string, { summary: string, ts: number }>,
 *   cadence_history: Array<any>,
 *   turn_counter: number,
 *   chat_enabled: boolean | null,
 *   last_trace: any
 * }}
 */
export function getChatStore() {
    const ctx = getContext();
    if (!ctx) {
        return _fallbackChatStore;
    }
    if (!ctx.chatMetadata || typeof ctx.chatMetadata !== 'object') {
        ctx.chatMetadata = {};
    }
    if (!ctx.chatMetadata[EXT_KEY] || typeof ctx.chatMetadata[EXT_KEY] !== 'object') {
        ctx.chatMetadata[EXT_KEY] = _createEmptyChatStore();
    }
    const store = ctx.chatMetadata[EXT_KEY];
    if (!store.detox_by_hash || typeof store.detox_by_hash !== 'object') {
        store.detox_by_hash = {};
    }
    if (!Array.isArray(store.cadence_history)) {
        store.cadence_history = [];
    }
    if (typeof store.turn_counter !== 'number' || Number.isNaN(store.turn_counter)) {
        store.turn_counter = 0;
    }
    if (store.chat_enabled !== true && store.chat_enabled !== false) {
        store.chat_enabled = null;
    }
    if (store.last_trace === undefined) {
        store.last_trace = null;
    }
    return store;
}

/**
 * Persists per-chat metadata safely.
 * @returns {Promise<void>}
 */
export async function saveChatStore() {
    try {
        const saver = getContext()?.saveMetadata;
        if (typeof saver === 'function') {
            await saver();
        }
    } catch {
        // Ignore metadata persistence failures when no chat is open.
    }
}

/**
 * Respects per-chat chat_enabled override (true/false), falling back to global settings.enabled.
 * @returns {boolean}
 */
export function isEffectiveEnabled() {
    const store = getChatStore();
    if (store.chat_enabled === true) {
        return true;
    }
    if (store.chat_enabled === false) {
        return false;
    }
    return Boolean(getSettings().enabled);
}

/**
 * Reads a cached detox factual summary by sanitized prose hash.
 * @param {string} hash
 * @returns {string | null}
 */
export function getDetoxSummary(hash) {
    if (!hash) {
        return null;
    }
    const entry = getChatStore().detox_by_hash[hash];
    if (!entry) {
        return null;
    }
    if (typeof entry === 'string') {
        return entry.trim() || null;
    }
    if (typeof entry === 'object' && typeof entry.summary === 'string') {
        return entry.summary.trim() || null;
    }
    return null;
}

/**
 * Stores a detox factual summary with LRU eviction by timestamp.
 * @param {string} hash
 * @param {string} summary
 * @param {number} maxEntries
 */
export function setDetoxSummary(hash, summary, maxEntries = 500) {
    const key = String(hash ?? '').trim();
    const val = String(summary ?? '').trim();
    if (!key || !val) {
        return;
    }
    const map = getChatStore().detox_by_hash;
    map[key] = { summary: val, ts: Date.now() };

    const cap = Math.max(10, Math.floor(Number(maxEntries) || 500));
    const keys = Object.keys(map);
    if (keys.length > cap) {
        keys.sort((a, b) => {
            const ta = Number(map[a]?.ts) || 0;
            const tb = Number(map[b]?.ts) || 0;
            return ta - tb;
        });
        const excess = keys.length - cap;
        for (let i = 0; i < excess; i++) {
            delete map[keys[i]];
        }
    }
}

/**
 * Clears all cached detox summaries in the active chat.
 */
export async function clearDetoxSummaries() {
    const store = getChatStore();
    store.detox_by_hash = {};
    await saveChatStore();
}

/**
 * Records a cadence telemetry beat snapshot in chat metadata.
 * @param {Record<string, any>} entry
 * @param {number} maxHistory
 */
export function recordCadenceBeat(entry, maxHistory = 20) {
    if (!entry || typeof entry !== 'object') {
        return;
    }
    const store = getChatStore();
    store.cadence_history.push({ ...entry, ts: Date.now() });
    const cap = Math.max(5, Math.floor(Number(maxHistory) || 20));
    if (store.cadence_history.length > cap) {
        store.cadence_history = store.cadence_history.slice(-cap);
    }
}

/**
 * Returns the most recent N recorded cadence beats.
 * @param {number} n
 * @returns {Array<any>}
 */
export function getRecentCadenceBeats(n = 5) {
    const count = Math.max(0, Math.floor(Number(n) || 5));
    if (count === 0) {
        return [];
    }
    return getChatStore().cadence_history.slice(-count);
}

/**
 * Increments and returns the per-chat director turn counter.
 * @returns {number}
 */
export function incrementTurnCounter() {
    const store = getChatStore();
    store.turn_counter = (Number(store.turn_counter) || 0) + 1;
    return store.turn_counter;
}

/**
 * Returns the current per-chat director turn counter.
 * @returns {number}
 */
export function getTurnCounter() {
    return Number(getChatStore().turn_counter) || 0;
}

/**
 * Arms a one-shot Role 2 onstage parameter override consumed on CHAT_COMPLETION_SETTINGS_READY.
 * @param {Record<string, any> | null} cfg
 */
export function armMainOverride(cfg) {
    if (!cfg || typeof cfg !== 'object') {
        _armedMainOverride = null;
        return;
    }
    _armedMainOverride = { ...cfg, armedAt: Date.now() };
}

/**
 * Atomically consumes and clears the one-shot Role 2 onstage override.
 * @returns {Record<string, any> | null}
 */
export function consumeMainOverride() {
    const current = _armedMainOverride;
    _armedMainOverride = null;
    if (!current) {
        return null;
    }
    if (Date.now() - (Number(current.armedAt) || 0) > MAIN_OVERRIDE_TTL_MS) {
        return null;
    }
    return current;
}

/**
 * Clears any armed one-shot Role 2 override.
 */
export function clearMainOverride() {
    _armedMainOverride = null;
}

/**
 * Stores the pending trace for attachment when the current turn finishes rendering.
 * @param {any} trace
 */
export function setPendingTrace(trace) {
    _pendingTrace = trace || null;
    if (trace) {
        getChatStore().last_trace = trace;
    }
}

/**
 * Atomically consumes the pending trace.
 * @returns {any | null}
 */
export function consumePendingTrace() {
    const trace = _pendingTrace;
    _pendingTrace = null;
    return trace;
}

/**
 * Returns the latest trace (pending or persisted on chatMetadata).
 * @returns {any | null}
 */
export function getLastTrace() {
    return _pendingTrace || getChatStore().last_trace || null;
}

/**
 * Creates a fresh AbortController for the active foreground orchestration run,
 * aborting any lingering previous controller first.
 * @returns {AbortController}
 */
export function createRunAbortController() {
    if (_activeAbortController && !_activeAbortController.signal.aborted) {
        try {
            _activeAbortController.abort('superseded');
        } catch {
            // Ignore abort errors.
        }
    }
    _activeAbortController = new AbortController();
    return _activeAbortController;
}

/**
 * Aborts the currently active foreground orchestration run, if any.
 * @param {string} reason
 */
export function abortActiveRun(reason = 'user_stopped') {
    const ctrl = _activeAbortController;
    _activeAbortController = null;
    if (ctrl && !ctrl.signal.aborted) {
        try {
            ctrl.abort(reason);
        } catch {
            // Ignore abort errors.
        }
    }
}
