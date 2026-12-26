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
    peekPendingBrief,
    createRunAbortController,
    abortActiveRun,
} from './src/state.js';
import { describeRouteLabel, getCurrentTavernModelName } from './src/llm_client.js';
import { detectEcosystem, harvestEcosystemSnapshot, clearWorldInfoCache } from './src/ecosystem_bridge.js';
import { analyzeCadence } from './src/cadence_telemetry.js';
import { applyContextDetox } from './src/context_detox.js';
import {
    runFastSignal,
    assembleFastSignalBrief,
    normalizeFastSignalTrace,
} from './src/fast_signal.js';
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
    retrieveLedgerFacts,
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

import { runStage } from './src/stage.js';
import { auditRhythm } from './src/rhythm.js';
import { inputBudget, fits, placeNotes } from './src/placement.js';
import { deadlineMs, signalLimit } from './src/prewrite.js';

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

let serial = 0, foreground = null, outgoing = null;
let eventsRegistered = false, macroRegistered = false;

export function clearEphemeralBrief() {
    try { getContext()?.setExtensionPrompt?.(EXT_PROMPT_KEY, '', 1, 1, false, 0); } catch { /* early startup */ }
}
function chatKey(ctx) {
    return JSON.stringify([ctx?.groupId, ctx?.groupId == null ? ctx?.characterId : null, ctx?.getCurrentChatId?.() ?? ctx?.chatId]);
}
function here(run) {
    const ctx = getContext();
    return Boolean(run && run.id === serial && run.chat === ctx?.chat && run.chatId === chatKey(ctx) && !run.signal.aborted);
}
function live(run) { return foreground === run && here(run); }
function resetRun(reason) {
    serial++;
    foreground = outgoing = null;
    abortActiveRun(reason);
    consumePendingBrief();
    consumePendingTrace();
    clearMainOverride();
    clearEphemeralBrief();
    hideLiveStatusBanner();
}
function startRun(dry) {
    const ctx = getContext();
    const { signal } = createRunAbortController();
    return foreground = { id: ++serial, signal, dry, chat: ctx?.chat, chatId: chatKey(ctx), started: Date.now() };
}
function lastPlayer(chat) {
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m?.is_user && !m.is_system && (m.original_mes ?? m.mes ?? '').trim()) return m;
    }
    return null;
}

