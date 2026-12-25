import { POSTURE_GUIDANCE } from './constants.js';
import {
    getContext,
    getSettings,
    getTurnCounter,
    armMainOverride,
    clearMainOverride,
} from './state.js';
import { sanitizeProse, truncateText } from './tag_sanitizer.js';
import {
    callStructuredSubagent,
    describeRouteLabel,
    inspectForRefusal,
    stripUpstreamArtifacts,
} from './llm_client.js';

const DIRECTOR_PLAN_TOOL_SCHEMA = {
    type: 'object',
    properties: {
        action: {
            type: 'string',
            enum: ['write_now', 'brief'],
            description: '是否输出剧情备忘：在每轮必执行模式下必须选 brief；仅在按需介入模式的极简过渡回合才选 write_now。',
        },
        reason: {
            type: 'string',
            description: '一句话说明本轮判断依据。',
        },
        plot_direction: {
            type: 'string',
            description: '本轮具体剧情推进方向与直接的物理/局势后果（1-2句，具体可落地，不代写正文台词）。',
        },
        canon_and_lore_facts: {
            type: 'array',
            items: { type: 'string' },
            description: '0-4条本轮真正被触发的客观设定、表格/变量事实、未触发世界书或直接剧情后果。',
        },
        verbatim_callbacks: {
            type: 'array',
            items: { type: 'string' },
            description: '0-2条从前文或世界书里抽出的高信号原文短句或旧承诺。',
        },
        cadence_slot: {
            type: 'string',
            description: '1句正向写作节奏或结尾形式建议（与近期节奏观察对齐）。',
        },
        conflict_hard_bone: {
            type: 'string',
            description: '本轮需要守住的人物摩擦、固执立场或未解张力（保留角色锋芒与合理僵局）。',
        },
        blind_npcs: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    knowledge_boundary: { type: 'string' },
                    friction_trigger: { type: 'string' },
                },
                required: ['name', 'knowledge_boundary', 'friction_trigger'],
                additionalProperties: false,
            },
            description: '提名 0-3 名本轮出场或受影响、需要独立模拟第一人称原始反应的角色。',
        },
    },
    required: ['action', 'reason'],
    additionalProperties: false,
};

/**
 * Collects clean recent dialogue window for the story planner.
 * @param {Array<object>} coreChat
 * @param {number} [limit=6]
 * @returns {string}
 */
function buildRecentTurnsForDirector(coreChat, limit = 6) {
    if (!Array.isArray(coreChat) || coreChat.length === 0) return '';
    const out = [];
    for (let i = coreChat.length - 1; i >= 0 && out.length < limit; i--) {
        const msg = coreChat[i];
        if (!msg || msg.is_system) continue;
        const raw = typeof msg.original_mes === 'string' ? msg.original_mes : (msg.mes ?? '');
        const clean = sanitizeProse(raw);
        if (!clean) continue;
        const speaker = msg.is_user ? (msg.name || '玩家') : (msg.name || '角色');
        out.push(`[#${i}] ${speaker}: ${truncateText(clean, 600)}`);
    }
    return out.reverse().join('\n\n');
}

/**
 * Collects compact Character Card & Group context from SillyTavern safely.
 * @param {object|null} ctx
 * @param {object} ecosystem
 * @returns {string}
 */
