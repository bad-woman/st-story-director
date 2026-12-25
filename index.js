import {
    EXT_KEY,
    EXT_PROMPT_KEY,
    EXT_DISPLAY_NAME,
    ALLOWED_INTERCEPT_TYPES,
} from './src/constants.js';
import { sanitizeProse } from './src/tag_sanitizer.js';
import {
    getContext,
    getSettings,
    getChatStore,
    saveChatStore,
    isEffectiveEnabled,
    recordCadenceBeat,
    incrementTurnCounter,
    consumeMainOverride,
    clearMainOverride,
    setPendingTrace,
    consumePendingTrace,
    getLastTrace,
    pushTraceHistory,
    armPendingBrief,
    consumePendingBrief,
    createRunAbortController,
    abortActiveRun,
} from './src/state.js';
import { describeRouteLabel, getCurrentTavernModelName } from './src/llm_client.js';
import { detectEcosystem, harvestEcosystemSnapshot } from './src/ecosystem_bridge.js';
import { analyzeCadence } from './src/cadence_telemetry.js';
import { applyContextDetox } from './src/context_detox.js';
import { runBlindNpcSandbox } from './src/npc_sandbox.js';
import {
    runDirectorBrain,
    assembleFinalBrief,
    prepareOnstageOverride,
} from './src/director_brain.js';
import {
    cancelBookkeeperRun,
    schedulePostTurnBookkeeping,
    runManualBackfill,
} from './src/bookkeeper_queue.js';
import {
    initUi,
    setDryTestRunner,
    syncSettingsToDom,
    refreshEcosystemBadges,
    renderRunLogs,
    showLiveStatusBanner,
    updateLiveStatusBanner,
    hideLiveStatusBanner,
    showReviewPopup,
    renderTraceCardOnMessage,
} from './src/ui.js';

let isRunning = false;
let eventsRegistered = false;

/**
 * Clears the temporary per-turn Story Director prompt injection.
 */
export function clearEphemeralBrief() {
    const ctx = getContext();
    try {
        ctx?.setExtensionPrompt?.(EXT_PROMPT_KEY, '', 1, 1, false, 1);
    } catch {
        // Ignore cleanup errors during early startup or shutdown.
    }
}

/**
 * Extracts text from either OpenAI-format (`content` string or parts array) or ST-format (`mes`) messages.
 * @param {any} msg
 * @returns {string}
 */
function extractChatMessageText(msg) {
    if (!msg || typeof msg !== 'object') return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
        return msg.content
            .map((part) => (typeof part === 'string' ? part : (part?.text || '')))
            .join('\n');
    }
    if (typeof msg.mes === 'string') return msg.mes;
    return '';
}

/**
 * Finds the most recent non-empty user message text from `coreChat`.
 * @param {Array<object>} coreChat
 * @returns {string}
 */
function extractLatestUserText(coreChat) {
    if (!Array.isArray(coreChat)) return '';
    for (let i = coreChat.length - 1; i >= 0; i--) {
        const msg = coreChat[i];
        if (!msg || !msg.is_user || msg.is_system) continue;
        const raw = typeof msg.original_mes === 'string' ? msg.original_mes : (msg.mes ?? '');
        const clean = sanitizeProse(raw);
        if (clean) return clean;
    }
    return '';
}

/**
 * Safely normalizes Step 1 director result into trace shape.
 * @param {any} director
 * @param {Record<string, any>} settings
 */
function normalizeDirectorTrace(director, settings) {
    return {
        skipped: Boolean(director?.skipped),
        reason: director?.reason || null,
        durationMs: Number(director?.durationMs) || 0,
        refused: Boolean(director?.refused),
        error: director?.error || null,
        routeLabel: director?.routeLabel || describeRouteLabel(settings.directorProfile, settings.directorModel),
        resolvedModel: director?.resolvedModel || '',
        plan: director?.plan || null,
    };
}

/**
 * Safely normalizes Step 2 NPC result into trace shape.
 * @param {any} npcResult
 * @param {Record<string, any>} settings
 */
