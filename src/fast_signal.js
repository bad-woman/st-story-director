import { parallelUntil, routeWarning, deadlineMs, signalLimit, wrapNotes } from './prewrite.js';
import { getSettings } from './state.js';
import { sanitizeProse, truncateText } from './tag_sanitizer.js';
import {
    callStructuredSubagent,
    describeRouteLabel,
    inspectForRefusal,
    stripUpstreamArtifacts,
} from './llm_client.js';

const CONTINUITY_SCHEMA = {
    type: 'object',
    properties: {
        scene_anchor: { type: 'string', description: '用一句话说明当前场景正在发生的核心事实。' },
        continuity_facts: { type: 'array', items: { type: 'string' }, description: '0-3条高置信度的既成事实、承诺、伤势、物品或位置变化。' },
        open_threads: { type: 'array', items: { type: 'string' }, description: '0-2条仍然悬而未决、值得主笔留意的剧情线。' },
        causal_pressure: { type: 'string', description: '下一步最自然的因果压力或局势后果，1句。' },
    },
    required: ['scene_anchor', 'continuity_facts', 'open_threads', 'causal_pressure'],
    additionalProperties: false,
};

const CHARACTER_SCHEMA = {
    type: 'object',
    properties: {
        character_signals: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    impulse: { type: 'string', description: '此角色此刻最直接的本能反应或行动倾向。' },
                    friction: { type: 'string', description: '角色不愿退让的立场、误判或信息边界。' },
                },
                required: ['name', 'impulse', 'friction'],
                additionalProperties: false,
            },
            description: '0-3名最相关角色的短促信号，不写正文。',
        },
        scene_focus: { type: 'string', description: '本轮最值得落地的一个关系张力或现场焦点。' },
        concrete_anchor: { type: 'string', description: '一个适合自然落地的具体动作、物件、声音或环境变化。' },
    },
    required: ['character_signals', 'scene_focus', 'concrete_anchor'],
    additionalProperties: false,
};

function buildRecentContext(coreChat, latestUserText, ecosystem, maxPerFloor = 1800) {
    const sliceForSignal = (raw) => {
        const text = sanitizeProse(raw);
        const limit = Math.max(600, Number(maxPerFloor) || 1800);
        if (text.length <= limit) return text;
        // The opening carries scene identity; the tail carries the current state.
        const head = Math.min(320, Math.floor(limit * 0.22));
        const tail = Math.max(280, limit - head - 32);
        return `${text.slice(0, head)}\n…[长楼中段省略]…\n${text.slice(-tail)}`;
    };
    const latestUserClean = sanitizeProse(latestUserText || '');
    const lines = [];
    if (Array.isArray(coreChat)) {
        for (let i = coreChat.length - 1; i >= 0 && lines.length < 5; i--) {
            const msg = coreChat[i];
            if (!msg || msg.is_system) continue;
            const text = sliceForSignal(msg.original_mes ?? msg.mes ?? '');
            if (!text) continue;
            // The latest user input is sent in its own higher-priority section below.
            if (msg.is_user && latestUserClean && sanitizeProse(msg.original_mes ?? msg.mes ?? '') === latestUserClean) {
                continue;
            }
            const speaker = msg.is_user ? (msg.name || '玩家') : (msg.name || '角色');
            lines.push(`${speaker}: ${text}`);
        }
    }
    const parts = [];
    if (latestUserText) parts.push(`[玩家最新输入]\n${sliceForSignal(latestUserText)}`);
    if (ecosystem?.ledgerFacts?.length) parts.push(`[可核对的旧楼事实]\n${ecosystem.ledgerFacts.join('；').slice(0, 440)}`);
    if (lines.length) parts.push(`[最近现场（只取尾部，不把长正文整篇交给快讯模型）]\n${lines.reverse().join('\n\n')}`);
    if (ecosystem?.dbTableText) parts.push(`[记忆表事实]\n${truncateText(ecosystem.dbTableText, 650)}`);
    if (ecosystem?.mvuText) parts.push(`[当前变量]\n${truncateText(ecosystem.mvuText, 500)}`);
    if (Array.isArray(ecosystem?.worldInfoHits) && ecosystem.worldInfoHits.length) {
        parts.push(`[相关世界书候选]\n${ecosystem.worldInfoHits.slice(0, 4).map((x) => `- ${x.comment || x.book || '条目'}：${truncateText(x.content || '', 220)}`).join('\n')}`);
    }
    return parts.join('\n\n');
}