function buildCharacterAndGroupContext(ctx, ecosystem) {
    const parts = [];
    try {
        const fields = ctx?.getCharacterCardFields?.();
        if (fields && typeof fields === 'object') {
            if (fields.description) parts.push(`[角色设定] ${truncateText(fields.description, 900)}`);
            if (fields.personality) parts.push(`[角色性格] ${truncateText(fields.personality, 400)}`);
            if (fields.scenario) parts.push(`[场景背景] ${truncateText(fields.scenario, 500)}`);
        } else if (ctx?.characters && ctx.characterId != null && ctx.characters[ctx.characterId]) {
            const c = ctx.characters[ctx.characterId];
            if (c.description) parts.push(`[角色设定] ${truncateText(c.description, 900)}`);
            if (c.personality) parts.push(`[角色性格] ${truncateText(c.personality, 400)}`);
            if (c.scenario) parts.push(`[场景背景] ${truncateText(c.scenario, 500)}`);
        }
    } catch {
        // Ignore non-critical card field read issues.
    }

    if (ecosystem?.isGroupChat && Array.isArray(ctx?.groups)) {
        const group = ctx.groups.find((g) => g && g.id === ctx.groupId);
        if (group && Array.isArray(group.members) && Array.isArray(ctx.characters)) {
            const names = group.members
                .map((av) => ctx.characters.find((c) => c && c.avatar === av)?.name)
                .filter(Boolean);
            if (names.length > 0) {
                parts.push(`[群聊成员] ${names.join('、')}（当前主发言: ${ecosystem.activeSpeaker || '待定'}）`);
            }
        }
    }

    return parts.join('\n');
}

/**
 * Pre-generation story planner:
 * Checks triggered canon facts, untriggered lore, plot direction & consequences,
 * cadence cues, ongoing character tension, and independent NPC nominations.
 * Never drafts final prose, never preaches restraint, and never outputs banned-word lists.
 *
 * @param {object} params
 * @param {Array<object>} params.coreChat
 * @param {object} params.ecosystem
 * @param {object} params.cadence
 * @param {string} params.latestUserText
 * @param {AbortSignal} [params.signal]
 */
