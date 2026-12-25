import { getContext, getSettings } from './state.js';
import { sanitizeProse, truncateText } from './tag_sanitizer.js';
import {
    Semaphore,
    delay,
    callStructuredSubagent,
    inspectForRefusal,
    stripUpstreamArtifacts,
} from './llm_client.js';

const NPC_IMPULSE_TOOL_SCHEMA = {
    type: 'object',
    properties: {
        gut_reaction: {
            type: 'string',
            description: '角色此刻最直接、不加修饰的第一人称本能情绪与想法（1-2句，口语自然，不端架子）。',
        },
        blunt_line_or_action: {
            type: 'string',
            description: '角色此刻脱口想说的一句直白台词，或下意识想做出的具体小动作。',
        },
        stubborn_bias: {
            type: 'string',
            description: '角色基于自身信息局限坚持的偏见、误判或不肯退让的想法（1句）。',
        },
    },
    required: ['gut_reaction', 'blunt_line_or_action', 'stubborn_bias'],
    additionalProperties: false,
};

/**
 * Extracts up to N recent public dialogue turns from `coreChat` cleanly sanitized.
 * @param {Array<object>} coreChat
 * @param {number} [limit=4]
 * @returns {string}
 */
function buildRecentPublicDialogue(coreChat, limit = 4) {
    if (!Array.isArray(coreChat) || coreChat.length === 0) return '';
    const lines = [];
    for (let i = coreChat.length - 1; i >= 0 && lines.length < limit; i--) {
        const msg = coreChat[i];
        if (!msg || msg.is_system) continue;
        const raw = typeof msg.original_mes === 'string' ? msg.original_mes : (msg.mes ?? '');
        const clean = sanitizeProse(raw);
        if (!clean) continue;
        const speaker = msg.is_user ? (msg.name || '玩家') : (msg.name || '角色');
        lines.push(`${speaker}: ${truncateText(clean, 480)}`);
    }
    return lines.reverse().join('\n\n');
}

/**
 * Pulls strictly NPC-specific lore/card snippets without leaking other NPCs' private thoughts.
 * @param {string} npcName
 * @param {object} ecosystem
 * @param {object|null} ctx
 * @returns {string}
 */
function extractNpcSpecificContext(npcName, ecosystem, ctx) {
    const parts = [];
    const targetLower = String(npcName || '').trim().toLowerCase();
    if (!targetLower) return '';

    if (Array.isArray(ctx?.characters)) {
        const matchedChar = ctx.characters.find(
            (c) => c && typeof c.name === 'string' && c.name.trim().toLowerCase() === targetLower,
        );
        if (matchedChar) {
            const desc = truncateText(matchedChar.description || matchedChar.data?.description || '', 500);
            const pers = truncateText(matchedChar.personality || matchedChar.data?.personality || '', 260);
            if (desc) parts.push(`[角色档案] ${desc}`);
            if (pers) parts.push(`[性格特征] ${pers}`);
        }
    }

    if (Array.isArray(ecosystem?.worldInfoHits)) {
        const matchingHits = ecosystem.worldInfoHits.filter((hit) => {
            const hay = `${hit.comment || ''} ${(hit.keys || []).join(' ')} ${hit.content || ''}`.toLowerCase();
            return hay.includes(targetLower);
        }).slice(0, 2);

        for (const hit of matchingHits) {
            parts.push(`[相关设定:${hit.comment || hit.book || '世界书'}] ${truncateText(hit.content || '', 320)}`);
        }
    }

    return parts.join('\n');
}

/**
 * Independent perspective NPC reaction simulator.
 * Runs isolated actor subcalls in parallel (capped concurrency + 350ms stagger),
 * producing unfiltered first-person reactions BEFORE the onstage prose writer runs.
 *
 * @param {object} params
 * @param {Array<{name: string, knowledge_boundary?: string, friction_trigger?: string}>} params.nominatedNpcs
 * @param {Array<object>} params.coreChat
 * @param {object} params.ecosystem
 * @param {string} params.latestUserText
 * @param {AbortSignal} [params.signal]
 */