function normalizeNpcTrace(npcResult, settings) {
    return {
        skipped: Boolean(npcResult?.skipped),
        reason: npcResult?.reason || null,
        impulses: Array.isArray(npcResult?.impulses) ? npcResult.impulses : [],
        droppedCount: Number(npcResult?.droppedCount) || 0,
        durationMs: Number(npcResult?.durationMs) || 0,
        routeLabel: npcResult?.routeLabel || describeRouteLabel(settings.npcSandboxProfile, settings.npcModel),
        resolvedModel: npcResult?.resolvedModel || '',
        errors: Array.isArray(npcResult?.errors) ? npcResult.errors : [],
        targetNames: Array.isArray(npcResult?.targetNames) ? npcResult.targetNames : [],
        source: npcResult?.source || 'none',
    };
}

/**
 * Runs a read-only dry test of the pre-write pipeline (Step 1 Director + Step 2 NPC + Cadence + Brief assembly)
 * without sending any chat message or mutating `ctx.chat`. Persists result to `trace_history` as `type: 'dry_test'`.
 *
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<object>}
 */
export async function runPipelineDryTest(onProgress) {
    const startTs = Date.now();
    const ctx = getContext();
    const settings = getSettings();

    // Build a shallow read-only clone so ctx.chat is NEVER mutated.
    const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const chatCopy = rawChat.map((m) => (m && typeof m === 'object' ? { ...m } : m));
    const latestUserText = extractLatestUserText(chatCopy)
        || '（试跑预览：请结合当前角色设定、世界书与现场对话，推演接下来的剧情方向与角色反应）';

    onProgress?.('正在读取当前对话、世界书与节奏状态...');
    const ecosystem = await harvestEcosystemSnapshot(chatCopy, latestUserText);

    const cadence = settings.enableCadenceTelemetry
        ? analyzeCadence(chatCopy, settings.cadenceWindow)
        : null;

    let director = {
        skipped: true,
        reason: 'disabled',
        plan: null,
        durationMs: 0,
        refused: false,
        error: null,
        routeLabel: describeRouteLabel(settings.directorProfile, settings.directorModel),
        resolvedModel: '',
    };

    if (settings.enableRole1Director && !ecosystem.shouldYieldDirector) {
        onProgress?.('第 1 步：正在运行导演定大纲与查设定...');
        director = await runDirectorBrain({
            coreChat: chatCopy,
            ecosystem,
            cadence,
            latestUserText,
        });
    } else if (ecosystem.shouldYieldDirector) {
        director = {
            ...director,
            reason: 'yielded_to_stepped_thinking',
        };
    }

    const nominatedNpcs = Array.isArray(director?.plan?.blind_npcs) ? director.plan.blind_npcs : [];
    const shouldRunNpc = Boolean(settings.enableNpcSandbox)
        && (nominatedNpcs.length > 0 || settings.npcMode !== 'director_only');

    let npcResult = {
        skipped: true,
        reason: !settings.enableNpcSandbox ? 'disabled' : 'no_director_nomination',
        impulses: [],
        droppedCount: 0,
        durationMs: 0,
        routeLabel: describeRouteLabel(settings.npcSandboxProfile, settings.npcModel),
        resolvedModel: '',
        errors: [],
        targetNames: [],
        source: 'none',
    };

    if (shouldRunNpc) {
        const npcNames = nominatedNpcs.map((n) => n.name).filter(Boolean).join('、');
        onProgress?.(
            npcNames
                ? `第 2 步：正在演练角色独立反应（${npcNames}）...`
                : '第 2 步：正在自动识别角色并演练独立反应...',
        );
        npcResult = await runBlindNpcSandbox({
            nominatedNpcs,
            coreChat: chatCopy,
            ecosystem,
            latestUserText,
        });
    }

    const brief = assembleFinalBrief({
        plan: director?.plan || null,
        npcResult,
        cadence,
        ecosystem,
    });

    const trace = {
        ts: Date.now(),
        type: 'dry_test',
        totalDurationMs: Date.now() - startTs,
        detox: { active: false, swappedCount: 0, reusedQvinkCount: 0, missCount: 0 },
        cadence: cadence ? {
            analyzedCount: cadence.analyzedCount,
            densityLevel: cadence.densityLevel,
            positiveDirectives: cadence.positiveDirectives,
            summaryLine: cadence.summaryLine,
        } : null,
        director: normalizeDirectorTrace(director, settings),
        npc: normalizeNpcTrace(npcResult, settings),
        onstageOverride: null,
        mainModelLabel: getCurrentTavernModelName(),
        briefChars: brief.length,
        briefText: brief,
        injectionVerified: false,
        injectionMethod: 'dry_test_only',
    };

    pushTraceHistory(trace, 5);
    await saveChatStore();
    renderRunLogs();
    return trace;
}