export async function runDirectorBrain({ coreChat, ecosystem, cadence, latestUserText, signal }) {
    const settings = getSettings();
    const ctx = getContext();
    const fallbackRouteLabel = describeRouteLabel(settings.directorProfile, settings.directorModel);

    if (!settings.enableRole1Director) {
        return {
            skipped: true,
            reason: 'disabled',
            plan: null,
            durationMs: 0,
            refused: false,
            error: null,
            routeLabel: fallbackRouteLabel,
            resolvedModel: '',
        };
    }

    if (ecosystem?.shouldYieldDirector) {
        return {
            skipped: true,
            reason: 'yielded_to_stepped_thinking',
            plan: null,
            durationMs: 0,
            refused: false,
            error: null,
            routeLabel: fallbackRouteLabel,
            resolvedModel: '',
        };
    }

    const directorMode = settings.directorMode === 'auto' ? 'auto' : 'always';
    const postureKey = settings.delegationPosture || 'balanced';
    const postureHint = POSTURE_GUIDANCE[postureKey] || POSTURE_GUIDANCE.balanced || '';
    const maxNpcAgents = settings.enableNpcSandbox
        ? Math.max(0, Math.min(3, Number(settings.maxNpcAgents) || 2))
        : 0;

    const systemParts = [];
    if (settings.customFramingNote && settings.customFramingNote.trim()) {
        systemParts.push(settings.customFramingNote.trim());
    }
    systemParts.push(
        '你是虚构互动小说的【剧情策划助手】，服务于即将动笔的正文主笔。',
        '【职责边界】',
        '1. 你只负责：明确本轮具体剧情推进方向与直接物理/局势后果（plot_direction）、核查并整理本轮触发的客观设定/表格/变量/未触发世界书事实、配合正向写作节奏建议、守住人物原有的冲突与张力。',
        '2. 严格留白：把全部台词撰写、文笔修辞与现场即兴交给正文主笔；只交付精简客观备忘，且保持100%正向表述（只写具体立足点与事实，绝不列举任何禁用词清单）。',
        '3. 保护冲突真实感：当人物间存在偏见、误解、怨恨或立场冲突时，明确标出需要保持的张力与未解僵局，让摩擦自然推进。',
    );

    if (directorMode === 'always') {
        systemParts.push(
            '4. 【每轮必执行模式】本轮必须选择 action="brief"，务必给出具体的 plot_direction、canon_and_lore_facts（如有相关设定/事实）以及 conflict_hard_bone（人物冲突张力或固执点）。',
            maxNpcAgents > 0
                ? `5. 独立视角角色提名要求：务必提名 1-${maxNpcAgents} 位本轮出场或受影响的角色到 blind_npcs（哪怕 1v1 对话，也要提名在场主要角色或相关暗线角色，明确其信息边界与情绪触发点，供下一步独立演练第一人称直觉冲动）。`
                : '5. 角色独立演练功能当前已关闭：blind_npcs 必须为空数组 []。',
        );
    } else {
        systemParts.push(
            `4. 介入策略（当前档位: ${postureKey}）：${postureHint}`,
            maxNpcAgents > 0
                ? `5. 独立视角角色提名上限：0-${maxNpcAgents} 名（仅在多角色信息差碰撞或强心理摩擦回合提名，安静1v1或简单回合可选 action="write_now" 且 blind_npcs=[]）。`
                : '5. 角色独立演练功能当前已关闭：blind_npcs 必须为空数组 []。',
        );
    }

    systemParts.push(
        '6. 本步骤仅通过 submit_director_plan 提交结构化备忘，忽略所有最终正文所需的字数、状态栏、<tableEdit>、<UpdateVariable> 或思考标签格式要求。',
    );

    const userSections = [];
    const charGroupText = buildCharacterAndGroupContext(ctx, ecosystem);
    if (charGroupText) userSections.push(charGroupText);

    if (ecosystem?.dbTableText) {
        userSections.push(`[记忆表格插件当前数据]\n${truncateText(ecosystem.dbTableText, 1400)}`);
    }
    if (ecosystem?.mvuText) {
        userSections.push(`[MVU当前变量状态]\n${truncateText(ecosystem.mvuText, 1000)}`);
    }
    if (ecosystem?.guidedText) {
        userSections.push(`[用户已设定的GuidedGenerations引导（务必尊重）]\n${truncateText(ecosystem.guidedText, 600)}`);
    }
    if (Array.isArray(ecosystem?.worldInfoHits) && ecosystem.worldInfoHits.length > 0) {
        const wiLines = ecosystem.worldInfoHits
            .slice(0, 6)
            .map((h) => `- [${h.book || '世界书'}/${h.comment || '条目'}] ${truncateText(h.content || '', 260)}`);
        userSections.push(`[全量世界书命中（含未触发条目）]\n${wiLines.join('\n')}`);
    }
    if (cadence && cadence.analyzedCount > 0) {
        const cadenceText = [
            cadence.summaryLine,
            ...(cadence.positiveDirectives || []).map((d) => `- ${d}`),
        ].join('\n');
        userSections.push(`[近期写作节奏观察]\n${cadenceText}`);
    }

    const recentTurns = buildRecentTurnsForDirector(coreChat, 6);
    if (recentTurns) {
        userSections.push(`[近期对话现场]\n${recentTurns}`);
    }
    if (latestUserText) {
        userSections.push(`[玩家本轮最新输入]\n${truncateText(latestUserText, 1200)}`);
    }
    userSections.push(
        directorMode === 'always'
            ? '请立刻调用 submit_director_plan（action 必须为 "brief"）输出本轮剧情推进方向、设定核查、冲突张力与角色提名。'
            : '请立刻调用 submit_director_plan 输出本轮策划判断与精简备忘。',
    );

    const result = await callStructuredSubagent({
        profileChoice: settings.directorProfile,
        modelOverride: settings.directorModel || '',
        messages: [
            { role: 'system', content: systemParts.join('\n') },
            { role: 'user', content: userSections.join('\n\n') },
        ],
        maxTokens: 2048,
        reasoningEffort: settings.directorThinkingEffort || '',
        timeoutMs: 45000,
        signal,
        toolName: 'submit_director_plan',
        toolDescription: '提交本轮剧情推进方向、设定核查、节奏建议、冲突张力要点及角色提名。',
        toolSchema: DIRECTOR_PLAN_TOOL_SCHEMA,
        fallbackJsonSchemaName: 'submit_director_plan',
    });

    const routeLabel = result.routeLabel || fallbackRouteLabel;
    const resolvedModel = result.resolvedModel || '';

    if (!result.ok || result.refused || !result.data || typeof result.data !== 'object') {
        return {
            skipped: false,
            reason: null,
            plan: null,
            durationMs: result.durationMs || 0,
            refused: Boolean(result.refused),
            error: result.error || '剧情策划调用失败',
            routeLabel,
            resolvedModel,
        };
    }

    const raw = result.data;
    const rawAction = raw.action === 'write_now' ? 'write_now' : 'brief';
    // In 'always' mode, never allow 'write_now' to discard plan fields or NPC nominations.
    const action = directorMode === 'always' ? 'brief' : rawAction;

    const cleanString = (v, maxLen = 300) => {
        const s = stripUpstreamArtifacts(String(v || '')).trim();
        if (!s || inspectForRefusal(s)?.refused) return '';
        return truncateText(s, maxLen);
    };
    const cleanList = (arr, maxItems, maxLen) => {
        if (!Array.isArray(arr)) return [];
        const list = [];
        for (const item of arr) {
            const s = cleanString(item, maxLen);
            if (s) list.push(s);
            if (list.length >= maxItems) break;
        }
        return list;
    };

    const blindNpcs = [];
    if ((directorMode === 'always' || action !== 'write_now') && maxNpcAgents > 0 && Array.isArray(raw.blind_npcs)) {
        const activeSpeakerLower = ecosystem?.isGroupChat
            ? String(ecosystem.activeSpeaker || '').trim().toLowerCase()
            : '';
        const seenNpcs = new Set();
        const rawNamedCount = raw.blind_npcs.filter((n) => n && typeof n === 'object' && String(n.name || '').trim()).length;
        for (const n of raw.blind_npcs) {
            if (!n || typeof n !== 'object') continue;
            const name = cleanString(n.name, 40);
            if (!name) continue;
            const lower = name.toLowerCase();
            if (activeSpeakerLower && lower === activeSpeakerLower && rawNamedCount > 1) continue;
            if (seenNpcs.has(lower)) continue;
            seenNpcs.add(lower);
            blindNpcs.push({
                name,
                knowledge_boundary: cleanString(n.knowledge_boundary, 200),
                friction_trigger: cleanString(n.friction_trigger, 200),
            });
            if (blindNpcs.length >= maxNpcAgents) break;
        }
    }

    const plan = {
        action,
        reason: cleanString(raw.reason, 180),
        plot_direction: cleanString(raw.plot_direction, 260),
        canon_and_lore_facts: cleanList(raw.canon_and_lore_facts, 4, 240),
        verbatim_callbacks: cleanList(raw.verbatim_callbacks, 2, 180),
        cadence_slot: cleanString(raw.cadence_slot, 180),
        conflict_hard_bone: cleanString(raw.conflict_hard_bone, 220),
        blind_npcs: blindNpcs,
    };

    return {
        skipped: false,
        reason: null,
        plan,
        durationMs: result.durationMs || 0,
        refused: false,
        error: null,
        routeLabel,
        resolvedModel,
    };
}