function cleanString(value, maxLen) {
    const text = stripUpstreamArtifacts(String(value || '')).trim();
    if (!text || inspectForRefusal(text)?.refused) return '';
    return truncateText(text, maxLen);
}

function cleanList(value, maxItems, maxLen) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
        const text = cleanString(item, maxLen);
        if (text) out.push(text);
        if (out.length >= maxItems) break;
    }
    return out;
}

function normalizeContinuity(data) {
    return {
        scene_anchor: cleanString(data?.scene_anchor, 180),
        continuity_facts: cleanList(data?.continuity_facts, 3, 160),
        open_threads: cleanList(data?.open_threads, 2, 160),
        causal_pressure: cleanString(data?.causal_pressure, 180),
    };
}

function normalizeCharacter(data) {
    const signals = [];
    if (Array.isArray(data?.character_signals)) {
        for (const item of data.character_signals) {
            const name = cleanString(item?.name, 40);
            const impulse = cleanString(item?.impulse, 160);
            const friction = cleanString(item?.friction, 140);
            if (!name || (!impulse && !friction)) continue;
            signals.push({ name, impulse, friction });
            if (signals.length >= 3) break;
        }
    }
    return {
        character_signals: signals,
        scene_focus: cleanString(data?.scene_focus, 180),
        concrete_anchor: cleanString(data?.concrete_anchor, 160),
    };
}

function makeMessages(kind, context, framingNote) {
    const common = [
        framingNote,
        '你是互动小说写作前的快速信号分析器，不是正文作者。',
        '只输出结构化短讯：事实、因果压力、角色立场或具体落点。不要写文学正文、完整对白、段落草稿或改写建议。',
        '主笔模型拥有最终判断权；只报告高置信度信息，遇到不确定内容留空，不要替主笔决定文风、字数或结局。',
    ].filter(Boolean);
    const instruction = kind === 'continuity'
        ? '专注连续性、设定事实、未决线索和下一步因果压力。优先保护专名、承诺、伤势、物品、位置与已发生后果。'
        : '专注角色当下本能、信息边界、关系摩擦，以及一个能让现场落地的具体动作/物件/声音。';
    return [
        { role: 'system', content: [...common, instruction].join('\n') },
        { role: 'user', content: `${context}\n\n请调用指定工具提交极短快讯。` },
    ];
}

async function runOne(kind, { profile, model, messages, signal }) {
    const isContinuity = kind === 'continuity';
    const result = await callStructuredSubagent({
        profileChoice: profile,
        modelOverride: model,
        messages,
        maxTokens: 512,
        singleAttempt: true,
        reasoningEffort: '',
        timeoutMs: 14000,
        signal,
        toolName: isContinuity ? 'submit_continuity_signal' : 'submit_character_signal',
        toolDescription: isContinuity ? '提交连续性和因果快讯。' : '提交角色立场和现场落点快讯。',
        toolSchema: isContinuity ? CONTINUITY_SCHEMA : CHARACTER_SCHEMA,
        fallbackJsonSchemaName: isContinuity ? 'continuity_signal' : 'character_signal',
    });
    if (!result.ok || result.refused || !result.data || typeof result.data !== 'object') {
        return {
            ok: false,
            kind,
            error: result.refused ? '模型拒答' : '短调用失败或结构无效',
            routeLabel: result.routeLabel,
            resolvedModel: result.resolvedModel,
            durationMs: result.durationMs || 0,
        };
    }
    return {
        ok: true,
        kind,
        data: isContinuity ? normalizeContinuity(result.data) : normalizeCharacter(result.data),
        routeLabel: result.routeLabel,
        resolvedModel: result.resolvedModel,
        durationMs: result.durationMs || 0,
    };
}

/**
 * Runs two small, independent prepasses in parallel. They never draft or revise prose;
 * their only output is a compact signal block consumed once by the heavy onstage writer.
 */
