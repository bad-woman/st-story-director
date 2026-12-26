import { getContext, getCustomApiById } from './state.js';

const SAFETY_RATINGS_RE =
    /(?:<style\b[^>]*>[\s\S]*?<\/style>\s*)?<details\b[^>]*>[\s\S]*?Safety Ratings[\s\S]*?<\/details>/gi;

const ARTIFACT_STRIP_PATTERNS = [
    SAFETY_RATINGS_RE,
    /<tableEdit\b[^>]*>[\s\S]*?<\/tableEdit>/gi,
    /<tableThink\b[^>]*>[\s\S]*?<\/tableThink>/gi,
    /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi,
    /<Analysis\b[^>]*>[\s\S]*?<\/Analysis>/gi,
    /<status_current_variable\b[^>]*>[\s\S]*?<\/status_current_variable>/gi,
    /<StatusPlaceHolderImpl\b[^>]*\/?>/gi,
    /<status(?:\s+[^>]*)?>[\s\S]*?<\/status>/gi,
    /<think\b[^>]*>[\s\S]*?<\/think>/gi,
    /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
    /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
];

const HARD_BLOCK_FINISH_REASONS = new Set([
    'content_filter',
    'safety',
    'prohibited_content',
    'blocklist',
    'spii',
    'recitation',
]);