/**
 * Compiles the concise `<story_director_notes>` block injected before generation.
 * Raw NPC reactions are appended directly without being rewritten by the planner.
 *
 * @param {object} params
 * @param {object|null} params.plan
 * @param {object|null} params.npcResult
 * @param {object|null} params.cadence
 * @param {object|null} params.ecosystem
 * @returns {string}
 */
export function assembleFinalBrief({ plan, npcResult, cadence, ecosystem }) {
    const settings = getSettings();
    const sections = [];

    const isAutoWriteNow = settings.directorMode === 'auto' && plan?.action === 'write_now';

    const cadenceItems = [];
    const seenCadence = new Set();
    if (Array.isArray(cadence?.positiveDirectives)) {
        for (const d of cadence.positiveDirectives) {
            const t = String(d || '').trim();
            if (t && !seenCadence.has(t)) {
                seenCadence.add(t);
                cadenceItems.push(`- ${t}`);
            }
        }
    }
    if (plan?.cadence_slot && !isAutoWriteNow && !seenCadence.has(plan.cadence_slot)) {
        cadenceItems.push(`- ${plan.cadence_slot}`);
    }
    if (cadenceItems.length > 0) {
        sections.push(`[节奏提示]\n${cadenceItems.join('\n')}`);
    }

    if (plan && !isAutoWriteNow) {
        const hasSubstantiveFields = Boolean(
            plan.plot_direction ||
            plan.canon_and_lore_facts?.length ||
            plan.verbatim_callbacks?.length ||
            plan.conflict_hard_bone ||
            plan.cadence_slot,
        );

        if (plan.plot_direction) {
            sections.push(`[本轮剧情推进与后果]\n- ${plan.plot_direction}`);
        } else if (!hasSubstantiveFields && plan.reason) {
            sections.push(`[本轮剧情推进与后果]\n- ${plan.reason}`);
        }
        if (plan.canon_and_lore_facts?.length) {
            sections.push(
                `[设定与后果核对]\n${plan.canon_and_lore_facts.map((f) => `- ${f}`).join('\n')}`,
            );
        }
        if (plan.verbatim_callbacks?.length) {
            sections.push(
                `[旧剧情呼应]\n${plan.verbatim_callbacks.map((c) => `- ${c}`).join('\n')}`,
            );
        }
        if (plan.conflict_hard_bone) {
            sections.push(`[保持冲突张力]\n- ${plan.conflict_hard_bone}`);
        }
    }

    // Independent raw NPC reactions pass straight to the onstage writer.
    if (Array.isArray(npcResult?.impulses) && npcResult.impulses.length > 0) {
        const npcBlocks = npcResult.impulses.map((imp) => {
            const lines = [`- 【${imp.name}】当下直觉：${imp.gut_reaction}`];
            if (imp.blunt_line_or_action) lines.push(`  脱口/动作：${imp.blunt_line_or_action}`);
            if (imp.stubborn_bias) lines.push(`  固执想法：${imp.stubborn_bias}`);
            return lines.join('\n');
        });
        sections.push(
            `[配角独立反应]\n以下反应仅通过外在动作、停顿与台词潜台词自然融入正文：\n${npcBlocks.join('\n')}`,
        );
    }

    if (sections.length === 0) {
        return '';
    }

    if (ecosystem?.inlineFormatRequired) {
        sections.push('[格式协同] 正文收尾保持利落，原预设与插件要求的尾部标签（如表格/变量/状态）照常完整附在正文之后。');
    }

    const header = '以下为开写前的剧情备忘（仅择要点自然化用，原预设文风与插件格式规则始终优先）：';
    const maxChars = Math.max(400, Number(settings.maxBriefChars) || 2800);
    const body = truncateText(sections.join('\n\n'), Math.max(200, maxChars - header.length - 60));

    return `<story_director_notes>\n${header}\n\n${body}\n</story_director_notes>`;
}

/**
 * Arms a single-turn onstage model / reasoning_effort override consumed on
 * `CHAT_COMPLETION_SETTINGS_READY` (zero global `oai_settings` mutation).
 *
 * @returns {{ model: string, reasoningEffort: string } | null}
 */
export function prepareOnstageOverride() {
    const settings = getSettings();
    if (!settings.enableRole2Override) {
        clearMainOverride();
        return null;
    }

    const pool = String(settings.role2ModelOverride || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    let selectedModel = '';
    if (pool.length === 1) {
        selectedModel = pool[0];
    } else if (pool.length > 1) {
        const rotateEvery = Math.max(0, Number(settings.role2RotateEvery) || 0);
        if (rotateEvery > 0) {
            const slot = Math.floor(getTurnCounter() / rotateEvery) % pool.length;
            selectedModel = pool[slot];
        } else {
            selectedModel = pool[0];
        }
    }

    const reasoningEffort = String(settings.role2ReasoningEffort || '').trim();
    if (!selectedModel && !reasoningEffort) {
        clearMainOverride();
        return null;
    }

    const overrideCfg = { model: selectedModel, reasoningEffort };
    armMainOverride(overrideCfg);
    return overrideCfg;
}
