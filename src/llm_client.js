import { getContext } from './state.js';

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
 * @param {string} profileChoice
 * @returns {string | null}
 */
export function resolveProfileId(profileChoice) {
    const ctx = getContext();
    const choice = String(profileChoice || 'inherit').trim();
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

    const rawContent =
        typeof message.content === 'string'
            ? message.content
            : typeof resp?.content === 'string'
                ? resp.content
                : '';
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

async function _dispatchRequest(ctx, profileId, messages, safeMaxTokens, signal, overridePayload) {
    if (profileId && typeof ctx?.ConnectionManagerRequestService?.sendRequest === 'function') {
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
            overridePayload,
        );
    }

    if (typeof ctx?.ChatCompletionService?.processRequest === 'function') {
        const oai = ctx.chatCompletionSettings || {};
        const activeModel =
            typeof ctx.getChatCompletionModel === 'function'
                ? ctx.getChatCompletionModel()
                : oai.custom_model || oai.openai_model || '';
        const reqData = {
            chat_completion_source: oai.chat_completion_source || 'custom',
            model: activeModel,
            messages,
            max_tokens: safeMaxTokens,
            stream: false,
            ...overridePayload,
        };
        if (oai.custom_url) {
            reqData.custom_url = oai.custom_url;
        }
        return await ctx.ChatCompletionService.processRequest(
            reqData,
            { extractData: false },
            true,
            signal,
        );
    }

    throw new Error('No SillyTavern ChatCompletion/ConnectionManager request service available');
}

/**
 * Calls a structured subagent via ST's ConnectionManagerRequestService (fallback ChatCompletionService)
 * using primary 1-tool `tool_choice: "required"` (bypassing vertex2openai compose_reply, console prefill,
 * and safety_score HTML) with automatic 1-shot fallback to ST's `json_schema` field.
 */
export async function callStructuredSubagent({
    profileChoice = 'inherit',
    messages,
    maxTokens = 2048,
    reasoningEffort = 'low',
    timeoutMs = 35000,
    signal,
    toolName = 'submit_brief',
    toolDescription = 'Submit the structured backstage brief.',
    toolSchema = { type: 'object', properties: {}, required: [] },
    fallbackJsonSchemaName,
}) {
    const startTime = Date.now();
    const ctx = getContext();
    if (!ctx) {
        return {
            ok: false,
            data: null,
            rawText: '',
            refused: false,
            error: 'missing_st_context',
            durationMs: 0,
            usedFallback: false,
        };
    }

    const safeMaxTokens = Math.max(2048, Math.floor(Number(maxTokens) || 2048));
    const profileId = resolveProfileId(profileChoice);
    const { signal: mergedSignal, isTimedOut, cleanup } = _createCombinedSignal(signal, timeoutMs);

    try {
        const primaryOverride = {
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
        if (reasoningEffort) {
            primaryOverride.reasoning_effort = reasoningEffort;
        }

        let primaryError = null;
        try {
            const resp = await _dispatchRequest(
                ctx,
                profileId,
                messages,
                safeMaxTokens,
                mergedSignal,
                primaryOverride,
            );
            const parsed = _parseStructuredResponse(resp, toolName);
            if (parsed.ok || parsed.refused) {
                return {
                    ...parsed,
                    durationMs: Date.now() - startTime,
                    usedFallback: false,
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
                    error: isTimedOut() ? 'timeout' : 'aborted',
                    durationMs: Date.now() - startTime,
                    usedFallback: false,
                };
            }
            primaryError = String(err?.message || err || 'primary_error');
        }

        // Do not retry on rate-limit/quota errors or aborts.
        if (mergedSignal.aborted || /\b(?:429|503)\b|rate.?limit|quota|resource_exhausted/i.test(primaryError)) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: primaryError,
                durationMs: Date.now() - startTime,
                usedFallback: false,
            };
        }

        // Automatic 1-shot fallback to ST's verified `json_schema` field.
        const fallbackOverride = {
            json_schema: {
                name: fallbackJsonSchemaName || toolName,
                strict: true,
                value: toolSchema,
            },
        };
        if (reasoningEffort) {
            fallbackOverride.reasoning_effort = reasoningEffort;
        }

        const fallbackMessages = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
        fallbackMessages.push({
            role: 'user',
            content: 'Return ONLY a single valid JSON object matching the required schema with no markdown commentary.',
        });

        try {
            const fbResp = await _dispatchRequest(
                ctx,
                profileId,
                fallbackMessages,
                safeMaxTokens,
                mergedSignal,
                fallbackOverride,
            );
            const fbParsed = _parseStructuredResponse(fbResp, toolName);
            return {
                ...fbParsed,
                durationMs: Date.now() - startTime,
                usedFallback: true,
            };
        } catch (fbErr) {
            return {
                ok: false,
                data: null,
                rawText: '',
                refused: false,
                error: mergedSignal.aborted
                    ? (isTimedOut() ? 'timeout' : 'aborted')
                    : String(fbErr?.message || fbErr || primaryError),
                durationMs: Date.now() - startTime,
                usedFallback: true,
            };
        }
    } finally {
        cleanup();
    }
}