export async function runFastSignal({ coreChat, ecosystem, latestUserText, signal, settings = getSettings(),
    single = false, deadlineAt = Date.now() + deadlineMs(settings) }) {
    const framing = String(settings.customFramingNote || '').trim();
    const context = buildRecentContext(coreChat, latestUserText, ecosystem, settings.fastSignalMaxContextChars);
    const warnings = [], tasks = [], labels = [];
    function add(kind, profile, model) {
        const reason = routeWarning(profile, model);
        if (reason) { warnings.push(`${kind === 'continuity' ? '连续性' : '角色'}：${reason}`); return; }
        labels.push(describeRouteLabel(profile, model));
        tasks.push(local => runOne(kind, { profile, model, messages: makeMessages(kind, context, framing), signal: local }));
    }
    if (settings.enableRole1Director && !ecosystem?.shouldYieldDirector) add('continuity', settings.directorProfile, settings.directorModel);
    if (settings.enableRole1Director && ecosystem?.shouldYieldDirector) warnings.push('已有分步推演，连续性顾问让位');
    if (!single && settings.enableNpcSandbox) add('character', settings.npcSandboxProfile, settings.npcModel);
    const {results, errors, ...stats} = await parallelUntil(tasks, deadlineAt, signal);
    const usable = results.filter(r => r.ok);
    return { ...stats, skipped: !stats.requestedCount, reason: stats.timedOut ? 'deadline_partial' : null,
        completedCount: usable.length, errors: warnings.concat(errors, results.filter(r => !r.ok).map(r => r.error)),
        continuity: usable.find(r => r.kind === 'continuity')?.data || null,
        character: usable.find(r => r.kind === 'character')?.data || null,
        routeLabel: labels.join(' + ') || '本地', resolvedModel: usable.map(r => r.resolvedModel).join(' + ') };
}

export function normalizeFastSignalTrace(result, settings = getSettings()) {
    return {
        skipped: Boolean(result?.skipped),
        reason: result?.reason || null,
        durationMs: Number(result?.durationMs) || 0,
        completedCount: Number(result?.completedCount) || 0,
        requestedCount: Number(result?.requestedCount) || 0,
        errors: Array.isArray(result?.errors) ? result.errors : [],
        timedOut: Boolean(result?.timedOut),
        routeLabel: result?.routeLabel || describeRouteLabel(settings.directorProfile, settings.directorModel),
        resolvedModel: result?.resolvedModel || '',
        continuity: result?.continuity || null,
        character: result?.character || null,
    };
}

export function assembleFastSignalBrief(result, maxChars = 1200) {
    if (!result || result.skipped) return '';
    const sections = [];
    const c = result.continuity;
    if (c) {
        const rows = [];
        if (c.scene_anchor) rows.push(`- 场景锚点：${c.scene_anchor}`);
        if (c.continuity_facts?.length) rows.push(`- 已知事实：${c.continuity_facts.join('；')}`);
        if (c.open_threads?.length) rows.push(`- 未决线索：${c.open_threads.join('；')}`);
        if (c.causal_pressure) rows.push(`- 因果压力：${c.causal_pressure}`);
        if (rows.length) sections.push(`[连续性快讯]\n${rows.join('\n')}`);
    }
    const ch = result.character;
    if (ch) {
        const rows = [];
        for (const item of ch.character_signals || []) {
            rows.push(`- ${item.name}：本能=${item.impulse || '未明'}；立场/边界=${item.friction || '未明'}`);
        }
        if (ch.scene_focus) rows.push(`- 关系焦点：${ch.scene_focus}`);
        if (ch.concrete_anchor) rows.push(`- 具体落点：${ch.concrete_anchor}`);
        if (rows.length) sections.push(`[角色与现场快讯]\n${rows.join('\n')}`);
    }
    if (!sections.length) return '';
    const header = '可选参考；以角色卡、现场、预设及玩家权限为准。';
    return wrapNotes([header, ...sections.flatMap(x => x.split('\n').slice(1))], signalLimit({fastSignalMaxChars: maxChars}));
}