/**
 * Main SillyTavern `generate_interceptor` entry (`loading_order: 50`).
 * Never throws and never blocks normal RP generation if a subcall fails or times out.
 *
 * @param {Array<object>} coreChat
 * @param {number} contextSize
 * @param {(immediately?: boolean) => void} abort
 * @param {string} [type]
 */
export async function storyDirectorIntercept(coreChat, contextSize, abort, type) {
    cancelBookkeeperRun('foreground_turn');
    clearEphemeralBrief();
    consumePendingBrief();
    clearMainOverride();

    if (isRunning) return;
    if (!isEffectiveEnabled()) return;

    const normType = String(type ?? '').trim().toLowerCase();
    if (normType === 'quiet' || normType === 'impersonate') {
        return;
    }

    if (normType === 'continue') {
        try {
            const eco = detectEcosystem();
            const settings = getSettings();
            const ecoWithYield = {
                ...eco,
                shouldYieldDetox: Boolean(eco.amily2?.present && settings.autoYieldAmily2Detox),
            };
            applyContextDetox(coreChat, ecoWithYield, true);
        } catch (err) {
            console.warn(`[${EXT_DISPLAY_NAME}] continue summary swap skipped:`, err);
        }
        return;
    }

    if (!ALLOWED_INTERCEPT_TYPES.has(normType)) {
        return;
    }

    isRunning = true;
    const startTs = Date.now();
    const ctx = getContext();
    const settings = getSettings();
    const runController = createRunAbortController();
    const { signal } = runController;

    try {
        const latestUserText = extractLatestUserText(coreChat);
        showLiveStatusBanner(`${EXT_DISPLAY_NAME} · 正在检查前情与节奏...`, () => {
            abortActiveRun('user_banner_skip');
        });

        const ecosystem = await harvestEcosystemSnapshot(coreChat, latestUserText);
        if (signal.aborted) return;

        const detox = applyContextDetox(coreChat, ecosystem, false);

        const cadenceSource = Array.isArray(ctx?.chat) && ctx.chat.length > 0 ? ctx.chat : coreChat;
        const cadence = settings.enableCadenceTelemetry
            ? analyzeCadence(cadenceSource, settings.cadenceWindow)
            : null;

        if (cadence && cadence.analyzedCount > 0) {
            recordCadenceBeat({
                ts: Date.now(),
                densityLevel: cadence.densityLevel,
                ending: cadence.endingShapes[cadence.endingShapes.length - 1] || 'hard_cut',
                directives: cadence.positiveDirectives.length,
            });
        }

        let director = {
            skipped: true,
            reason: 'disabled',
            plan: null,
            durationMs: 0,
            refused: false,
            error: null,
            routeLabel: describeRouteLabel(settings.directorProfile, settings.directorModel),
            resolvedModel: '',
        };
        if (settings.enableRole1Director && !ecosystem.shouldYieldDirector && !signal.aborted) {
            updateLiveStatusBanner(`${EXT_DISPLAY_NAME} · 第 1 步：正在核对世界书和定大纲...`);
            director = await runDirectorBrain({
                coreChat,
                ecosystem,
                cadence,
                latestUserText,
                signal,
            });
        } else if (ecosystem.shouldYieldDirector) {
            director = {
                ...director,
                reason: 'yielded_to_stepped_thinking',
            };
        }

        const nominatedNpcs = Array.isArray(director?.plan?.blind_npcs) ? director.plan.blind_npcs : [];
        const shouldRunNpc = !signal.aborted
            && Boolean(settings.enableNpcSandbox)
            && (nominatedNpcs.length > 0 || settings.npcMode !== 'director_only');

        let npcResult = {
            skipped: true,
            reason: !settings.enableNpcSandbox ? 'disabled' : 'no_director_nomination',
            impulses: [],
            droppedCount: 0,
            durationMs: 0,
            routeLabel: describeRouteLabel(settings.npcSandboxProfile, settings.npcModel),
            resolvedModel: '',
            errors: [],
            targetNames: [],
            source: 'none',
        };
        if (shouldRunNpc) {
            const npcNames = nominatedNpcs.map((n) => n.name).filter(Boolean).join('、');
            updateLiveStatusBanner(
                npcNames
                    ? `${EXT_DISPLAY_NAME} · 第 2 步：正在演练角色反应（${npcNames}）...`
                    : `${EXT_DISPLAY_NAME} · 第 2 步：正在演练角色独立反应...`,
            );
            npcResult = await runBlindNpcSandbox({
                nominatedNpcs,
                coreChat,
                ecosystem,
                latestUserText,
                signal,
            });
        }

        if (signal.aborted) {
            clearEphemeralBrief();
            consumePendingBrief();
            clearMainOverride();
            return;
        }

        let brief = assembleFinalBrief({
            plan: director?.plan || null,
            npcResult,
            cadence,
            ecosystem,
        });

        const trace = {
            ts: Date.now(),
            type: normType || 'normal',
            totalDurationMs: Date.now() - startTs,
            detox,
            cadence: cadence ? {
                analyzedCount: cadence.analyzedCount,
                densityLevel: cadence.densityLevel,
                positiveDirectives: cadence.positiveDirectives,
                summaryLine: cadence.summaryLine,
            } : null,
            director: normalizeDirectorTrace(director, settings),
            npc: normalizeNpcTrace(npcResult, settings),
            onstageOverride: null,
            mainModelLabel: getCurrentTavernModelName(),
            briefChars: brief.length,
            briefText: brief,
            injectionVerified: false,
            injectionMethod: brief ? 'pending' : 'none',
        };

        if (settings.reviewBeforeWrite && brief) {
            hideLiveStatusBanner();
            brief = await showReviewPopup(brief, trace);
            trace.briefChars = brief.length;
            trace.briefText = brief;
            if (!brief) {
                trace.injectionMethod = 'none';
            }
        }

        // Double-insurance injection:
        // 1) Direct coreChat splice when compat mode enabled or setExtensionPrompt unavailable (ONLY on outbound copy).
        // 2) Standard setExtensionPrompt + armed fallback verified & spliced in CHAT_COMPLETION_PROMPT_READY.
        if (brief) {
            const canDirectCoreChat = Array.isArray(coreChat) && coreChat !== ctx?.chat;
            const useDirectCoreChat = Boolean(settings.directCoreChatInject)
                || typeof ctx?.setExtensionPrompt !== 'function';

            if (useDirectCoreChat && canDirectCoreChat) {
                let insertIdx = coreChat.length;
                for (let i = coreChat.length - 1; i >= 0; i--) {
                    if (coreChat[i]?.is_user && !coreChat[i]?.is_system) {
                        insertIdx = i;
                        break;
                    }
                }
                coreChat.splice(insertIdx, 0, {
                    is_user: true,
                    is_system: false,
                    name: '剧情导演备忘',
                    mes: brief,
                    extra: {},
                });
                trace.injectionVerified = true;
                trace.injectionMethod = 'core_chat_direct';
                consumePendingBrief();
            } else {
                ctx?.setExtensionPrompt?.(EXT_PROMPT_KEY, brief, 1, 1, false, 1);
                armPendingBrief(brief);
                trace.injectionVerified = false;
                trace.injectionMethod = 'pending';
            }
        }

        const onstageOverride = prepareOnstageOverride();
        trace.onstageOverride = onstageOverride;
        trace.totalDurationMs = Date.now() - startTs;

        incrementTurnCounter();
        setPendingTrace(trace);
    } catch (err) {
        console.warn(`[${EXT_DISPLAY_NAME}] interceptor degraded cleanly:`, err);
        clearEphemeralBrief();
        consumePendingBrief();
        clearMainOverride();
    } finally {
        isRunning = false;
        hideLiveStatusBanner();
    }
}

