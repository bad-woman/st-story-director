import { sanitizeProse } from './tag_sanitizer.js';

const DIALOGUE_RE = /[“「『"]([^”」』"\n]{1,400})[”」』"]/g;
const CONTRASTIVE_MOLD_RE = /(?:不是|并非)[^，。！？\n]{1,32}[，,]?\s*而是/g;
const EM_DASH_RE = /——|—{2,}|—/g;
const NEAR_MODIFIER_RE = /(?:一种|某种)近乎|几近于|带着(?:一种|某种)[^，。！？\n]{1,12}的/g;

// Silent internal detectors ONLY. These tokens are NEVER emitted into prompts.
const STOCK_IMAGERY_PATTERNS = [
    /指节(?:发白|泛白|捏得发白)/g,
    /喉结(?:滚动|上下滚动|微微一动)/g,
    /铁锈味/g,
    /雪松(?:味|气息|香气)?/g,
    /硝烟(?:味|气息)?/g,
    /冷掉的咖啡|冷却的咖啡/g,
    /烟灰(?:簌簌|落下|颤抖)?/g,
    /光影(?:切割|交错|斑驳)/g,
    /明暗交界/g,
    /瞳孔(?:骤缩|微微一缩)/g,
    /嘴角勾起一抹/g,
    /空气仿佛凝固/g,
    /骨节分明/g,
];

const POETIC_ELEVATION_RE = /(?:或许|也许|终究|仿佛|某种|夜色|寂静|沉默|时间|风声|月光|远处|空气|命运|余烬|灰烬|回响|无声|深处|漫长|静静|凝视着|消失在|笼罩|落幕|帷幕|这一刻|整个世界|就像|如同|宛如|像是|近乎)/;
const CONCRETE_ACTION_END_RE = /(?:推开|关上|转身|起身|放下|拿起|伸手|抬手|走出去|站起来|坐下|扔在|拍在|扣上|拔出|扯开|攥紧|踢开|迈步|拉开门|挂断|收起|塞进|甩手|点头|摇头|冷哼|笑了声|笑了一声|说完|闭上眼|睁开眼|看过来|盯住)/;

/**
 * Splits text into clean non-empty paragraphs.
 * @param {string} text
 * @returns {string[]}
 */
function splitParagraphs(text) {
    return String(text || '')
        .split(/\r?\n+/)
        .map((p) => p.trim())
        .filter(Boolean);
}

/**
 * Classifies the ending shape of one sanitized narrative turn.
 * @param {string} text
 * @returns {'question_toss' | 'poetic_zoomout' | 'hard_cut'}
 */
function classifyEndingShape(text) {
    const paragraphs = splitParagraphs(text);
    if (paragraphs.length === 0) return 'hard_cut';

    const lastPara = paragraphs[paragraphs.length - 1];
    const trimmed = lastPara.replace(/\s+/g, '');

    if (/[?？][”」』"）)]*$/.test(trimmed)) {
        return 'question_toss';
    }

    if (/[”」』"]$/.test(trimmed)) {
        return 'hard_cut';
    }

    const hasDialogueInLast = /[“「『"]/.test(lastPara);
    const hasElevation = POETIC_ELEVATION_RE.test(lastPara);
    const hasConcreteAction = CONCRETE_ACTION_END_RE.test(lastPara);

    if (!hasDialogueInLast && lastPara.length >= 16 && hasElevation && !hasConcreteAction) {
        return 'poetic_zoomout';
    }

    if (!hasDialogueInLast && lastPara.length >= 36 && hasElevation && /[。…]$/.test(trimmed)) {
        return 'poetic_zoomout';
    }

    return 'hard_cut';
}

/**
 * Computes trailing streak length for a predicate over an array.
 * @template T
 * @param {T[]} arr
 * @param {(item: T) => boolean} predicate
 * @returns {number}
 */
function trailingStreak(arr, predicate) {
    let count = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (predicate(arr[i])) {
            count++;
        } else {
            break;
        }
    }
    return count;
}

/**
 * Counts regex matches safely.
 * @param {string} text
 * @param {RegExp} regex
 * @returns {number}
 */
function countMatches(text, regex) {
    const m = text.match(regex);
    return m ? m.length : 0;
}

/**
 * Pure-JS zero-LLM structural cadence analyzer.
 * Emits 100% affirmative structural directives (ZERO banned-word lists / zero negation priming).
 *
 * @param {Array<object>} messages
 * @param {number} [windowSize=4]
 */
export function analyzeCadence(messages, windowSize = 4) {
    const limit = Math.max(1, Number(windowSize) || 4);
    const aiTexts = [];

    if (Array.isArray(messages)) {
        for (let i = messages.length - 1; i >= 0 && aiTexts.length < limit; i--) {
            const msg = messages[i];
            if (!msg || msg.is_user || msg.is_system) continue;
            const raw = typeof msg.original_mes === 'string' ? msg.original_mes : (msg.mes ?? '');
            const clean = sanitizeProse(raw);
            if (clean.length > 0) {
                aiTexts.push(clean);
            }
        }
    }

    aiTexts.reverse();

    if (aiTexts.length === 0) {
        return {
            analyzedCount: 0,
            endingShapes: [],
            poeticZoomoutStreak: 0,
            questionTossStreak: 0,
            dialogueRatio: 0,
            avgParagraphLen: 0,
            densityLevel: 'medium',
            heavyDensityStreak: 0,
            contrastiveMoldCount: 0,
            emDashPer1k: 0,
            nearModifierCount: 0,
            imageryClusterHits: 0,
            positiveDirectives: [],
            summaryLine: '暂无历史回复，待积累后再分析写作节奏',
        };
    }

    const endingShapes = [];
    const turnDensities = [];

    let totalNonWsChars = 0;
    let totalDialogueChars = 0;
    let totalParagraphCount = 0;
    let totalParagraphChars = 0;
    let contrastiveMoldCount = 0;
    let emDashCount = 0;
    let nearModifierCount = 0;
    let imageryClusterHits = 0;

    for (const text of aiTexts) {
        endingShapes.push(classifyEndingShape(text));

        const nonWs = text.replace(/\s+/g, '');
        const turnChars = Math.max(1, nonWs.length);
        totalNonWsChars += turnChars;

        let turnDialogueChars = 0;
        let match;
        DIALOGUE_RE.lastIndex = 0;
        while ((match = DIALOGUE_RE.exec(text)) !== null) {
            turnDialogueChars += match[0].replace(/\s+/g, '').length;
        }
        totalDialogueChars += turnDialogueChars;

        const paras = splitParagraphs(text);
        const turnParaCount = Math.max(1, paras.length);
        const turnParaChars = paras.reduce((acc, p) => acc + p.replace(/\s+/g, '').length, 0);
        const turnAvgParaLen = turnParaChars / turnParaCount;
        totalParagraphCount += turnParaCount;
        totalParagraphChars += turnParaChars;

        const turnDialogueRatio = turnDialogueChars / turnChars;
        if ((turnDialogueRatio < 0.22 && turnAvgParaLen >= 85) || (turnAvgParaLen >= 130 && turnDialogueRatio < 0.30)) {
            turnDensities.push('heavy');
        } else if (turnDialogueRatio >= 0.45 || turnAvgParaLen < 55) {
            turnDensities.push('light');
        } else {
            turnDensities.push('medium');
        }

        contrastiveMoldCount += countMatches(text, CONTRASTIVE_MOLD_RE);
        emDashCount += countMatches(text, EM_DASH_RE);
        nearModifierCount += countMatches(text, NEAR_MODIFIER_RE);

        for (const pat of STOCK_IMAGERY_PATTERNS) {
            imageryClusterHits += countMatches(text, pat);
        }
    }

    const dialogueRatio = Number((totalDialogueChars / Math.max(1, totalNonWsChars)).toFixed(3));
    const avgParagraphLen = Math.round(totalParagraphChars / Math.max(1, totalParagraphCount));
    const emDashPer1k = Number(((emDashCount * 1000) / Math.max(1, totalNonWsChars)).toFixed(1));

    const poeticZoomoutStreak = trailingStreak(endingShapes, (s) => s === 'poetic_zoomout');
    const questionTossStreak = trailingStreak(endingShapes, (s) => s === 'question_toss');
    const heavyDensityStreak = trailingStreak(turnDensities, (d) => d === 'heavy');

    let densityLevel = 'medium';
    if ((dialogueRatio < 0.22 && avgParagraphLen >= 85) || (avgParagraphLen >= 130 && dialogueRatio < 0.30)) {
        densityLevel = 'heavy';
    } else if (dialogueRatio >= 0.45 || avgParagraphLen < 55) {
        densityLevel = 'light';
    }

    // 100% AFFIRMATIVE structural counter-steering cues (zero banned words / zero negation priming).
    const positiveDirectives = [];

    if (poeticZoomoutStreak >= 2 || questionTossStreak >= 2) {
        positiveDirectives.push(
            '【收尾换节奏】在最后一句台词或具体动作落地的瞬间干脆收笔，直接结束本轮回复。',
        );
    }

    if (heavyDensityStreak >= 2) {
        positiveDirectives.push(
            '【节奏放轻】提高简短口语对白占比，用平白短句与具体日常动作推进，留出透气感。',
        );
    }

    if (contrastiveMoldCount >= 3 || emDashPer1k >= 6 || nearModifierCount >= 2) {
        positiveDirectives.push(
            '【句式更利落】采用利落的主谓宾直陈短句白描，用行动和对话直接推进现场。',
        );
    }

    if (imageryClusterHits >= 3) {
        positiveDirectives.push(
            '【细节生活化】从当前环境里的普通日常物件、声音与气温切入细节。',
        );
    }

    const summaryParts = [];
    if (densityLevel === 'heavy') {
        summaryParts.push(heavyDensityStreak >= 2 ? `描写偏密（连续${heavyDensityStreak}轮）` : '描写偏密');
    } else if (densityLevel === 'light') {
        summaryParts.push('对话轻快');
    } else {
        summaryParts.push('节奏适中');
    }

    if (poeticZoomoutStreak >= 2) {
        summaryParts.push(`连续${poeticZoomoutStreak}轮抒情结尾`);
    } else if (questionTossStreak >= 2) {
        summaryParts.push(`连续${questionTossStreak}轮问句结尾`);
    }

    summaryParts.push(`对话占比${Math.round(dialogueRatio * 100)}%`);

    if (positiveDirectives.length > 0) {
        summaryParts.push(`已生成${positiveDirectives.length}条换节奏提示`);
    } else {
        summaryParts.push('当前节奏自然');
    }

    const summaryLine = `最近${aiTexts.length}轮分析：${summaryParts.join('，')}`;

    return {
        analyzedCount: aiTexts.length,
        endingShapes,
        poeticZoomoutStreak,
        questionTossStreak,
        dialogueRatio,
        avgParagraphLen,
        densityLevel,
        heavyDensityStreak,
        contrastiveMoldCount,
        emDashPer1k,
        nearModifierCount,
        imageryClusterHits,
        positiveDirectives,
        summaryLine,
    };
}
