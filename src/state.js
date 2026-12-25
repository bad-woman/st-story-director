import { DEFAULT_SETTINGS, EXT_KEY } from './constants.js';

const MAIN_OVERRIDE_TTL_MS = 5 * 60 * 1000;

function _deepCloneValue(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(_deepCloneValue);
    }
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
        copy[k] = _deepCloneValue(v);
    }
    return copy;
}

function _createDefaultSettings() {
    return _deepCloneValue(DEFAULT_SETTINGS);
}

let _fallbackSettings = _createDefaultSettings();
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
 * Initializes/merges DEFAULT_SETTINGS onto ctx.extensionSettings[EXT_KEY] with deep cloning
 * of arrays/objects (such as customApis) so references are never shared.
 * @returns {Record<string, any>}
 */
export function getSettings() {
    const ctx = getContext();
    if (!ctx) {
        if (!Array.isArray(_fallbackSettings.customApis)) {
            _fallbackSettings.customApis = [];
        }
        return _fallbackSettings;
    }
    if (!ctx.extensionSettings || typeof ctx.extensionSettings !== 'object') {
        ctx.extensionSettings = {};
    }
    if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
        ctx.extensionSettings[EXT_KEY] = _createDefaultSettings();
    } else {
        const target = ctx.extensionSettings[EXT_KEY];
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
            if (target[k] === undefined) {
                target[k] = _deepCloneValue(v);
            }
        }
        if (!Array.isArray(target.customApis)) {
            target.customApis = [];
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
 * Returns the saved custom OpenAI-compatible API entries (always guaranteed to be an array).
 * @returns {Array<{ id: string, name: string, baseUrl: string, apiKey: string, models: string[], defaultModel: string }>}
 */
export function getCustomApis() {
    const settings = getSettings();
    if (!Array.isArray(settings.customApis)) {
        settings.customApis = [];
    }
    return settings.customApis;
}

/**
 * Looks up a saved custom API entry by ID, returning null if not found.
 * @param {string} id
 * @returns {{ id: string, name: string, baseUrl: string, apiKey: string, models: string[], defaultModel: string } | null}
 */
export function getCustomApiById(id) {
    const targetId = String(id ?? '').trim();
    if (!targetId) {
        return null;
    }
    const list = getCustomApis();
    return list.find((item) => item && item.id === targetId) || null;
}

/**
 * Creates or updates a custom API entry, normalizing fields and deduplicating models,
 * then persists settings and returns the saved entry.
 * @param {{ id?: string, name?: string, baseUrl?: string, apiKey?: string, models?: string[], defaultModel?: string }} entry
 * @returns {{ id: string, name: string, baseUrl: string, apiKey: string, models: string[], defaultModel: string }}
 */
export function upsertCustomApi(entry) {
    const raw = entry && typeof entry === 'object' ? entry : {};
    const list = getCustomApis();
    const rawId = String(raw.id ?? '').trim();
    const existingIdx = rawId ? list.findIndex((item) => item && item.id === rawId) : -1;
    const existing = existingIdx >= 0 ? list[existingIdx] : null;

    const id = rawId || `api_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    const rawModels = Array.isArray(raw.models)
        ? raw.models
        : (existing && Array.isArray(existing.models) ? existing.models : []);
    const seen = new Set();
    const models = [];
    for (const m of rawModels) {
        const clean = String(m ?? '').trim();
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            models.push(clean);
        }
    }

    const name = raw.name !== undefined
        ? (String(raw.name ?? '').trim() || existing?.name || '自定义接口')
        : (existing?.name || '自定义接口');
    const baseUrl = raw.baseUrl !== undefined
        ? String(raw.baseUrl ?? '').trim()
        : (existing?.baseUrl || '');
    const apiKey = raw.apiKey !== undefined
        ? String(raw.apiKey ?? '').trim()
        : (existing?.apiKey || '');
    const defaultModel = raw.defaultModel !== undefined
        ? String(raw.defaultModel ?? '').trim()
        : (existing?.defaultModel || '');

    const saved = {
        id,
        name,
        baseUrl,
        apiKey,
        models,
        defaultModel,
    };

    if (existingIdx >= 0) {
        list[existingIdx] = saved;
    } else {
        list.push(saved);
    }

    saveSettings();
    return saved;
}

/**
 * Deletes a custom API entry by ID and resets any assistant profiles bound to `custom:<id>`
 * back to `'inherit'`, then persists settings.
 * @param {string} id
 * @returns {boolean}
 */
export function deleteCustomApi(id) {
    const targetId = String(id ?? '').trim();
    if (!targetId) {
        return false;
    }
    const settings = getSettings();
    const list = getCustomApis();
    const idx = list.findIndex((item) => item && item.id === targetId);
    if (idx === -1) {
        return false;
    }

    list.splice(idx, 1);

    const refValue = `custom:${targetId}`;
    if (settings.directorProfile === refValue) {
        settings.directorProfile = 'inherit';
    }
    if (settings.npcSandboxProfile === refValue) {
        settings.npcSandboxProfile = 'inherit';
    }
    if (settings.bookkeeperProfile === refValue) {
        settings.bookkeeperProfile = 'inherit';
    }

    saveSettings();
    return true;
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
 * Reads a cached factual summary by sanitized prose hash.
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
 * Stores a factual summary with LRU eviction by timestamp.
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
 * Clears all cached factual summaries in the active chat.
 */
export async function clearDetoxSummaries() {
    const store = getChatStore();
    store.detox_by_hash = {};
    await saveChatStore();
}

/**
 * Records a cadence analysis beat snapshot in chat metadata.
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
 * Arms a single-turn onstage parameter override consumed on CHAT_COMPLETION_SETTINGS_READY.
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
 * Atomically consumes and clears the single-turn onstage override.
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
 * Clears any armed single-turn onstage override.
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