globalThis.storyDirectorIntercept = storyDirectorIntercept;

/**
 * Verifies that `<story_director_notes>` actually made it into the outgoing prompt messages.
 * If missing (e.g. preset or ST fork ignored extensionPrompts), splices it safely before the last user message.
 * Immediately clears ephemeral extension prompt afterward.
 *
 * @param {object} eventData
 */
export function handlePromptReady(eventData) {
    if (eventData?.dryRun) return;

    const armed = consumePendingBrief();
    const activeTrace = getLastTrace();

    if (armed && Array.isArray(eventData?.chat)) {
        const alreadyInjected = eventData.chat.some((msg) =>
            extractChatMessageText(msg).includes('<story_director_notes>'),
        );

        if (alreadyInjected) {
            if (activeTrace && activeTrace.type !== 'dry_test') {
                activeTrace.injectionVerified = true;
                activeTrace.injectionMethod = 'extension_prompt';
            }
        } else {
            let insertIdx = eventData.chat.length;
            for (let i = eventData.chat.length - 1; i >= 0; i--) {
                if (eventData.chat[i]?.role === 'user') {
                    insertIdx = i;
                    break;
                }
            }
            eventData.chat.splice(insertIdx, 0, { role: 'user', content: armed });
            if (activeTrace && activeTrace.type !== 'dry_test') {
                activeTrace.injectionVerified = true;
                activeTrace.injectionMethod = 'prompt_ready_splice';
            }
        }
    }

    clearEphemeralBrief();
}