// One orchestration path. No DB/lore reads and no legacy NPC/director calls in stage mode.
export async function collectPrewriteSignals(coreChat, run, settings, onProgress) {
    const ctx = getContext();
    const stageMode = settings.fastSignalMode === 'stage';
    const fast = settings.fastSignalMode === 'fast_signal';
    const user = lastPlayer(coreChat);
    const input = user?.original_mes ?? user?.mes ?? '';
    const latestUserText = sanitizeProse(input);
    const signal = run.signal, deadlineAt = run.started + deadlineMs(settings);
    let detox = { active: false, swappedCount: 0, reusedQvinkCount: 0, missCount: 0 };
    let brief = '', stage = null, fastSignal = null, cadence = null;
    let director = { skipped: true, reason: 'disabled' }, npc = { skipped: true, reason: 'disabled' };
    if (stageMode) {
        onProgress?.('本地检查节奏，并按各自可见内容分席试演…');
        const raw = lastPlayer(ctx?.chat || []);
        // Never treat an extension's artificial user message as a player's public speech.
        const text = raw && [raw.mes, raw.original_mes].includes(input) ? latestUserText : '';
        ({brief, stage} = await runStage({ settings, store: getChatStore(), coreChat,
            player: ctx?.name1, latestUserText: text, signal, deadlineAt }));
    } else {
        onProgress?.('读取现场与世界书…');
        const ecosystem = await harvestEcosystemSnapshot(coreChat, latestUserText, { signal, deadlineAt });
        if (!live(run)) return null;
        if (settings.enableCadenceTelemetry) cadence = analyzeCadence(coreChat, settings.cadenceWindow);
        if (!run.dry && settings.enableContextDetox) detox = applyContextDetox(coreChat, ecosystem, false);
        const args = {coreChat, latestUserText, cadence, ecosystem, signal, deadlineAt, settings};
        if (fast) {
            onProgress?.('并行读取短讯…');
            if (settings.enableAsyncBookkeeper) ecosystem.ledgerFacts = retrieveLedgerFacts(coreChat, latestUserText, 4);
            fastSignal = normalizeFastSignalTrace(await runFastSignal(args), settings);
            brief = assembleFastSignalBrief(fastSignal, signalLimit(settings));
        } else {
            if (settings.enableRole1Director && !ecosystem.shouldYieldDirector) director = await runDirectorBrain(args);
            else if (ecosystem.shouldYieldDirector) director.reason = 'yielded_to_stepped_thinking';
            if (!live(run)) return null;
            const nominatedNpcs = director?.plan?.blind_npcs || [];
            if (settings.enableNpcSandbox && (nominatedNpcs.length || settings.npcMode !== 'director_only')) {
                onProgress?.('传统模式：独立角色演练…');
                npc = await runBlindNpcSandbox({ ...args, nominatedNpcs });
            }
            if (!live(run)) return null;
            brief = assembleFinalBrief({ plan: director?.plan || null, npcResult: npc, cadence, ecosystem });
        }
    }
    if (!live(run)) return null;
    return {
        ts: Date.now(), runId: run.id, type: run.dry ? 'dry_test' : run.type,
        totalDurationMs: Date.now() - run.started, detox, cadence, stage, fastSignal,
        director: normalizeDirectorTrace(director, settings), npc: normalizeNpcTrace(npc, settings),
        onstageOverride: null, mainModelLabel: getCurrentTavernModelName(), briefChars: brief.length,
        briefText: brief, injectionVerified: false, injectionMethod: run.dry ? 'dry_test_only' : brief ? 'pending' : 'none',
    };
}

export async function runPipelineDryTest(onProgress) {
    if (foreground || outgoing) throw new Error('已有写前流程或正文正在运行');
    const run = startRun(true);
    try {
        const copy = (run.chat || []).map(m => m && { ...m });
        const trace = await collectPrewriteSignals(copy, run, { ...getSettings() }, onProgress);
        if (!live(run) || !trace) throw new Error('试跑已取消');
        pushTraceHistory(trace, 5);
        await saveChatStore();
        if (live(run)) renderRunLogs();
        return trace;
    } finally {
        if (foreground === run) foreground = null;
    }
}

