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
    createRunAbortController,
    abortActiveRun,
} from './src/state.js';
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
    syncSettingsToDom,
    refreshEcosystemBadges,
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

        let director = { skipped: true, reason: 'disabled', plan: null, durationMs: 0, refused: false, error: null };
        if (settings.enableRole1Director && !ecosystem.shouldYieldDirector && !signal.aborted) {
            updateLiveStatusBanner(`${EXT_DISPLAY_NAME} · 正在核对世界书和设定...`);
            director = await runDirectorBrain({
                coreChat,
                ecosystem,
                cadence,
                latestUserText,
                signal,
            });
        } else if (ecosystem.shouldYieldDirector) {
            director = { skipped: true, reason: 'yielded_to_stepped_thinking', plan: null, durationMs: 0, refused: false, error: null };
        }

        let npcResult = { impulses: [], droppedCount: 0 };
        const nominatedNpcs = director?.plan?.blind_npcs;
        if (!signal.aborted && Array.isArray(nominatedNpcs) && nominatedNpcs.length > 0 && settings.enableNpcSandbox) {
            const npcNames = nominatedNpcs.map((n) => n.name).filter(Boolean).join('、');
            updateLiveStatusBanner(`${EXT_DISPLAY_NAME} · 正在模拟配角反应（${npcNames}）...`);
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
            detox,
            cadence: cadence ? {
                analyzedCount: cadence.analyzedCount,
                densityLevel: cadence.densityLevel,
                positiveDirectives: cadence.positiveDirectives,
                summaryLine: cadence.summaryLine,
            } : null,
            director: {
                skipped: Boolean(director?.skipped),
                reason: director?.reason || null,
                durationMs: director?.durationMs || 0,
                refused: Boolean(director?.refused),
                error: director?.error || null,
                plan: director?.plan || null,
            },
            npc: npcResult,
            onstageOverride: null,
            briefChars: brief.length,
        };

        if (settings.reviewBeforeWrite && brief) {
            hideLiveStatusBanner();
            brief = await showReviewPopup(brief, trace);
            trace.briefChars = brief.length;
        }

        if (brief) {
            ctx?.setExtensionPrompt?.(EXT_PROMPT_KEY, brief, 1, 1, false, 1);
        }

        const onstageOverride = prepareOnstageOverride();
        trace.onstageOverride = onstageOverride;

        incrementTurnCounter();
        setPendingTrace(trace);
    } catch (err) {
        console.warn(`[${EXT_DISPLAY_NAME}] interceptor degraded cleanly:`, err);
        clearEphemeralBrief();
        clearMainOverride();
    } finally {
        isRunning = false;
        hideLiveStatusBanner();
    }
}

globalThis.storyDirectorIntercept = storyDirectorIntercept;

/**
 * Wipes temporary suggestion immediately once SillyTavern finishes assembling the real prompt.
 * @param {object} eventData
 */
export function handlePromptReady(eventData) {
    if (!eventData?.dryRun) {
        clearEphemeralBrief();
    }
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
    clearMainOverride();
    hideLiveStatusBanner();
}

/**
 * Persists the pending turn trace onto the latest AI message's `extra[EXT_KEY]` (and active swipe).
 */
export function handleGenerationEnded() {
    clearEphemeralBrief();
    clearMainOverride();

    const trace = consumePendingTrace();
    if (!trace) return;

    const ctx = getContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) return;

    let lastAiIdx = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
            lastAiIdx = i;
            break;
        }
    }
    if (lastAiIdx < 0) return;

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
    if (last.director?.refused) return '上轮剧情策划被模型拒答';
    if (last.director?.error) return `上轮剧情策划失败（${last.director.error}）`;
    if (last.director?.plan?.action === 'write_now') return '上轮剧情策划：直接开写';
    if (last.director?.plan?.action === 'brief') return '上轮剧情策划：已给出剧情建议';
    return '上轮已运行';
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
                    saveChatStore();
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

/**
 * Initializes the Story Director SillyTavern extension cleanly.
 */
export async function initExtension() {
    getSettings();
    registerEventHandlers();
    registerCommandsAndActions();
    try {
        await initUi();
    } catch (err) {
        console.warn(`[${EXT_DISPLAY_NAME}] UI init skipped:`, err);
    }
}

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(async () => {
        await initExtension();
    });
}