/**
 * Applies the one-turn onstage model / reasoning_effort tweak on the single outgoing request.
 * Never mutates global `oai_settings` or ST UI dropdowns.
 * @param {object} generateData
 */
export function handleSettingsReady(generateData) {
    const ov = consumeMainOverride();
    if (!ov || !generateData || typeof generateData !== 'object') return;

    if (ov.model) {
        generateData.model = ov.model;
        if (Object.prototype.hasOwnProperty.call(generateData, 'custom_model')) {
            generateData.custom_model = ov.model;
        }
    }
    if (ov.reasoningEffort) {
        generateData.reasoning_effort = ov.reasoningEffort;
    }
}

/**
 * Preempts background bookkeeping whenever any foreground generation starts.
 */
export function handleGenerationStarted() {
    cancelBookkeeperRun('generation_started');
}

/**
 * Aborts active orchestrator calls and cleans up all temporary state when user clicks Stop.
 */
export function handleGenerationStopped() {
    abortActiveRun('user_stopped');
    clearEphemeralBrief();
    consumePendingBrief();
    clearMainOverride();
    hideLiveStatusBanner();
}

/**
 * Persists the pending turn trace into `trace_history` and onto the latest AI message's `extra[EXT_KEY]`.
 */
export function handleGenerationEnded() {
    clearEphemeralBrief();
    consumePendingBrief();
    clearMainOverride();

    const trace = consumePendingTrace();
    if (!trace) return;

    if (trace.briefChars > 0 && !trace.injectionVerified) {
        trace.injectionMethod = 'unverified_suggest_compat';
    }

    pushTraceHistory(trace, 5);

    const ctx = getContext();
    const chat = ctx?.chat;
    if (Array.isArray(chat) && chat.length > 0) {
        let lastAiIdx = -1;
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
                lastAiIdx = i;
                break;
            }
        }
        if (lastAiIdx >= 0) {
            const msg = chat[lastAiIdx];
            if (!msg.extra || typeof msg.extra !== 'object') {
                msg.extra = {};
            }
            msg.extra[EXT_KEY] = trace;

            const swipeId = msg.swipe_id;
            if (typeof swipeId === 'number' && Array.isArray(msg.swipe_info) && msg.swipe_info[swipeId]) {
                if (!msg.swipe_info[swipeId].extra || typeof msg.swipe_info[swipeId].extra !== 'object') {
                    msg.swipe_info[swipeId].extra = {};
                }
                msg.swipe_info[swipeId].extra[EXT_KEY] = structuredClone(trace);
            }

            ctx?.saveChat?.();
            renderTraceCardOnMessage(lastAiIdx, trace);
        }
    }

    void saveChatStore();
    renderRunLogs();
}

/**
 * Renders trace card on newly rendered AI message and schedules background summary queue.
 * @param {number} mesId
 */
export function handleMessageRendered(mesId) {
    const ctx = getContext();
    const msg = Array.isArray(ctx?.chat) ? ctx.chat[mesId] : null;
    if (msg) {
        const swipeId = msg.swipe_id;
        const trace = (typeof swipeId === 'number' && msg.swipe_info?.[swipeId]?.extra?.[EXT_KEY])
            || msg.extra?.[EXT_KEY]
            || null;
        if (trace) {
            renderTraceCardOnMessage(mesId, trace);
        }
    }
    schedulePostTurnBookkeeping('message_rendered');
}

/**
 * Refreshes trace card on swipe switch and schedules background summary queue.
 * @param {number} mesId
 */