export async function storyDirectorIntercept(coreChat, contextSize, abort, type) {
    const kind = String(type || '').trim().toLowerCase();
    if (!Array.isArray(coreChat) || (!ALLOWED_INTERCEPT_TYPES.has(kind) && kind !== 'continue')) return;
    if (live(foreground) && !foreground.dry) return;
    resetRun('next_generation');
    if (!isEffectiveEnabled()) return;
    cancelBookkeeperRun('foreground_turn');
    const settings = { ...getSettings() }, stage = settings.fastSignalMode === 'stage';
    if (kind === 'continue') {
        if (!stage && settings.enableContextDetox) {
            try {
                const eco = detectEcosystem();
                applyContextDetox(coreChat, { ...eco, shouldYieldDetox: eco.amily2?.present && settings.autoYieldAmily2Detox }, true);
            } catch { /* continue the original text */ }
        }
        return;
    }
    const ctx = getContext();
    const run = startRun(false);
    run.type = kind || 'normal';
    const last = run.chat?.[run.chat.length - 1];
    run.original = { length: run.chat?.length, last, text: last?.mes, swipe: last?.swipe_id };
    try {
        showLiveStatusBanner(`${EXT_DISPLAY_NAME} · 写前检查`, () => { if (live(run)) resetRun('skip'); });
        const trace = await collectPrewriteSignals(coreChat, run, settings, updateLiveStatusBanner);
        if (!trace || !live(run) || !isEffectiveEnabled()) return;
        let brief = trace.briefText;
        if (settings.reviewBeforeWrite && brief) {
            hideLiveStatusBanner();
            brief = String(await showReviewPopup(brief, trace) || '').trim();
            if (!live(run) || !isEffectiveEnabled()) return;
            const max = stage ? Math.min(420, signalLimit(settings)) : trace.fastSignal ? signalLimit(settings) : settings.maxBriefChars;
            if (brief.length > max) { brief = ''; trace.injectionMethod = 'review_overflow'; }
            else if (!brief) trace.injectionMethod = 'none';
            if (stage && trace.stage.rhythm?.cue && !brief.includes(trace.stage.rhythm.cue)) trace.stage.rhythm.key = '';
            trace.briefChars = brief.length;
            trace.briefText = brief;
        }
        const budget = inputBudget(ctx, contextSize);
        const strict = stage && settings.stagePlacement === 'slot';
        const user = lastPlayer(coreChat);
        const supportsReady = Boolean((ctx?.eventTypes || ctx?.event_types)?.CHAT_COMPLETION_PROMPT_READY && (!ctx?.mainApi || ctx.mainApi === 'openai'));
        // For Chat Completion, inspect the final assembled preset instead of prepending
        // a fake player message or letting a brief evict a full history turn.
        const placement = strict ? 'slot' : !stage && settings.directCoreChatInject ? 'direct' : supportsReady ? 'late' : 'extension';
        const marker = strict && macroRegistered && supportsReady
            ? `[[SD_STAGE_${Date.now()}_${run.id}_${Math.random().toString(36).slice(2, 8)}]]`
            : '';
        outgoing = { ...run, budget, trace, marker, placement, anchors: [user?.original_mes, user?.mes].filter(Boolean) };
        if (brief) {
            if (strict && !marker) trace.injectionMethod = 'slot_missing';
            else if (['direct','extension'].includes(placement) && !fits(coreChat, brief, budget)) trace.injectionMethod = 'budget_skip';
            else {
                armPendingBrief(brief);
                if (placement === 'direct' && user && coreChat !== ctx?.chat) {
                    coreChat.splice(coreChat.indexOf(user), 0, { is_user: true, is_system: false, name: '剧情导演备忘', mes: brief, extra: {} });
                } else if (placement === 'extension') ctx?.setExtensionPrompt?.(EXT_PROMPT_KEY, brief, 1, 1, false, 0);
            }
        }
        if (!stage && !trace.fastSignal) trace.onstageOverride = prepareOnstageOverride();
        if (trace.cadence?.analyzedCount) recordCadenceBeat({ ts: Date.now(), densityLevel: trace.cadence.densityLevel,
            ending: trace.cadence.endingShapes.slice(-1)[0], directives: trace.cadence.positiveDirectives.length });
        trace.totalDurationMs = Date.now() - run.started;
        incrementTurnCounter();
        setPendingTrace(trace);
    } catch (err) {
        if (foreground === run) resetRun('failed');
        console.warn(`[${EXT_DISPLAY_NAME}] 写前流程已降级`, err?.name);
    } finally {
        if (foreground === run) { foreground = null; hideLiveStatusBanner(); }
    }
}
globalThis.storyDirectorIntercept = storyDirectorIntercept;

function validOutgoing() {
    return here(outgoing) && outgoing.trace === getLastTrace() && outgoing.id === outgoing.trace.runId;
}
function currentSlot() {
    return validOutgoing() && peekPendingBrief() && outgoing.placement === 'slot' ? outgoing.marker : '';
}
function registerSlot(ctx) {
    if (macroRegistered) return;
    try {
        const description = '分席盲演：仅在当前回合的系统预设中定位可选参考';
        if (ctx?.registerMacro) ctx.registerMacro('sd_stage', currentSlot, description);
        else if (ctx?.macros?.register) ctx.macros.register('sd_stage', { handler: currentSlot, description });
        else return;
        macroRegistered = true;
    } catch { /* strict placement fails closed */ }
}
export function handlePromptReady(eventData) {
    if (eventData?.dryRun || !Array.isArray(eventData?.chat) || !validOutgoing()) return;
    const armed = peekPendingBrief();
    if (!armed) return;
    try {
        if (!placeNotes(eventData.chat, armed, outgoing)) return;
        consumePendingBrief();
        clearEphemeralBrief();
    } catch { /* unusual readonly prompt: let ST proceed */ }
}