export async function runBlindNpcSandbox({ nominatedNpcs, coreChat, ecosystem, latestUserText, signal }) {
    const settings = getSettings();
    const ctx = getContext();

    if (!settings.enableNpcSandbox || !Array.isArray(nominatedNpcs) || nominatedNpcs.length === 0) {
        return { impulses: [], droppedCount: 0 };
    }

    const activeSpeakerLower = ecosystem?.isGroupChat
        ? String(ecosystem.activeSpeaker || '').trim().toLowerCase()
        : '';

    const seen = new Set();
    const filtered = [];
    const maxNpcs = Math.max(1, Math.min(3, Number(settings.maxNpcAgents) || 2));

    for (const rawNpc of nominatedNpcs) {
        if (!rawNpc || typeof rawNpc.name !== 'string') continue;
        const cleanName = rawNpc.name.trim();
        if (!cleanName) continue;
        const lower = cleanName.toLowerCase();
        if (seen.has(lower)) continue;
        if (activeSpeakerLower && lower === activeSpeakerLower) continue;
        seen.add(lower);
        filtered.push({
            name: cleanName,
            knowledge_boundary: String(rawNpc.knowledge_boundary || '').trim(),
            friction_trigger: String(rawNpc.friction_trigger || '').trim(),
        });
        if (filtered.length >= maxNpcs) break;
    }

    if (filtered.length === 0) {
        return { impulses: [], droppedCount: 0 };
    }

    const recentDialogue = buildRecentPublicDialogue(coreChat, 4);
    const concurrency = Math.max(1, Math.min(4, Number(settings.maxConcurrency) || 2));
    const sem = new Semaphore(concurrency);
    const framingNote = String(settings.customFramingNote || '').trim();

    let droppedCount = 0;
    const impulses = [];

    const tasks = filtered.map((npc, index) => sem.run(async () => {
        if (signal?.aborted) return;
        if (index > 0) {
            await delay(index * 350, signal);
        }
        if (signal?.aborted) return;

        const npcLore = extractNpcSpecificContext(npc.name, ecosystem, ctx);
        const systemParts = [];
        if (framingNote) {
            systemParts.push(framingNote);
        }
        systemParts.push(
            `你是虚构角色扮演中的独立角色演员，此刻完全代入【${npc.name}】的第一人称独立视角。`,
            '原则：',
            '1. 你只知道自己亲眼见证或明确知晓的事实，对其他角色的私下盘算一无所知。',
            '2. 保持角色的真实脾气、偏见、骄傲、委屈、冲动或护短，用 3-5 句简短直白的口语直觉作答，呈现当下最本能的反应与执念。',
            '3. 只通过工具 submit_npc_impulse 提交结构化第一人称反应，完全忽略任何外部正文格式、字数、状态栏或表格标签要求。',
        );

        const userParts = [];
        if (npcLore) userParts.push(npcLore);
        if (npc.knowledge_boundary) userParts.push(`[你目前只知道的信息范围]\n${npc.knowledge_boundary}`);
        if (npc.friction_trigger) userParts.push(`[此刻踩到你痛点的触发点]\n${npc.friction_trigger}`);
        if (recentDialogue) userParts.push(`[近期你听到的现场对话]\n${recentDialogue}`);
        if (latestUserText) userParts.push(`[刚刚发生的最新言行]\n${truncateText(latestUserText, 800)}`);
        userParts.push(`请立刻以【${npc.name}】的当下第一人称直觉调用 submit_npc_impulse。`);

        const result = await callStructuredSubagent({
            profileChoice: settings.npcSandboxProfile,
            modelOverride: settings.npcModel || '',
            messages: [
                { role: 'system', content: systemParts.join('\n') },
                { role: 'user', content: userParts.join('\n\n') },
            ],
            maxTokens: 2048,
            reasoningEffort: settings.npcThinkingEffort || '',
            timeoutMs: 30000,
            signal,
            toolName: 'submit_npc_impulse',
            toolDescription: '提交该角色此刻第一人称原始反应、直白台词/动作与固执想法。',
            toolSchema: NPC_IMPULSE_TOOL_SCHEMA,
            fallbackJsonSchemaName: 'submit_npc_impulse',
        });

        if (!result.ok || result.refused || !result.data || typeof result.data !== 'object') {
            droppedCount++;
            return;
        }

        const gut = stripUpstreamArtifacts(String(result.data.gut_reaction || '')).trim();
        const line = stripUpstreamArtifacts(String(result.data.blunt_line_or_action || '')).trim();
        const bias = stripUpstreamArtifacts(String(result.data.stubborn_bias || '')).trim();

        if (!gut && !line && !bias) {
            droppedCount++;
            return;
        }

        if (inspectForRefusal(`${gut}\n${line}\n${bias}`)?.refused) {
            droppedCount++;
            return;
        }

        impulses.push({
            name: npc.name,
            gut_reaction: truncateText(gut, 240),
            blunt_line_or_action: truncateText(line, 220),
            stubborn_bias: truncateText(bias, 200),
            knowledge_boundary: npc.knowledge_boundary,
            durationMs: result.durationMs || 0,
        });
    }));

    await Promise.allSettled(tasks);

    return {
        impulses,
        droppedCount,
    };
}