export function handleMessageSwiped(mesId) {
    const ctx = getContext();
    const msg = Array.isArray(ctx?.chat) ? ctx.chat[mesId] : null;
    if (msg) {
        const swipeId = msg.swipe_id;
        const trace = (typeof swipeId === 'number' && msg.swipe_info?.[swipeId]?.extra?.[EXT_KEY])
            || msg.extra?.[EXT_KEY]
            || null;
        if (trace) {
            renderTraceCardOnMessage(mesId, trace);
        }
    }
    schedulePostTurnBookkeeping('message_swiped');
}

/**
 * Cleans up transient state and refreshes UI/badges when switching chats.
 */
export function handleChatChanged() {
    cancelBookkeeperRun('chat_changed', true);
    consumePendingTrace();
    consumePendingBrief();
    clearEphemeralBrief();
    clearMainOverride();
    hideLiveStatusBanner();
    syncSettingsToDom();
    refreshEcosystemBadges();

    const ctx = getContext();
    if (Array.isArray(ctx?.chat)) {
        const start = Math.max(0, ctx.chat.length - 20);
        for (let i = start; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (!msg) continue;
            const swipeId = msg.swipe_id;
            const trace = (typeof swipeId === 'number' && msg.swipe_info?.[swipeId]?.extra?.[EXT_KEY])
                || msg.extra?.[EXT_KEY]
                || null;
            if (trace) {
                renderTraceCardOnMessage(i, trace);
            }
        }
    }
}

/**
 * Registers SillyTavern lifecycle event listeners idempotently.
 */
export function registerEventHandlers() {
    if (eventsRegistered) return;
    const ctx = getContext();
    const es = ctx?.eventSource;
    const et = ctx?.eventTypes || ctx?.event_types;
    if (!es || !et) return;

    es.on(et.CHAT_COMPLETION_PROMPT_READY, handlePromptReady);
    es.on(et.CHAT_COMPLETION_SETTINGS_READY, handleSettingsReady);
    es.on(et.GENERATION_STARTED, handleGenerationStarted);
    es.on(et.GENERATION_STOPPED, handleGenerationStopped);
    es.on(et.GENERATION_ENDED, handleGenerationEnded);
    es.on(et.CHARACTER_MESSAGE_RENDERED, handleMessageRendered);
    es.on(et.MESSAGE_SWIPED, handleMessageSwiped);
    es.on(et.CHAT_CHANGED, handleChatChanged);

    if (et.CONNECTION_PROFILE_LOADED) es.on(et.CONNECTION_PROFILE_LOADED, syncSettingsToDom);
    if (et.CONNECTION_PROFILE_UPDATED) es.on(et.CONNECTION_PROFILE_UPDATED, syncSettingsToDom);
    if (et.CONNECTION_PROFILE_CREATED) es.on(et.CONNECTION_PROFILE_CREATED, syncSettingsToDom);
    if (et.CONNECTION_PROFILE_DELETED) es.on(et.CONNECTION_PROFILE_DELETED, syncSettingsToDom);

    eventsRegistered = true;
}

/**
 * Formats the latest turn summary cleanly for `/sd status`.
 * @param {object|null} last
 * @returns {string}
 */
function formatLastTurnStatus(last) {
    if (!last) return '暂无上一轮记录';
    if (last.director?.refused) return '上轮导演被模型拒答';
    if (last.director?.error) return `上轮导演失败（${last.director.error}）`;
    const parts = [];
    if (last.director?.plan?.action === 'write_now') {
        parts.push('导演:直接开写');
    } else if (last.director?.plan?.action === 'brief') {
        parts.push('导演:已给建议');
    }
    if (last.npc?.impulses?.length) {
        parts.push(`角色:${last.npc.impulses.map((x) => x.name).join('/')}`);
    }
    if (last.injectionVerified) {
        parts.push('已确认送达主笔');
    } else if (last.briefChars > 0 && last.type !== 'dry_test') {
        parts.push('未确认送达主笔');
    }
    return parts.length > 0 ? `上轮(${parts.join('，')})` : '上轮已运行';
}

/**
 * Registers `/sd` Slash Command and optional quick chat action button.
 */