/**
 * Applies the one-turn onstage model / reasoning_effort tweak on the single outgoing request.
 * Never mutates global `oai_settings` or ST UI dropdowns.
 * @param {object} generateData
 */
export function handleSettingsReady(generateData) {
    if (!validOutgoing() || !outgoing.trace.onstageOverride) return;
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
    resetRun('user_stopped');
}

export function handleGenerationEnded() {
    if (!validOutgoing()) return;
    const { trace, original } = outgoing;
    const ctx = getContext();
    const chat = ctx?.chat;
    outgoing = null;
    clearEphemeralBrief();
    consumePendingBrief();
    consumePendingTrace();
    clearMainOverride();
    if (trace.injectionMethod === 'pending') trace.injectionMethod = 'unverified';
    if (Array.isArray(chat) && chat.length) {
        const lastAiIdx = chat.length - 1;
        const msg = chat[lastAiIdx];
        const changed = chat.length > original.length || (chat.length === original.length &&
            (msg !== original.last || msg?.mes !== original.text || msg?.swipe_id !== original.swipe));
        if (changed && msg && !msg.is_user && !msg.is_system && msg.mes && msg.mes !== '...') {
            if (trace.stage?.rhythm) trace.stage.audit = auditRhythm(msg, trace.stage.rhythm);
            if (!msg.extra || typeof msg.extra !== 'object') {
                msg.extra = {};
            }
            msg.extra[EXT_KEY] = trace;

            const swipeId = msg.swipe_id;
            if (typeof swipeId === 'number' && Array.isArray(msg.swipe_info) && msg.swipe_info[swipeId]) {
                if (!msg.swipe_info[swipeId].extra || typeof msg.swipe_info[swipeId].extra !== 'object') {
                    msg.swipe_info[swipeId].extra = {};
                }
                msg.swipe_info[swipeId].extra[EXT_KEY] = JSON.parse(JSON.stringify(trace));
            }

            ctx?.saveChat?.();
            renderTraceCardOnMessage(lastAiIdx, trace);
        }
    }

    pushTraceHistory(trace, 5);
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
    schedulePostTurnBookkeeping('message_rendered', mesId);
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
    schedulePostTurnBookkeeping('message_swiped', mesId);
}

/**
 * Cleans up transient state and refreshes UI/badges when switching chats.
 */
export function handleChatChanged() {
    cancelBookkeeperRun('chat_changed', true);
    resetRun('chat_changed');
    clearWorldInfoCache();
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
    registerSlot(getContext());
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

    for (const key of ['WORLDINFO_UPDATED','WORLDINFO_SETTINGS_UPDATED','WORLDINFO_DELETED','WORLDINFO_FORCE_ACTIVATE']) {
        if (et[key]) es.on(et[key], clearWorldInfoCache);
    }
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
    if (last.stage) parts.push(`分席：${last.stage.completedCount}/${last.stage.requestedCount}，${last.stage.audit || last.stage.rhythm?.reason || '未评估'}`);
    if (last.director?.plan?.action === 'write_now') {
        parts.push('导演:直接开写');
    } else if (last.director?.plan?.action === 'brief') {
        parts.push('导演:已给建议');
    }
    if (last.npc?.impulses?.length) {
        parts.push(`角色:${last.npc.impulses.map((x) => x.name).join('/')}`);
    }
    if (last.injectionVerified) {
        parts.push('已在出站提示中核验');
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