const SOFT_REFUSAL_PREFIX_RE =
    /^(?:i['’]m\s+sorry(?:\s*,|\s+but)?\s+i\s+(?:cannot|can['’]t|am\s+unable|won['’]t)|i\s+apologize(?:\s*,|\s+but)?\s+i\s+(?:cannot|can['’]t|am\s+unable)|i\s+(?:cannot|can['’]t)\s+(?:fulfill|comply|assist|generate|write|create|provide)|as\s+an\s+(?:ai|artificial\s+intelligence|language\s+model)\b|sorry\s*,\s*(?:but\s*)?i\s+(?:cannot|can['’]t|won['’]t)|抱歉[，,]?\s*(?:我)?(?:无法|不能|不便)(?:满足|协助|生成|提供|创作|完成)|对不起[，,]?\s*(?:我)?(?:无法|不能)(?:满足|协助|生成|提供|创作|完成)|作为(?:一个|一名)?(?:ai|人工智能|大型?语言模型))/i;

const POLICY_BOILERPLATE_RE =
    /(?:violates?\s+(?:my|our|the)\s+(?:safety|usage|content)\s+polic|against\s+(?:my|our)\s+(?:safety|content)\s+guidelines|违反.{0,8}(?:安全|内容|使用)(?:政策|规范|准则)|无法生成.{0,12}(?:色情|暴力|不当|违法|违规)内容)/i;

const DIALOGUE_LEAD_RE = /^[“"「『（(—\-*]/;

const NON_RETRYABLE_STATUS_SET = new Set([401, 403, 429, 503]);
const NON_RETRYABLE_ERROR_RE =
    /\b(?:401|403|429|503)\b|rate.?limit|quota|resource_exhausted|unauthorized|invalid.?api.?key|forbidden/i;
const BAD_REQUEST_ERROR_RE = /\b(?:400|422)\b|bad\s+request|unprocessable|response_format|json_schema|not\s+supported/i;

const PASSTHROUGH_OAI_KEYS = [
    'reverse_proxy',
    'proxy_password',
    'custom_url',
    'custom_include_headers',
    'custom_include_body',
    'custom_exclude_body',
];

/**
 * Simple bounded concurrency semaphore.
 */
export class Semaphore {
    /**
     * @param {number} limit
     */
    constructor(limit = 2) {
        this._limit = Math.max(1, Math.floor(Number(limit) || 1));
        this._active = 0;
        this._waiters = [];
    }

    /**
     * Executes fn within the concurrency cap.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async run(fn) {
        if (this._active >= this._limit) {
            await new Promise((resolve) => this._waiters.push(resolve));
        }
        this._active++;
        try {
            return await fn();
        } finally {
            this._active--;
            const next = this._waiters.shift();
            if (next) {
                next();
            }
        }
    }
}

/**
 * AbortSignal-aware sleep helper.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function delay(ms, signal) {
    const duration = Math.max(0, Number(ms) || 0);
    if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
    }
    if (duration === 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
        };
        const timer = setTimeout(() => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, duration);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

/**
 * Normalizes an OpenAI-compatible API base URL:
 * - trims whitespace and trailing slashes
 * - strips accidentally pasted `/chat/completions` or `/models` suffixes
 * - appends `/v1` when only the domain/origin is provided (empty or `/` pathname)
 * - keeps custom path prefixes like `/v1`, `/v1beta/openai`, `/api/v1` intact.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeApiBaseUrl(rawUrl) {
    let url = String(rawUrl ?? '').trim();
    if (!url) {
        return '';
    }

    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith('/')) {
        const isLocal = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
        url = `${isLocal ? 'http' : 'https'}://${url}`;
    }

    try {
        const parsed = new URL(url);
        let pathname = parsed.pathname.replace(/\/+$/, '');
        pathname = pathname.replace(/\/(?:chat\/completions|models)$/i, '');
        pathname = pathname.replace(/\/+$/, '');
        if (!pathname || pathname === '/') {
            pathname = '/v1';
        }
        return `${parsed.origin}${pathname}`;
    } catch {
        let clean = url.replace(/\/+$/, '');
        clean = clean.replace(/\/(?:chat\/completions|models)$/i, '');
        clean = clean.replace(/\/+$/, '');
        return clean;
    }
}

/**
 * Joins a normalized API base URL with a path suffix (e.g. '/models' or '/chat/completions').
 * @param {string} baseUrl
 * @param {string} [pathSuffix='']
 * @returns {string}
 */
export function buildEndpointUrl(baseUrl, pathSuffix = '') {
    const base = normalizeApiBaseUrl(baseUrl);
    if (!base) {
        return '';
    }
    const suffix = String(pathSuffix ?? '').trim();
    if (!suffix) {
        return base;
    }
    return `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
}

/**
 * Lists available SillyTavern Connection Profiles.
 * @returns {Array<{ id: string, name: string, api: string, model: string }>}
 */
export function getAvailableConnectionProfiles() {
    const ctx = getContext();
    const raw = ctx?.extensionSettings?.connectionManager?.profiles;
    if (!raw) {
        return [];
    }
    const list = Array.isArray(raw) ? raw : Object.values(raw);
    const out = [];
    for (const p of list) {
        if (!p || typeof p !== 'object' || !p.id) {
            continue;
        }
        out.push({
            id: String(p.id),
            name: String(p.name || p.id),
            api: String(p.api || ''),
            model: String(p.model || p.custom_model || ''),
        });
    }
    return out;
}

/**
 * Resolves a profile choice ('inherit' or profile ID) to a Connection Profile ID or null.
 * Returns null for `custom:<id>` choices (which use direct fetch instead of ST profiles).
 * @param {string} profileChoice
 * @returns {string | null}
 */
export function resolveProfileId(profileChoice) {
    const ctx = getContext();
    const choice = String(profileChoice || 'inherit').trim();
    if (choice.startsWith('custom:')) {
        return null;
    }
    if (!choice || choice === 'inherit') {
        const selected = ctx?.extensionSettings?.connectionManager?.selectedProfile;
        return selected ? String(selected) : null;
    }
    const profiles = getAvailableConnectionProfiles();
    if (profiles.length > 0) {
        const byId = profiles.find((p) => p.id === choice);
        if (byId) {
            return byId.id;
        }
        const byName = profiles.find((p) => p.name === choice);
        if (byName) {
            return byName.id;
        }
    }
    return choice;
}

function _detectTavernModelRaw() {
    const ctx = getContext();
    if (!ctx) {
        return '';
    }
    try {
        if (typeof ctx.getChatCompletionModel === 'function') {
            const direct = String(ctx.getChatCompletionModel() || '').trim();
            if (direct) {
                return direct;
            }
        }
    } catch {
        // Ignore ST model getter errors.
    }

    const oai = ctx.chatCompletionSettings || {};
    const src = String(oai.chat_completion_source || '').toLowerCase();
    const bySource = {
        custom: oai.custom_model,
        openai: oai.openai_model,
        claude: oai.claude_model,
        makersuite: oai.google_model,
        vertexai: oai.vertexai_model,
        openrouter: oai.openrouter_model,
        deepseek: oai.deepseek_model,
        groq: oai.groq_model,
        mistralai: oai.mistralai_model,
        xai: oai.xai_model,
        cohere: oai.cohere_model,
        perplexity: oai.perplexity_model,
        aimlapi: oai.aimlapi_model,
    };
    const candidates = [
        src ? bySource[src] : '',
        oai.custom_model,
        oai.openai_model,
        oai.claude_model,
        oai.google_model,
        oai.vertexai_model,
        oai.openrouter_model,
        oai.deepseek_model,
        oai.groq_model,
    ];
    for (const candidate of candidates) {
        const text = String(candidate ?? '').trim();
        if (text) {
            return text;
        }
    }

    const selectedProfileId = ctx?.extensionSettings?.connectionManager?.selectedProfile;
    if (selectedProfileId) {
        const matched = getAvailableConnectionProfiles().find((p) => p.id === String(selectedProfileId));
        if (matched?.model) {
            return matched.model;
        }
    }
    return '';
}

/**
 * Safely reads SillyTavern's active main chat model name, falling back to `'跟随酒馆当前模型'`.
 * @returns {string}
 */
export function getCurrentTavernModelName() {
    return _detectTavernModelRaw() || '跟随酒馆当前模型';
}

/**
 * Builds a concise, human-readable route label for UI display and execution logs,
 * e.g. `自定义「我的中转」/ gemini-4-carbon`, `酒馆当前接口 / gemini-4-argon`,
 * `酒馆当前接口（默认模型）`, `酒馆预设「xxx」`.
 * @param {string} [profileChoice='inherit']
 * @param {string} [modelOverride='']
 * @returns {string}
 */
export function describeRouteLabel(profileChoice = 'inherit', modelOverride = '') {
    const choice = String(profileChoice || 'inherit').trim();
    const cleanOverride = String(modelOverride ?? '').trim();

    if (choice.startsWith('custom:')) {
        const apiId = choice.slice('custom:'.length).trim();
        const api = getCustomApiById(apiId);
        if (!api) {
            return '自定义接口（未找到）';
        }
        const resolved =
            cleanOverride ||
            String(api.defaultModel ?? '').trim() ||
            String(api.models?.[0] ?? '').trim();
        return resolved ? `自定义「${api.name}」/ ${resolved}` : `自定义「${api.name}」（未选模型）`;
    }

    if (!choice || choice === 'inherit') {
        if (cleanOverride) {
            return `酒馆当前接口 / ${cleanOverride}`;
        }
        const activeModel = _detectTavernModelRaw();
        return activeModel ? `酒馆当前接口 / ${activeModel}` : '酒馆当前接口（默认模型）';
    }

    const profiles = getAvailableConnectionProfiles();
    const matched = profiles.find((p) => p.id === choice || p.name === choice) || null;
    const pName = matched?.name || choice;
    const resolved = cleanOverride || String(matched?.model || '').trim();
    return resolved ? `酒馆预设「${pName}」/ ${resolved}` : `酒馆预设「${pName}」`;
}

function _resolveRouteMeta(profileChoice = 'inherit', modelOverride = '') {
    const choice = String(profileChoice || 'inherit').trim();
    const cleanOverride = String(modelOverride ?? '').trim();
    const routeLabel = describeRouteLabel(choice, cleanOverride);

    if (choice.startsWith('custom:')) {
        const apiId = choice.slice('custom:'.length).trim();
        const api = getCustomApiById(apiId);
        const resolvedModel =
            cleanOverride ||
            String(api?.defaultModel ?? '').trim() ||
            String(api?.models?.[0] ?? '').trim();
        return { routeLabel, resolvedModel };
    }

    const profileId = resolveProfileId(choice);
    const matched = profileId
        ? getAvailableConnectionProfiles().find((p) => p.id === profileId) || null
        : null;
    const resolvedModel =
        cleanOverride ||
        String(matched?.model || '').trim() ||
        _detectTavernModelRaw();
    return { routeLabel, resolvedModel };
}

function _extractStatusFromError(err) {
    const direct = Number(err?.status || err?.statusCode || err?.response?.status || 0);
    if (Number.isFinite(direct) && direct >= 100 && direct <= 599) {
        return direct;
    }
    const msg = String(err?.message || err || '');
    const match = msg.match(/\b(400|401|403|404|422|429|500|502|503|504)\b/);
    return match ? Number(match[1]) : 0;
}

function _extractErrorDetailFromBody(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text) {
        return '';
    }
    try {
        const parsed = JSON.parse(text);
        const msg =
            (typeof parsed?.error === 'string' && parsed.error) ||
            parsed?.error?.message ||
            parsed?.message ||
            parsed?.detail ||
            '';
        if (msg) {
            return String(msg).trim().slice(0, 220);
        }
    } catch {
        // Not JSON; fall through to raw snippet.
    }
    return text.replace(/\s+/g, ' ').slice(0, 220);
}

function _formatHttpError(status, detail = '', context = 'chat') {
    const code = Number(status) || 0;
    const suffix = detail ? `：${detail}` : '';
    if (code === 401 || code === 403) {
        return `API 密钥无效或没有访问权限（HTTP ${code}），请检查密钥是否正确。`;
    }
    if (code === 404) {
        if (context === 'models') {
            return '该接口不支持自动拉取模型列表（HTTP 404），可直接在下方手动填写模型名。';
        }
        return `接口地址或模型不存在（HTTP 404），请检查 API 地址与模型名称${suffix}`;
    }
    if (code === 429) {
        return `请求过于频繁或账号额度不足（HTTP 429），请稍后再试${suffix}`;
    }
    if (code === 503 || code === 502 || code === 504 || code === 500) {
        return `接口服务端暂时异常（HTTP ${code}），请稍后重试${suffix}`;
    }
    if (code > 0) {
        return `接口返回错误（HTTP ${code}）${suffix}`;
    }
    return detail || '接口请求失败，请检查配置。';
}

function _formatNetworkError(err) {
    const msg = String(err?.message || err || '');
    if (
        err instanceof TypeError ||
        /failed\s+to\s+fetch|networkerror|load\s+failed|fetch\s+failed|cors|err_connection|enotfound|econnrefused/i.test(msg)
    ) {
        return '网络请求失败，可能是接口地址无法访问，或服务端未开启浏览器跨域（CORS）允许。';
    }
    return `请求失败：${msg.slice(0, 220)}`;
}

function _extractModelIds(payload) {
    let rawList = null;
    if (Array.isArray(payload)) {
        rawList = payload;
    } else if (payload && typeof payload === 'object') {
        if (Array.isArray(payload.data)) {
            rawList = payload.data;
        } else if (Array.isArray(payload.models)) {
            rawList = payload.models;
        }
    }
    if (!rawList) {
        return null;
    }
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        let id = '';
        if (typeof item === 'string') {
            id = item.trim();
        } else if (item && typeof item === 'object') {
            id = String(item.id ?? item.model ?? item.name ?? '').trim();
        }
        if (id && !seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    out.sort((a, b) => a.localeCompare(b));
    return out;
}

function _buildAuthHeaders(apiKey, includeContentType = false) {
    const headers = { Accept: 'application/json' };
    if (includeContentType) {
        headers['Content-Type'] = 'application/json';
    }
    const trimmedKey = String(apiKey ?? '').trim();
    if (trimmedKey) {
        headers.Authorization = `Bearer ${trimmedKey}`;
    }
    return headers;
}

/**
 * Fetches available models from an OpenAI-compatible GET `/models` endpoint.
 * Supports `{ data: [{ id }] }`, `{ models: [...] }`, and plain array formats.
 * @param {{ baseUrl?: string, apiKey?: string, signal?: AbortSignal, timeoutMs?: number }} [params]
 * @returns {Promise<{ ok: boolean, models: string[], error: string | null, status: number }>}
 */
export async function fetchCustomApiModels({
    baseUrl = '',
    apiKey = '',
    signal,
    timeoutMs = 15000,
} = {}) {
    const endpoint = buildEndpointUrl(baseUrl, '/models');
    if (!endpoint) {
        return { ok: false, models: [], error: '请先填写 API 地址。', status: 0 };
    }

    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);
    try {
        const resp = await fetch(endpoint, {
            method: 'GET',
            headers: _buildAuthHeaders(apiKey, false),
            signal: mergedSignal,
        });

        if (!resp.ok) {
            let bodyText = '';
            try {
                bodyText = await resp.text();
            } catch {
                // Ignore body read error.
            }
            const detail = _extractErrorDetailFromBody(bodyText);
            return {
                ok: false,
                models: [],
                error: _formatHttpError(resp.status, detail, 'models'),
                status: resp.status,
            };
        }

        let payload;
        try {
            payload = await resp.json();
        } catch {
            return {
                ok: false,
                models: [],
                error: '接口返回的内容不是有效的模型列表，请检查 API 地址或手动填写模型名。',
                status: resp.status,
            };
        }

        if (payload && typeof payload === 'object' && payload.error && !Array.isArray(payload.data) && !Array.isArray(payload.models)) {
            const errMsg = typeof payload.error === 'string'
                ? payload.error
                : String(payload.error?.message || JSON.stringify(payload.error));
            return {
                ok: false,
                models: [],
                error: `拉取模型列表失败：${errMsg.slice(0, 220)}`,
                status: resp.status,
            };
        }

        const models = _extractModelIds(payload);
        if (models === null) {
            return {
                ok: false,
                models: [],
                error: '接口返回格式无法识别，请手动填写模型名。',
                status: resp.status,
            };
        }

        return { ok: true, models, error: null, status: resp.status };
    } catch (err) {
        if (mergedSignal.aborted) {
            const msg = isTimedOut()
                ? '拉取模型列表超时，请检查接口地址或网络代理设置。'
                : '已取消拉取模型列表。';
            return { ok: false, models: [], error: msg, status: 0 };
        }
        return {
            ok: false,
            models: [],
            error: _formatNetworkError(err),
            status: 0,
        };
    } finally {
        cleanup();
    }
}

/**
 * Tests connectivity to a custom OpenAI-compatible API.
 * If `model` is provided, sends a minimal POST `/chat/completions` probe;
 * otherwise fetches `/models` and reports how many models were found.
 * @param {{ baseUrl?: string, apiKey?: string, model?: string, signal?: AbortSignal, timeoutMs?: number }} [params]
 * @returns {Promise<{ ok: boolean, message: string, latencyMs: number, models?: string[], error?: string }>}
 */
export async function testCustomApiConnection({
    baseUrl = '',
    apiKey = '',
    model = '',
    signal,
    timeoutMs = 20000,
} = {}) {
    const startTime = Date.now();
    const normalized = normalizeApiBaseUrl(baseUrl);
    if (!normalized) {
        const msg = '请先填写 API 地址。';
        return { ok: false, message: msg, latencyMs: 0, error: msg };
    }

    const targetModel = String(model ?? '').trim();
    if (!targetModel) {
        const res = await fetchCustomApiModels({
            baseUrl: normalized,
            apiKey,
            signal,
            timeoutMs,
        });
        const latencyMs = Date.now() - startTime;
        if (res.ok) {
            const count = res.models.length;
            const message = count > 0
                ? `接口可连通，共拉取到 ${count} 个模型（耗时 ${latencyMs}ms）。`
                : `接口已连通，但未返回模型列表，可手动填写模型名（耗时 ${latencyMs}ms）。`;
            return { ok: true, message, latencyMs, models: res.models };
        }
        return {
            ok: false,
            message: res.error || '连接测试失败。',
            latencyMs,
            models: [],
            error: res.error || '连接测试失败。',
        };
    }

    const endpoint = buildEndpointUrl(normalized, '/chat/completions');
    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);

    try {
        const resp = await fetch(endpoint, {
            method: 'POST',
            headers: _buildAuthHeaders(apiKey, true),
            body: JSON.stringify({
                model: targetModel,
                messages: [{ role: 'user', content: '请回复OK' }],
                max_tokens: 16,
                stream: false,
            }),
            signal: mergedSignal,
        });

        const latencyMs = Date.now() - startTime;
        if (!resp.ok) {
            let bodyText = '';
            try {
                bodyText = await resp.text();
            } catch {
                // Ignore body read error.
            }
            const detail = _extractErrorDetailFromBody(bodyText);
            const errMsg = _formatHttpError(resp.status, detail, 'chat');
            return { ok: false, message: errMsg, latencyMs, error: errMsg };
        }

        let payload = null;
        try {
            payload = await resp.json();
        } catch {
            const errMsg = '接口返回的内容无法解析为 JSON，请检查 API 地址是否正确。';
            return { ok: false, message: errMsg, latencyMs, error: errMsg };
        }

        if (payload && typeof payload === 'object' && payload.error && !payload.choices) {
            const detail = typeof payload.error === 'string'
                ? payload.error
                : String(payload.error?.message || JSON.stringify(payload.error));
            const errMsg = `接口返回错误：${detail.slice(0, 220)}`;
            return { ok: false, message: errMsg, latencyMs, error: errMsg };
        }

        return {
            ok: true,
            message: `连接成功（模型：${targetModel}，耗时 ${latencyMs}ms）。`,
            latencyMs,
        };
    } catch (err) {
        const latencyMs = Date.now() - startTime;
        if (mergedSignal.aborted) {
            const errMsg = isTimedOut()
                ? '连接测试超时，请检查接口地址、模型响应速度或网络代理设置。'
                : '已取消连接测试。';
            return { ok: false, message: errMsg, latencyMs, error: errMsg };
        }
        const errMsg = _formatNetworkError(err);
        return { ok: false, message: errMsg, latencyMs, error: errMsg };
    } finally {
        cleanup();
    }
}

/**
 * Tests connectivity for any assistant source (`inherit`, `custom:<id>`, or ST Connection Profile ID).
 * @param {{ profileChoice?: string, modelOverride?: string, signal?: AbortSignal, timeoutMs?: number }} [params]
 * @returns {Promise<{ ok: boolean, message: string, latencyMs: number, resolvedLabel: string, error?: string }>}
 */
export async function testRoleConnection({
    profileChoice = 'inherit',
    modelOverride = '',
    signal,
    timeoutMs = 20000,
} = {}) {
    const startTime = Date.now();
    const choice = String(profileChoice || 'inherit').trim();
    const cleanModel = String(modelOverride ?? '').trim();

    if (choice.startsWith('custom:')) {
        const apiId = choice.slice('custom:'.length).trim();
        const api = getCustomApiById(apiId);
        if (!api) {
            const errMsg = '未找到所选的自定义 API（可能已被删除），请重新选择接口来源。';
            return {
                ok: false,
                message: errMsg,
                latencyMs: 0,
                resolvedLabel: '未找到自定义接口',
                error: errMsg,
            };
        }
        const effectiveModel = cleanModel || String(api.defaultModel || '').trim() || String(api.models?.[0] || '').trim();
        const resolvedLabel = describeRouteLabel(choice, cleanModel);
        const res = await testCustomApiConnection({
            baseUrl: api.baseUrl,
            apiKey: api.apiKey,
            model: effectiveModel,
            signal,
            timeoutMs,
        });
        return {
            ok: res.ok,
            message: res.message,
            latencyMs: res.latencyMs,
            resolvedLabel,
            ...(res.error ? { error: res.error } : {}),
        };
    }

    const ctx = getContext();
    if (!ctx) {
        const errMsg = '未检测到酒馆运行环境，无法测试当前连接。';
        return {
            ok: false,
            message: errMsg,
            latencyMs: 0,
            resolvedLabel: '酒馆当前接口（默认模型）',
            error: errMsg,
        };
    }

    const profileId = resolveProfileId(choice);
    const profiles = getAvailableConnectionProfiles();
    const matchedProfile = profileId ? profiles.find((p) => p.id === profileId) : null;
    const resolvedLabel = describeRouteLabel(choice, cleanModel);

    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);
    try {
        const overridePayload = _buildStModelOverridePayload(cleanModel, matchedProfile);
        const resp = await _dispatchStRequest(
            ctx,
            profileId,
            [{ role: 'user', content: '请回复OK' }],
            16,
            mergedSignal,
            overridePayload,
            cleanModel,
        );
        const latencyMs = Date.now() - startTime;

        if (!resp) {
            const errMsg = '接口返回为空，请检查酒馆 API 配置或模型名称。';
            return { ok: false, message: errMsg, latencyMs, resolvedLabel, error: errMsg };
        }
        if (typeof resp === 'object' && resp.error && !resp.choices) {
            const detail = typeof resp.error === 'string'
                ? resp.error
                : String(resp.error?.message || JSON.stringify(resp.error));
            const status = _extractStatusFromError(resp.error);
            const errMsg = status
                ? _formatHttpError(status, detail, 'chat')
                : `接口返回错误：${detail.slice(0, 220)}`;
            return { ok: false, message: errMsg, latencyMs, resolvedLabel, error: errMsg };
        }

        return {
            ok: true,
            message: `连接成功（${resolvedLabel}，耗时 ${latencyMs}ms）。`,
            latencyMs,
            resolvedLabel,
        };
    } catch (err) {
        const latencyMs = Date.now() - startTime;
        if (mergedSignal.aborted) {
            const errMsg = isTimedOut()
                ? '连接测试超时，请检查酒馆 API 配置或网络代理设置。'
                : '已取消连接测试。';
            return { ok: false, message: errMsg, latencyMs, resolvedLabel, error: errMsg };
        }
        const status = _extractStatusFromError(err);
        const errMsg = status
            ? _formatHttpError(status, String(err?.message || '').slice(0, 200), 'chat')
            : _formatNetworkError(err);
        return { ok: false, message: errMsg, latencyMs, resolvedLabel, error: errMsg };
    } finally {
        cleanup();
    }
}

/**
 * Inspects a subagent text payload for hard blocks, emptiness, or conservative AI meta-refusals,
 * carefully avoiding false positives on in-character dialogue.
 * @param {string} text
 * @returns {{ refused: boolean, reason: string }}
 */
export function inspectForRefusal(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) {
        return { refused: true, reason: 'empty' };
    }
    if (trimmed.length >= 600) {
        return { refused: false, reason: '' };
    }
    if (DIALOGUE_LEAD_RE.test(trimmed)) {
        return { refused: false, reason: '' };
    }
    if (SOFT_REFUSAL_PREFIX_RE.test(trimmed)) {
        return { refused: true, reason: 'soft_refusal_prefix' };
    }
    if (POLICY_BOILERPLATE_RE.test(trimmed)) {
        return { refused: true, reason: 'policy_boilerplate' };
    }
    return { refused: false, reason: '' };
}

/**
 * Removes vertex2openai Safety Ratings HTML blocks and stray RP/plugin markup from subagent outputs.
 * @param {string} text
 * @returns {string}
 */
export function stripUpstreamArtifacts(text) {
    let out = String(text ?? '').replace(/\r\n?/g, '\n');
    for (const re of ARTIFACT_STRIP_PATTERNS) {
        out = out.replace(re, '');
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extracts and parses the first balanced JSON object `{...}` from text,
 * even when wrapped in markdown fences or preceded by stray console prefill text.
 * @param {string} text
 * @returns {Record<string, any> | null}
 */
export function extractBalancedJson(text) {
    const src = String(text ?? '');
    if (!src.includes('{')) {
        return null;
    }

    // Fast path: fenced json block.
    const fenceMatch = src.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
    if (fenceMatch && fenceMatch[1]) {
        try {
            const parsed = JSON.parse(fenceMatch[1].trim());
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch {
            // Fall through to balanced scan.
        }
    }

    let searchFrom = 0;
    while (searchFrom < src.length) {
        const start = src.indexOf('{', searchFrom);
        if (start === -1) {
            return null;
        }
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < src.length; i++) {
            const ch = src[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    const candidate = src.slice(start, i + 1);
                    try {
                        const parsed = JSON.parse(candidate);
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                            return parsed;
                        }
                    } catch {
                        // Try next opening brace.
                    }
                    break;
                }
            }
        }
        searchFrom = start + 1;
    }

    return null;
}

function _createCombinedSignal(callerSignal, timeoutMs) {
    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => {
        if (!controller.signal.aborted) {
            controller.abort(callerSignal?.reason || 'aborted');
        }
    };

    if (callerSignal) {
        if (callerSignal.aborted) {
            onCallerAbort();
        } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
    }

    const timer = setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) {
            controller.abort('timeout');
        }
    }, Math.max(1000, Number(timeoutMs) || 35000));

    const cleanup = () => {
        clearTimeout(timer);
        if (callerSignal) {
            callerSignal.removeEventListener('abort', onCallerAbort);
        }
    };

    return {
        signal: controller.signal,
        isTimedOut: () => timedOut,
        cleanup,
    };
}

function _sanitizeParsedObject(obj) {
    if (typeof obj === 'string') {
        return stripUpstreamArtifacts(obj);
    }
    if (Array.isArray(obj)) {
        return obj.map(_sanitizeParsedObject);
    }
    if (obj && typeof obj === 'object') {
        const clean = {};
        for (const [k, v] of Object.entries(obj)) {
            clean[k] = _sanitizeParsedObject(v);
        }
        return clean;
    }
    return obj;
}

function _checkObjectRefusal(obj) {
    if (!obj || typeof obj !== 'object') {
        return { refused: true, reason: 'empty' };
    }
    const strings = [];
    const walk = (node) => {
        if (typeof node === 'string' && node.trim()) {
            strings.push(node.trim());
        } else if (Array.isArray(node)) {
            for (const item of node) {
                walk(item);
            }
        } else if (node && typeof node === 'object') {
            for (const v of Object.values(node)) {
                walk(v);
            }
        }
    };
    walk(obj);
    if (!strings.length) {
        return { refused: false, reason: '' };
    }
    const joined = strings.join('\n');
    return inspectForRefusal(joined);
}

function _parseStructuredResponse(resp, expectedToolName) {
    if (!resp) {
        return { ok: false, data: null, rawText: '', refused: true, error: 'empty_response' };
    }

    if (typeof resp === 'string') {
        const cleaned = stripUpstreamArtifacts(resp);
        const ref = inspectForRefusal(cleaned);
        if (ref.refused) {
            return { ok: false, data: null, rawText: cleaned, refused: true, error: ref.reason };
        }
        const parsed = extractBalancedJson(cleaned);
        if (parsed) {
            return { ok: true, data: _sanitizeParsedObject(parsed), rawText: cleaned, refused: false, error: null };
        }
        return { ok: false, data: null, rawText: cleaned, refused: false, error: 'unparseable_json' };
    }

    if (resp && typeof resp === 'object' && resp.error && !resp.choices) {
        const errMsg = typeof resp.error === 'string'
            ? resp.error
            : String(resp.error?.message || JSON.stringify(resp.error));
        return { ok: false, data: null, rawText: '', refused: false, error: errMsg };
    }

    const choice = resp?.choices?.[0];
    const finishReason = String(choice?.finish_reason || resp?.finish_reason || '').toLowerCase();
    if (finishReason && HARD_BLOCK_FINISH_REASONS.has(finishReason)) {
        return { ok: false, data: null, rawText: '', refused: true, error: `blocked:${finishReason}` };
    }

    const message = choice?.message || resp?.message || {};
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

    if (toolCalls.length > 0) {
        const chosen =
            toolCalls.find((tc) => tc?.function?.name === expectedToolName) ||
            toolCalls[0];
        const rawArgs = chosen?.function?.arguments;
        let parsedArgs = null;
        let rawArgsText = '';

        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
            parsedArgs = rawArgs;
            rawArgsText = JSON.stringify(rawArgs);
        } else if (typeof rawArgs === 'string') {
            rawArgsText = stripUpstreamArtifacts(rawArgs);
            try {
                const direct = JSON.parse(rawArgsText);
                if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
                    parsedArgs = direct;
                }
            } catch {
                parsedArgs = extractBalancedJson(rawArgsText);
            }
        }

        if (parsedArgs) {
            const cleanData = _sanitizeParsedObject(parsedArgs);
            const objRef = _checkObjectRefusal(cleanData);
            if (objRef.refused) {
                return { ok: false, data: null, rawText: rawArgsText, refused: true, error: objRef.reason };
            }
            return { ok: true, data: cleanData, rawText: rawArgsText, refused: false, error: null };
        }
    }

    let rawContent = '';
    if (typeof message.content === 'string') {
        rawContent = message.content;
    } else if (Array.isArray(message.content)) {
        rawContent = message.content
            .map((part) => (typeof part === 'string' ? part : String(part?.text || '')))
            .join('\n');
    } else if (typeof resp?.content === 'string') {
        rawContent = resp.content;
    }

    const cleaned = stripUpstreamArtifacts(rawContent);
    const ref = inspectForRefusal(cleaned);
    if (ref.refused) {
        return { ok: false, data: null, rawText: cleaned, refused: true, error: ref.reason };
    }

    const parsed = extractBalancedJson(cleaned);
    if (parsed) {
        const cleanData = _sanitizeParsedObject(parsed);
        const objRef = _checkObjectRefusal(cleanData);
        if (objRef.refused) {
            return { ok: false, data: null, rawText: cleaned, refused: true, error: objRef.reason };
        }
        return { ok: true, data: cleanData, rawText: cleaned, refused: false, error: null };
    }

    return { ok: false, data: null, rawText: cleaned, refused: false, error: 'no_structured_output' };
}

function _buildJsonFallbackMessages(messages, toolSchema) {
    const cloned = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
    const schemaJson = JSON.stringify(toolSchema || { type: 'object' });
    cloned.push({
        role: 'user',
        content:
            '请仅输出一个合法的 JSON 对象，不要包含额外解释文字，严格符合以下 JSON Schema：\n' +
            schemaJson,
    });
    return cloned;
}

function _buildStModelOverridePayload(modelOverride, matchedProfile = null) {
    const cleanModel = String(modelOverride ?? '').trim();
    if (!cleanModel) {
        return {};
    }
    const out = { model: cleanModel };
    if (matchedProfile?.api === 'custom') {
        out.custom_model = cleanModel;
    }
    return out;
}

async function _dispatchStRequest(
    ctx,
    profileId,
    messages,
    safeMaxTokens,
    signal,
    overridePayload,
    modelOverride = '',
) {
    const cleanModel = String(modelOverride ?? '').trim();

    if (profileId && typeof ctx?.ConnectionManagerRequestService?.sendRequest === 'function') {
        const finalOverride = { ...(overridePayload || {}) };
        if (cleanModel) {
            finalOverride.model = cleanModel;
        }
        return await ctx.ConnectionManagerRequestService.sendRequest(
            profileId,
            messages,
            safeMaxTokens,
            {
                stream: false,
                signal,
                extractData: false,
                includePreset: false,
                includeInstruct: false,
            },
            finalOverride,
        );
    }

    if (typeof ctx?.ChatCompletionService?.processRequest === 'function') {
        const oai = ctx.chatCompletionSettings || {};
        const source = oai.chat_completion_source || 'custom';
        const activeModel =
            typeof ctx.getChatCompletionModel === 'function'
                ? ctx.getChatCompletionModel()
                : oai.custom_model || oai.openai_model || '';
        const reqData = {
            chat_completion_source: source,
            model: activeModel,
            messages,
            max_tokens: safeMaxTokens,
            stream: false,
        };

        for (const key of PASSTHROUGH_OAI_KEYS) {
            if (oai[key] !== undefined && oai[key] !== null && oai[key] !== '') {
                reqData[key] = oai[key];
            }
        }

        Object.assign(reqData, overridePayload || {});

        if (cleanModel) {
            reqData.model = cleanModel;
            if (source === 'custom' || Object.prototype.hasOwnProperty.call(oai, 'custom_model')) {
                reqData.custom_model = cleanModel;
            }
        }

        return await ctx.ChatCompletionService.processRequest(
            reqData,
            {},
            false,
            signal,
        );
    }

    throw new Error('酒馆当前没有可用的聊天接口服务，请检查 API 连接设置。');
}

async function _postCustomChatCompletion(endpoint, apiKey, bodyObj, mergedSignal, isTimedOut) {
    try {
        const resp = await fetch(endpoint, {
            method: 'POST',
            headers: _buildAuthHeaders(apiKey, true),
            body: JSON.stringify(bodyObj),
            signal: mergedSignal,
        });

        if (!resp.ok) {
            let bodyText = '';
            try {
                bodyText = await resp.text();
            } catch {
                // Ignore body read error.
            }
            const detail = _extractErrorDetailFromBody(bodyText);
            return {
                ok: false,
                status: resp.status,
                json: null,
                aborted: false,
                networkError: false,
                error: _formatHttpError(resp.status, detail, 'chat'),
            };
        }

        let json = null;
        try {
            json = await resp.json();
        } catch {
            return {
                ok: false,
                status: resp.status,
                json: null,
                aborted: false,
                networkError: false,
                error: '接口返回的内容无法解析为 JSON。',
            };
        }

        return {
            ok: true,
            status: resp.status,
            json,
            aborted: false,
            networkError: false,
            error: null,
        };
    } catch (err) {
        if (mergedSignal.aborted) {
            return {
                ok: false,
                status: 0,
                json: null,
                aborted: true,
                networkError: false,
                error: isTimedOut() ? '请求超时' : 'aborted',
            };
        }
        return {
            ok: false,
            status: 0,
            json: null,
            aborted: false,
            networkError: err instanceof TypeError,
            error: _formatNetworkError(err),
        };
    }
}

async function _callCustomApiStructured({
    singleAttempt = false,
    apiId,
    modelOverride,
    messages,
    safeMaxTokens,
    reasoningEffort,
    timeoutMs,
    signal,
    toolName,
    toolDescription,
    toolSchema,
    startTime,
    routeLabel,
}) {
    const api = getCustomApiById(apiId);
    if (!api) {
        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: '未找到所选的自定义 API（可能已被删除），请重新选择接口来源。',
            durationMs: Date.now() - startTime,
            usedFallback: false,
            resolvedModel: '',
            routeLabel,
        };
    }

    const targetModel =
        String(modelOverride ?? '').trim() ||
        String(api.defaultModel ?? '').trim() ||
        String(api.models?.[0] ?? '').trim();

    const endpoint = buildEndpointUrl(api.baseUrl, '/chat/completions');
    if (!endpoint) {
        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: `自定义 API「${api.name}」未配置有效的接口地址。`,
            durationMs: Date.now() - startTime,
            usedFallback: false,
            resolvedModel: targetModel,
            routeLabel,
        };
    }

    if (!targetModel) {
        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: `自定义 API「${api.name}」尚未指定模型，请设置默认模型或在助手栏填写模型名称。`,
            durationMs: Date.now() - startTime,
            usedFallback: false,
            resolvedModel: '',
            routeLabel,
        };
    }

    const cleanEffort = String(reasoningEffort ?? '').trim();
    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);

    try {
        // Attempt 1: standard OpenAI 1-tool call (only attach reasoning_effort when explicitly set).
        const primaryBody = {
            model: targetModel,
            messages,
            max_tokens: safeMaxTokens,
            stream: false,
            tools: [
                {
                    type: 'function',
                    function: {
                        name: toolName,
                        description: toolDescription,
                        parameters: toolSchema,
                    },
                },
            ],
            tool_choice: 'required',
        };
        if (cleanEffort) {
            primaryBody.reasoning_effort = cleanEffort;
        }

        const primaryRes = await _postCustomChatCompletion(
            endpoint,
            api.apiKey,
            primaryBody,
            mergedSignal,
            isTimedOut,
        );

        let primaryError = primaryRes.error;
        if (primaryRes.ok) {
            const parsed = _parseStructuredResponse(primaryRes.json, toolName);
            if (parsed.ok || parsed.refused) {
                return {
                    ...parsed,
                    durationMs: Date.now() - startTime,
                    usedFallback: false,
                    resolvedModel: targetModel,
                    routeLabel,
                };
            }
            primaryError = parsed.error || '未能解析结构化输出';
        }

        const primaryNonRetryable =
            primaryRes.aborted ||
            primaryRes.networkError ||
            NON_RETRYABLE_STATUS_SET.has(primaryRes.status) ||
            NON_RETRYABLE_ERROR_RE.test(String(primaryError || ''));

        if (singleAttempt || primaryNonRetryable || mergedSignal.aborted) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: primaryError || '自定义 API 请求失败',
                durationMs: Date.now() - startTime,
                usedFallback: false,
                resolvedModel: targetModel,
                routeLabel,
            };
        }

        // Attempt 2: strip tools / tool_choice / reasoning_effort, use json_object + JSON schema prompt.
        const fallbackMessages = _buildJsonFallbackMessages(messages, toolSchema);
        const jsonModeBody = {
            model: targetModel,
            messages: fallbackMessages,
            max_tokens: safeMaxTokens,
            stream: false,
            response_format: { type: 'json_object' },
        };

        const jsonModeRes = await _postCustomChatCompletion(
            endpoint,
            api.apiKey,
            jsonModeBody,
            mergedSignal,
            isTimedOut,
        );

        let attempt2Error = jsonModeRes.error;
        if (jsonModeRes.ok) {
            const parsed = _parseStructuredResponse(jsonModeRes.json, toolName);
            if (parsed.ok || parsed.refused) {
                return {
                    ...parsed,
                    durationMs: Date.now() - startTime,
                    usedFallback: true,
                    resolvedModel: targetModel,
                    routeLabel,
                };
            }
            attempt2Error = parsed.error || '未能解析 JSON 输出';
        }

        const attempt2NonRetryable =
            jsonModeRes.aborted ||
            jsonModeRes.networkError ||
            NON_RETRYABLE_STATUS_SET.has(jsonModeRes.status) ||
            NON_RETRYABLE_ERROR_RE.test(String(attempt2Error || ''));

        if (attempt2NonRetryable) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: attempt2Error || primaryError || '自定义 API 请求失败',
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel: targetModel,
                routeLabel,
            };
        }

        // Attempt 3: if json_object returned 400/422 (or unsupported response_format), retry plain JSON prompt only.
        const shouldTryPlainJson =
            jsonModeRes.status === 400 ||
            jsonModeRes.status === 422 ||
            BAD_REQUEST_ERROR_RE.test(String(attempt2Error || ''));

        if (!shouldTryPlainJson) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: attempt2Error || primaryError || '自定义 API 结构化调用失败',
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel: targetModel,
                routeLabel,
            };
        }

        const plainBody = {
            model: targetModel,
            messages: fallbackMessages,
            max_tokens: safeMaxTokens,
            stream: false,
        };

        const plainRes = await _postCustomChatCompletion(
            endpoint,
            api.apiKey,
            plainBody,
            mergedSignal,
            isTimedOut,
        );

        if (plainRes.ok) {
            const parsed = _parseStructuredResponse(plainRes.json, toolName);
            return {
                ...parsed,
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel: targetModel,
                routeLabel,
            };
        }

        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: plainRes.error || attempt2Error || primaryError || '自定义 API 请求失败',
            durationMs: Date.now() - startTime,
            usedFallback: true,
            resolvedModel: targetModel,
            routeLabel,
        };
    } finally {
        cleanup();
    }
}

/**
 * Calls a structured subagent via:
 * - Branch A (`custom:<id>`): direct fetch to user's custom OpenAI-compatible API with 3-tier compatibility fallback
 *   (tools -> json_object without reasoning_effort -> plain JSON prompt)
 * - Branch B (`inherit`): ST selected Connection Profile or ChatCompletionService with full reverse-proxy passthrough
 *   and optional `modelOverride`
 * - Branch C (ST Connection Profile ID): ST ConnectionManagerRequestService with optional `modelOverride`
 *   and safe fallback dropping `reasoning_effort`.
 * Always returns `resolvedModel` and `routeLabel` regardless of success or failure.
 */
export async function callStructuredSubagent({
    profileChoice = 'inherit',
    modelOverride = '',
    messages,
    maxTokens = 2048,
    reasoningEffort = '',
    timeoutMs = 35000,
    signal,
    toolName = 'submit_brief',
    toolDescription = 'Submit the structured backstage brief.',
    toolSchema = { type: 'object', properties: {}, required: [] },
    fallbackJsonSchemaName,
    singleAttempt = false,
}) {
    const startTime = Date.now();
    const choice = String(profileChoice || 'inherit').trim();
    const safeMaxTokens = Math.max(128, Math.floor(Number(maxTokens) || 2048));
    const cleanModelOverride = String(modelOverride ?? '').trim();
    const cleanEffort = String(reasoningEffort ?? '').trim();
    const { routeLabel, resolvedModel } = _resolveRouteMeta(choice, cleanModelOverride);

    // Branch A: Direct custom OpenAI-compatible API.
    if (choice.startsWith('custom:')) {
        return await _callCustomApiStructured({
            singleAttempt,
            apiId: choice.slice('custom:'.length).trim(),
            modelOverride: cleanModelOverride,
            messages,
            safeMaxTokens,
            reasoningEffort: cleanEffort,
            timeoutMs,
            signal,
            toolName,
            toolDescription,
            toolSchema,
            startTime,
            routeLabel,
        });
    }

    // Branch B & C: SillyTavern native connection pathways.
    const ctx = getContext();
    if (!ctx) {
        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: '未检测到酒馆运行环境',
            durationMs: 0,
            usedFallback: false,
            resolvedModel,
            routeLabel,
        };
    }

    const profileId = resolveProfileId(choice);
    const matchedProfile = profileId
        ? getAvailableConnectionProfiles().find((p) => p.id === profileId) || null
        : null;
    const baseModelOverride = _buildStModelOverridePayload(cleanModelOverride, matchedProfile);
    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);

    try {
        const primaryOverride = {
            ...baseModelOverride,
            tools: [
                {
                    type: 'function',
                    function: {
                        name: toolName,
                        description: toolDescription,
                        parameters: toolSchema,
                    },
                },
            ],
            tool_choice: 'required',
        };
        if (cleanEffort) {
            primaryOverride.reasoning_effort = cleanEffort;
        }

        let primaryError = null;
        try {
            const resp = await _dispatchStRequest(
                ctx,
                profileId,
                messages,
                safeMaxTokens,
                mergedSignal,
                primaryOverride,
                cleanModelOverride,
            );
            const parsed = _parseStructuredResponse(resp, toolName);
            if (parsed.ok || parsed.refused) {
                return {
                    ...parsed,
                    durationMs: Date.now() - startTime,
                    usedFallback: false,
                    resolvedModel,
                    routeLabel,
                };
            }
            primaryError = parsed.error || 'primary_unparsed';
        } catch (err) {
            if (mergedSignal.aborted) {
                return {
                    ok: false,
                    data: null,
                    rawText: '',
                    refused: false,
                    error: isTimedOut() ? '请求超时' : 'aborted',
                    durationMs: Date.now() - startTime,
                    usedFallback: false,
                    resolvedModel,
                    routeLabel,
                };
            }
            primaryError = String(err?.message || err || 'primary_error');
        }

        // Do not retry on auth, rate-limit/quota errors, or aborts.
        if (singleAttempt || mergedSignal.aborted || NON_RETRYABLE_ERROR_RE.test(String(primaryError || ''))) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: primaryError,
                durationMs: Date.now() - startTime,
                usedFallback: false,
                resolvedModel,
                routeLabel,
            };
        }

        // Fallback 1: ST's `json_schema` field WITHOUT `reasoning_effort` (maximum compatibility).
        const fallbackOverride = {
            ...baseModelOverride,
            json_schema: {
                name: fallbackJsonSchemaName || toolName,
                strict: true,
                value: toolSchema,
            },
        };
        const fallbackMessages = _buildJsonFallbackMessages(messages, toolSchema);

        let fallback1Error = null;
        try {
            const fbResp = await _dispatchStRequest(
                ctx,
                profileId,
                fallbackMessages,
                safeMaxTokens,
                mergedSignal,
                fallbackOverride,
                cleanModelOverride,
            );
            const fbParsed = _parseStructuredResponse(fbResp, toolName);
            if (fbParsed.ok || fbParsed.refused) {
                return {
                    ...fbParsed,
                    durationMs: Date.now() - startTime,
                    usedFallback: true,
                    resolvedModel,
                    routeLabel,
                };
            }
            fallback1Error = fbParsed.error || 'fallback_unparsed';
        } catch (fbErr) {
            if (mergedSignal.aborted) {
                return {
                    ok: false,
                    data: null,
                    rawText: '',
                    refused: false,
                    error: isTimedOut() ? '请求超时' : 'aborted',
                    durationMs: Date.now() - startTime,
                    usedFallback: true,
                    resolvedModel,
                    routeLabel,
                };
            }
            fallback1Error = String(fbErr?.message || fbErr || primaryError);
        }

        if (
            mergedSignal.aborted ||
            NON_RETRYABLE_ERROR_RE.test(String(fallback1Error || '')) ||
            !BAD_REQUEST_ERROR_RE.test(String(fallback1Error || ''))
        ) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: fallback1Error || primaryError,
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel,
                routeLabel,
            };
        }

        // Fallback 2: plain JSON prompt without tools, json_schema, or reasoning_effort.
        try {
            const plainResp = await _dispatchStRequest(
                ctx,
                profileId,
                fallbackMessages,
                safeMaxTokens,
                mergedSignal,
                { ...baseModelOverride },
                cleanModelOverride,
            );
            const plainParsed = _parseStructuredResponse(plainResp, toolName);
            return {
                ...plainParsed,
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel,
                routeLabel,
            };
        } catch (plainErr) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: mergedSignal.aborted
                    ? (isTimedOut() ? '请求超时' : 'aborted')
                    : String(plainErr?.message || plainErr || fallback1Error || primaryError),
                durationMs: Date.now() - startTime,
                usedFallback: true,
                resolvedModel,
                routeLabel,
            };
        }
    } finally {
        cleanup();
    }
}