function registerCommandsAndActions() {
    const ctx = getContext();
    if (!ctx) return;

    try {
        const parser = ctx.SlashCommandParser;
        const SlashCommand = ctx.SlashCommand;
        const SlashCommandArgument = ctx.SlashCommandArgument;
        const ARGUMENT_TYPE = ctx.ARGUMENT_TYPE;

        if (parser?.addCommandObject && SlashCommand?.fromProps) {
            parser.addCommandObject(SlashCommand.fromProps({
                name: 'sd',
                helpString: '剧情导演助手快捷命令：/sd on（开启）| off（关闭）| status（状态）| backfill（整理旧楼）| clear（清空缓存）',
                unnamedArgumentList: SlashCommandArgument?.fromProps ? [
                    SlashCommandArgument.fromProps({
                        description: '子命令：on / off / status / backfill / clear',
                        typeList: [ARGUMENT_TYPE?.STRING ?? 'string'],
                        isRequired: false,
                        defaultValue: 'status',
                    }),
                ] : [],
                callback: async (_named, unnamed) => {
                    const sub = String(unnamed || 'status').trim().toLowerCase();
                    const store = getChatStore();

                    if (sub === 'on') {
                        store.chat_enabled = true;
                        await saveChatStore();
                        syncSettingsToDom();
                        return `[${EXT_DISPLAY_NAME}] 当前聊天已开启。`;
                    }
                    if (sub === 'off') {
                        store.chat_enabled = false;
                        await saveChatStore();
                        syncSettingsToDom();
                        return `[${EXT_DISPLAY_NAME}] 当前聊天已关闭。`;
                    }
                    if (sub === 'clear' || sub === 'clear-cache' || sub === 'clear-detox') {
                        store.detox_by_hash = {};
                        await saveChatStore();
                        syncSettingsToDom();
                        return `[${EXT_DISPLAY_NAME}] 已清空当前聊天的旧楼整理缓存（原聊天记录不受影响）。`;
                    }
                    if (sub === 'backfill') {
                        const res = await runManualBackfill();
                        syncSettingsToDom();
                        const saved = res?.done ?? 0;
                        if (res?.error) {
                            return `[${EXT_DISPLAY_NAME}] 整理旧楼失败：${res.error}`;
                        }
                        if (res?.rateLimited) {
                            return `[${EXT_DISPLAY_NAME}] 接口触发限流，已暂停整理（已完成 ${saved} 条），请稍后再试。`;
                        }
                        return `[${EXT_DISPLAY_NAME}] 旧楼整理完成（新增 ${saved} 条事件笔记）。`;
                    }

                    const active = isEffectiveEnabled();
                    const cacheLen = Object.keys(store.detox_by_hash || {}).length;
                    const last = getLastTrace();
                    return `[${EXT_DISPLAY_NAME}] 状态：${active ? '已开启' : '已关闭'} | 已整理旧楼：${cacheLen} 条 | ${formatLastTurnStatus(last)}`;
                },
            }));
        }
    } catch (err) {
        console.warn(`[${EXT_DISPLAY_NAME}] slash command registration skipped:`, err);
    }

    try {
        if (typeof ctx.actions?.register === 'function') {
            ctx.actions.register({
                id: `${EXT_KEY}_quick_toggle`,
                title: `开关${EXT_DISPLAY_NAME}（当前聊天）`,
                icon: 'fa-solid fa-clapperboard',
                placement: 'wand',
                callback: () => {
                    const store = getChatStore();
                    const next = !isEffectiveEnabled();
                    store.chat_enabled = next;
                    void saveChatStore();
                    syncSettingsToDom();
                    globalThis.toastr?.info?.(
                        next ? `当前聊天已开启${EXT_DISPLAY_NAME}` : `当前聊天已关闭${EXT_DISPLAY_NAME}`,
                        EXT_DISPLAY_NAME,
                    );
                },
            });
        }
    } catch {
        // Optional newer ST actions API; ignore on older builds.
    }
}

setDryTestRunner(runPipelineDryTest);

/**
 * Initializes the Story Director SillyTavern extension cleanly.
 */
export async function initExtension() {
    getSettings();
    setDryTestRunner(runPipelineDryTest);
    registerEventHandlers();
    registerCommandsAndActions();
    try {
        await initUi({ onRunDryTest: runPipelineDryTest });
    } catch (err) {
        console.warn(`[${EXT_DISPLAY_NAME}] UI init skipped:`, err);
    }
}

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(async () => {
        await initExtension();
    });
}
