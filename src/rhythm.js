import { EXT_KEY } from './constants.js';
import { sanitizeProse } from './tag_sanitizer.js';

const DEFAULT_WINDOW_SIZE = 4;
const MIN_WINDOW_SIZE = 1;
const MAX_WINDOW_SIZE = 10;

// Bounded scanning budget for 20k+ char floors: preserve head + middle + tail.
const MAX_METRIC_CHARS_PER_FLOOR = 6000;
const MAX_TAIL_CHARS_FOR_END = 1600;
const MAX_REPEAT_SCAN_CHARS = 3600;
const MAX_REPEAT_CANDIDATES_PER_FLOOR = 320;

const SAFE_KEY_TAG_RE = /^[a-z][a-z0-9_]{0,31}$/i;
const SENTENCE_SPLIT_RE = /[^。！？!?…\n]+[。！？!?…]*/g;
const CLAUSE_SPLIT_RE = /[，,、；;：:。！？!?…—\-\n\r\t()（）「」『』“”"'\[\]【】]+/;

const DIALOGUE_RE = /[“「『"]([^”」』"\n]{1,600})[”」』"]/g;
const CONTRASTIVE_RE = /(?:不是|并非|与其说)[^，。！？!?…\n]{1,36}[，,]?\s*(?:而是|不如说|倒不如说)/g;
const EM_DASH_RE = /——|—{1,2}|[^-\n]--[^-\n]/g;
const HEDGE_MODIFIER_RE = /(?:一种|某种)(?:近乎|难以言喻|说不清|莫名|奇异|微不可察)|几近于|带着(?:一种|某种)[^，。！？!?…\n]{1,14}的|仿佛(?:有|在|被|连)?[^，。！？!?…\n]{1,12}般/g;
const ABSTRACT_SUMMARY_RE = /(?:或许|也许|终究|仿佛|某种|夜色|寂静|沉默|时间|风声|月光|空气|命运|余烬|灰烬|回响|无声|深处|漫长|静静|凝视着|消失在|笼罩|落幕|帷幕|这一刻|整个世界|就像|如同|宛如|近乎|悄然|意味深长|耐人寻味|一切才刚刚开始|无人知晓|悬而未决|注定)/g;
const CONCRETE_LANDING_RE = /(?:推开|关上|转身|起身|放下|拿起|伸手|抬手|走出去|站起来|坐下|扔在|拍在|扣上|拔出|扯开|攥紧|踢开|迈步|拉开门|挂断|收起|塞进|甩手|点头|摇头|冷哼|笑了声|笑了一声|说完|闭上眼|睁开眼|看过来|盯住|按住|递过去|端起|喝了一口|擦干|锁门|熄灭|合上|敲了敲|拎起|坐回|停步|停手)/;
const SENSORY_ANCHOR_RE = /(?:烫|凉|湿|黏|涩|硬|软|沉|糙|滑|响|咔|咚|吱|啪|嗡|嘀|滴答|腥|焦|酸|苦|甜|咸|霉|潮|闷|亮|暗|刺眼|发冷|发热|出汗|硌|勒|刮|蹭|晃|抖|松动|发紧)/g;
const PARALLEL_CLAUSE_RE = /(?:既[^，。！？\n]{2,18}又[^，。！？\n]{2,18}|一边[^，。！？\n]{2,18}一边[^，。！？\n]{2,18}|不是[^，。！？\n]{2,16}就是[^，。！？\n]{2,16}|像[^，。！？\n]{2,14}，像[^，。！？\n]{2,14})/g;
const CJK_SEQ_RE = /[\u4e00-\u9fff]{3,}/g;
const LATIN_WORD_RE = /[a-z]{3,}/gi;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

// Extra defensive strip for residual status/thinking/markdown-table/HTML noise in real ST logs.
const EXTRA_NOISE_PATTERNS = [
    /<reasoning\b[^>]*>[\s\S]*?<\/reasoning>/gi,
    /<scratchpad\b[^>]*>[\s\S]*?<\/scratchpad>/gi,
    /<story_director_notes\b[^>]*>[\s\S]*?<\/story_director_notes>/gi,
    /<memory\b[^>]*>[\s\S]*?<\/memory>/gi,
    /<variable\b[^>]*>[\s\S]*?<\/variable>/gi,
    /<!--[\s\S]*?-->/g,
    /```[\s\S]*?```/g,
];
const STATUS_LINE_RE = /^\s*(?:\|[^|\n]*\|[^|\n]*\|[^\n]*|(?:HP|MP|SAN|好感度|理智|体力|时间|地点|当前状态|状态栏|衣着|心情|任务进度)\s*[:：][^\n]*)$/gim;

// Strictly ordinary high-frequency Chinese functional phrases & neutral transitions (not literary clichés).
const COMMON_ZH_STOP_PHRASES = new Set([
    '没有说话', '没有回答', '没有回头', '没有动弹', '没有理会', '没有想到', '没有什么', '没有再说',
    '不知道该', '不知怎么', '不知为何', '一时之间', '片刻之后', '过了一会', '过了片刻',
    '点了点头', '摇了摇头', '抬起头来', '低下头去', '转过身来', '转过头来', '回过头来',
    '站起身来', '坐了下来', '走了过去', '走了过来', '走上前来', '伸出手去', '伸出手来',
    '看了过去', '看了一眼', '开口说道', '接着说道', '继续说道', '话音刚落', '话音未落',
    '就在这时', '与此同时', '就在刚才', '直到现在', '从头到尾', '不管怎么', '无论如何',
    '即便如此', '尽管如此', '事实上是', '换句话说', '也就是说', '最重要的是', '这么一来',
    '这么说着', '这样想着', '这样一来', '似乎有些', '看起来像', '听起来像', '还是没有',
    '却并没有', '但并没有', '并没有说', '并不是因', '其实并不', '怎么可能', '怎么回事',
    '什么意思', '什么地方', '什么时候', '什么东西', '这个时候', '那个时候', '这种时候',
    '那种感觉', '这种感觉', '一点点地', '慢慢地走', '今天早上', '明天早上', '昨天晚上',
    '今天晚上', '明天上午', '今天下午', '明早六点', '明天中午', '顺手推开', '顺手关上',
]);

const COMMON_EN_STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'been', 'were', 'was',
    'are', 'not', 'but', 'you', 'your', 'his', 'her', 'she', 'him', 'they', 'them', 'their',
    'what', 'when', 'where', 'which', 'about', 'into', 'onto', 'over', 'under', 'there',
    'here', 'then', 'than', 'just', 'only', 'even', 'still', 'like', 'said', 'asked', 'looked',
    'turned', 'could', 'would', 'should', 'before', 'after', 'around', 'through', 'without',
    'again', 'while', 'little', 'moment', 'silence', 'voice', 'eyes', 'hand', 'head', 'face',
]);

// Pronouns, demonstratives, auxiliaries, particles & modal glue characters.
// A 4-gram dominated by these (>=2 of 4 chars) is grammatical glue rather than a distinctive literary motif.
const GLUE_CHARS_RE = /[我你他她它咱们的了着过是在有没不和与跟把被让给向往从对将就也还都又再很太更最却但而并或则虽因所这那哪谁怎什几么呢吧啊呀哦嗯吗个些已曾正要会能可该想来去里外]/g;

/**
 * Valid rhythm intervention keys and affirmative, technique-varying cue pools.
 * Strictly affirmative, concise, zero banned words, zero negative priming, zero preset rewrite, zero mimicry examples.
 */
const RHYTHM_CATALOG = Object.freeze({
    ending_land: Object.freeze({
        label: '收尾落地',
        cues: Object.freeze([
            '尾段让角色做一个具体动作、物体交接或决定性短答，事情落地即止。',
            '把最后一段交给即时打断、门外动静或未尽的一句直白回应，干脆停笔。',
            '结尾留在当下可触碰的小动作与神态变化里，留出空间给对方接招。',
        ]),
    }),
    ending_open: Object.freeze({
        label: '收尾换势',
        cues: Object.freeze([
            '把结尾换成角色先一步的判断、举动或条件摆在台面上，让对方应对。',
            '本轮收束时直接亮出角色的当下动作、停顿或立场，把球自然交给现场。',
            '最后一段用角色的决定性行动或简短陈述落脚，让局面顺势推进。',
        ]),
    }),
    light_pace: Object.freeze({
        label: '段落放轻',
        cues: Object.freeze([
            '这一幕把段落拆短，让一问一答、打断与顺手动作交替往前推。',
            '多给现场留呼吸感：用短促口语交锋和即时身体反应带动场面流动。',
            '把内心盘算化作两三句直截了当的台词与随手小动作，节奏更轻快。',
        ]),
    }),
    dense_ground: Object.freeze({
        label: '沉实具象',
        cues: Object.freeze([
            '在对话间隙放进一两处具体的环境声响、温湿度或物件细节，把现场锚稳。',
            '让角色手上的动作与周遭物理状态参与叙事，使对话更有画面重量。',
            '穿插几笔此刻场内看得见、摸得着的器物与空间位置，托住对话的实感。',
        ]),
    }),
    clean_syntax: Object.freeze({
        label: '句式利落',
        cues: Object.freeze([
            '多用简明直陈的主谓宾短句推进事件，让每个句子只完成一个清晰动作或念头。',
            '把层叠修饰拆成干脆的白描单句，直接呈现发生了什么与谁在回应。',
            '让叙事语调更平实利落，靠动作先后顺序与即时反应制造张力。',
        ]),
    }),
    fresh_texture: Object.freeze({
        label: '细节换新',
        cues: Object.freeze([
            '这一轮换个观察角度切入现场，从当前场景独有的器物、气味、光线或动作习惯取材。',
            '借助新的感官通道与具体空间位置来写角色反应，让这一幕长出新的肌理。',
            '把注意力放到角色此刻手上正处理的小事与场内实景变化，换一套描写抓手。',
        ]),
    }),
});

const VALID_KEYS = new Set(Object.keys(RHYTHM_CATALOG));

function clampWindowSize(windowSize) {
    if (windowSize === null || windowSize === undefined || windowSize === '') {
        return DEFAULT_WINDOW_SIZE;
    }
    const n = Number(windowSize);
    if (!Number.isFinite(n) || n < MIN_WINDOW_SIZE) return DEFAULT_WINDOW_SIZE;
    return Math.min(MAX_WINDOW_SIZE, Math.floor(n));
}

function sanitizeKeyTag(rawKey) {
    if (typeof rawKey !== 'string') return '';
    const trimmed = rawKey.trim();
    if (!trimmed || !SAFE_KEY_TAG_RE.test(trimmed)) return '';
    return trimmed;
}

/**
 * Resolves the active swipe text and trace for a SillyTavern message without mutating it.
 * Reads `swipes[swipe_id]` and `swipe_info[swipe_id].extra[EXT_KEY]` when active swipe exists,
 * falling back cleanly to `original_mes`/`mes` and `extra[EXT_KEY]`.
 * Never leaks inactive swipe prose or metadata.
 */
function resolveMessageBranch(msg) {
    if (!msg || typeof msg !== 'object') {
        return { rawText: '', trace: null };
    }

    const swipeId = typeof msg.swipe_id === 'number' && Number.isInteger(msg.swipe_id) && msg.swipe_id >= 0
        ? msg.swipe_id
        : -1;

    let rawText = '';
    if (swipeId >= 0 && Array.isArray(msg.swipes) && typeof msg.swipes[swipeId] === 'string' && msg.swipes[swipeId].length > 0) {
        rawText = msg.swipes[swipeId];
    } else if (typeof msg.original_mes === 'string' && msg.original_mes.length > 0) {
        rawText = msg.original_mes;
    } else if (typeof msg.mes === 'string') {
        rawText = msg.mes;
    } else if (typeof msg.content === 'string') {
        rawText = msg.content;
    }

    let trace = null;
    let hasSwipeInfoSlot = false;
    if (swipeId >= 0 && Array.isArray(msg.swipe_info) && msg.swipe_info[swipeId] && typeof msg.swipe_info[swipeId] === 'object') {
        hasSwipeInfoSlot = true;
        const slotExtra = msg.swipe_info[swipeId].extra;
        if (slotExtra && typeof slotExtra === 'object' && Object.prototype.hasOwnProperty.call(slotExtra, EXT_KEY)) {
            trace = slotExtra[EXT_KEY] ?? null;
        }
    }

    if (!trace && (!hasSwipeInfoSlot || !msg.swipe_info[swipeId].extra)) {
        if (msg.extra && typeof msg.extra === 'object') {
            trace = msg.extra[EXT_KEY] ?? null;
        }
    }

    return { rawText, trace };
}

function isAiMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.is_user === true || msg.is_system === true) return false;
    if (typeof msg.role === 'string') {
        const role = msg.role.toLowerCase();
        if (role === 'user' || role === 'system') return false;
    }
    return true;
}

function cleanNarrative(rawText) {
    if (typeof rawText !== 'string' || !rawText) return '';
    // Fast path: skip full sanitizeProse regex cascade when rawText has zero angle brackets or fences.
    let text = rawText;
    if (text.includes('<') || text.includes('```')) {
        text = sanitizeProse(text);
        if (!text) return '';
        if (text.includes('<') || text.includes('```')) {
            for (let i = 0; i < EXTRA_NOISE_PATTERNS.length; i++) {
                text = text.replace(EXTRA_NOISE_PATTERNS[i], '');
            }
        }
    } else {
        text = text.replace(/\r\n?/g, '\n').trim();
    }

    if (!text) return '';
    if (text.includes('|') || text.includes(':') || text.includes('：')) {
        text = text.replace(STATUS_LINE_RE, '');
    }

    return text
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Produces a bounded representative slice (head + middle + tail) snapped to newline boundaries
 * when nearby, preserving complete paragraphs/dialogue lines while keeping cost strictly O(1).
 */
function boundedSample(text, maxChars) {
    if (!text || text.length <= maxChars) return text;

    const headLen = Math.floor(maxChars * 0.3);
    const midLen = Math.floor(maxChars * 0.3);
    const tailLen = maxChars - headLen - midLen;

    let headEnd = headLen;
    const headNl = text.lastIndexOf('\n', headLen);
    if (headNl > headLen - 180 && headNl > 120) headEnd = headNl;

    const rawMidStart = Math.max(headEnd, Math.floor((text.length - midLen) / 2));
    let midStart = rawMidStart;
    const midNlStart = text.indexOf('\n', rawMidStart);
    if (midNlStart >= 0 && midNlStart < rawMidStart + 180) midStart = midNlStart + 1;

    let midEnd = Math.min(text.length, midStart + midLen);
    const midNlEnd = text.lastIndexOf('\n', midEnd);
    if (midNlEnd > midStart + 120 && midEnd - midNlEnd < 180) midEnd = midNlEnd;

    let tailStart = Math.max(midEnd, text.length - tailLen);
    const tailNl = text.indexOf('\n', tailStart);
    if (tailNl >= 0 && tailNl < tailStart + 180 && text.length - tailNl > 240) {
        tailStart = tailNl + 1;
    }

    return `${text.slice(0, headEnd)}\n${text.slice(midStart, midEnd)}\n${text.slice(tailStart)}`;
}

function splitParagraphs(text) {
    if (!text) return [];
    const parts = text.split(/\n+/);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
        const s = parts[i].trim();
        if (s) out.push(s);
    }
    return out;
}

function countNonWsChars(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 0x3000) {
            n++;
        }
    }
    return n;
}

function countRegex(text, re) {
    re.lastIndex = 0;
    let count = 0;
    while (re.exec(text) !== null) {
        count++;
        if (count > 2000) break;
    }
    re.lastIndex = 0;
    return count;
}

function classifyEnding(cleanText) {
    const tail = cleanText.length > MAX_TAIL_CHARS_FOR_END
        ? cleanText.slice(cleanText.length - MAX_TAIL_CHARS_FOR_END)
        : cleanText;
    const paras = splitParagraphs(tail);
    if (paras.length === 0) return 'hard_cut';

    const lastPara = paras[paras.length - 1];
    const compact = lastPara.replace(/\s+/g, '');
    if (!compact) return 'hard_cut';

    if (/[?？][”」』"）)】\]]*$/.test(compact)) {
        return 'question_toss';
    }
    if (/[”」』"]$/.test(compact)) {
        return 'hard_cut';
    }

    const hasDialogue = /[“「『"]/.test(lastPara);
    const abstractHits = countRegex(lastPara, ABSTRACT_SUMMARY_RE);
    const hasConcrete = CONCRETE_LANDING_RE.test(lastPara);

    if (!hasDialogue && compact.length >= 16 && abstractHits >= 1 && !hasConcrete) {
        return 'poetic_zoomout';
    }
    if (!hasDialogue && compact.length >= 18 && abstractHits >= 2 && /[。…]$/.test(compact)) {
        return 'poetic_zoomout';
    }
    if (!hasDialogue && compact.length >= 34 && abstractHits >= 1 && /[。…]$/.test(compact)) {
        return 'poetic_zoomout';
    }
    return 'hard_cut';
}

function isIgnorablePhrase(phrase, properNounLike) {
    if (!phrase || phrase.length < 4) return true;
    if (COMMON_ZH_STOP_PHRASES.has(phrase)) return true;

    if (properNounLike.size > 0) {
        for (const nameTok of properNounLike) {
            if (nameTok.length >= 2 && phrase.includes(nameTok)) {
                return true;
            }
        }
    }

    const uniqueChars = new Set(phrase);
    if (uniqueChars.size <= 2) return true;

    const glueHits = phrase.match(GLUE_CHARS_RE);
    const glueCount = glueHits ? glueHits.length : 0;
    if (glueCount >= Math.ceil(phrase.length * 0.5)) return true;

    return false;
}

function collectProperNounHints(floors, allMessages) {
    const hints = new Set();

    const addName = (rawName) => {
        if (typeof rawName !== 'string') return;
        const trimmed = rawName.trim();
        if (!trimmed) return;
        const parts = trimmed.split(/[\s·•\-_/()（）【】[\]「」『』,，]+/);
        for (let i = 0; i < parts.length; i++) {
            const p = parts[i].trim();
            if (p.length >= 2 && p.length <= 12) {
                hints.add(p.toLowerCase());
                hints.add(p);
            }
        }
    };

    if (Array.isArray(allMessages)) {
        const start = Math.max(0, allMessages.length - 16);
        for (let i = start; i < allMessages.length; i++) {
            const m = allMessages[i];
            if (!m || typeof m !== 'object') continue;
            addName(m.name);
            addName(m.ch_name);
            addName(m.character_name);
        }
    }

    const addRecurringMatches = (regex, lowercaseOnly = false) => {
        const tokenFloorCount = new Map();
        for (let f = 0; f < floors.length; f++) {
            const sample = boundedSample(floors[f].clean, 2400);
            const seenInFloor = new Set();
            regex.lastIndex = 0;
            let m;
            let guard = 0;
            while ((m = regex.exec(sample)) !== null && guard < 120) {
                guard++;
                const rawTok = m[1];
                if (!rawTok) continue;
                const tok = lowercaseOnly ? rawTok.toLowerCase() : rawTok;
                if (!seenInFloor.has(tok)) {
                    seenInFloor.add(tok);
                    tokenFloorCount.set(tok, (tokenFloorCount.get(tok) || 0) + 1);
                }
            }
            regex.lastIndex = 0;
        }
        for (const [tok, count] of tokenFloorCount.entries()) {
            GLUE_CHARS_RE.lastIndex = 0;
            if (count >= 2 && (lowercaseOnly || !GLUE_CHARS_RE.test(tok))) {
                hints.add(tok);
            }
            GLUE_CHARS_RE.lastIndex = 0;
        }
    };

    // Recurring character subjects before speech/action verbs across >=2 floors.
    addRecurringMatches(/(?:^|[，。！？\n“「『"])([\u4e00-\u9fff]{2,3})(?:说|问|答|笑|叹|看|盯|抬|低|转|点|摇|站|坐|走|伸|皱|抿|冷声|轻声|冷笑|轻笑|低声|开口|沉默|没有|看了|笑了)/g);

    // Recurring vocative character names at dialogue starts across >=2 floors.
    addRecurringMatches(/[“「『"]([\u4e00-\u9fff]{2,3})[，,！!？?]/g);

    // Recurring location / organization proper nouns after locative/boundary markers across >=2 floors.
    addRecurringMatches(/(?:^|[，。！？\n在到去往从进出离过向于“「『"])([\u4e00-\u9fff]{2,4}(?:城|街|路|巷|弄|馆|院|厅|室|区|港|镇|村|塔|楼|宫|堂|阁|局|部|署|司|会|社|店|铺|站|湾|山|岛|谷|湖|河|海|堡|桥|园|府|殿|寺|坊|营|宗|派|盟|庄|州|郡|县|市|国|舰|舱))/g);

    // Recurring mid-sentence capitalized English proper nouns across >=2 floors.
    addRecurringMatches(/[a-z,]\s+([A-Z][a-z]{2,15})\b/g, true);

    return hints;
}

function extractFloorMotifs(cleanText, properNounLike) {
    const motifs = new Set();
    if (!cleanText) return motifs;

    const sample = boundedSample(cleanText, MAX_REPEAT_SCAN_CHARS);
    const clauses = sample.split(CLAUSE_SPLIT_RE);

    for (let c = 0; c < clauses.length && motifs.size < MAX_REPEAT_CANDIDATES_PER_FLOOR; c++) {
        const clause = clauses[c].trim();
        if (clause.length < 4) continue;

        CJK_SEQ_RE.lastIndex = 0;
        let match;
        while ((match = CJK_SEQ_RE.exec(clause)) !== null && motifs.size < MAX_REPEAT_CANDIDATES_PER_FLOOR) {
            const seg = match[0];
            if (seg.length < 4) continue;
            const limit = Math.min(seg.length - 4, 28);
            for (let i = 0; i <= limit && motifs.size < MAX_REPEAT_CANDIDATES_PER_FLOOR; i += 1) {
                const gram = seg.slice(i, i + 4);
                if (!isIgnorablePhrase(gram, properNounLike)) {
                    motifs.add(gram);
                }
            }
            if (seg.length > 32 && motifs.size < MAX_REPEAT_CANDIDATES_PER_FLOOR) {
                const tailGram = seg.slice(seg.length - 4);
                if (!isIgnorablePhrase(tailGram, properNounLike)) {
                    motifs.add(tailGram);
                }
            }
        }
        CJK_SEQ_RE.lastIndex = 0;

        if (!CJK_CHAR_RE.test(clause) && clause.length >= 9) {
            const words = [];
            LATIN_WORD_RE.lastIndex = 0;
            let wm;
            while ((wm = LATIN_WORD_RE.exec(clause)) !== null && words.length < 16) {
                const w = wm[0].toLowerCase();
                if (!COMMON_EN_STOP_WORDS.has(w) && !properNounLike.has(w)) {
                    words.push(w);
                }
            }
            LATIN_WORD_RE.lastIndex = 0;
            for (let i = 0; i + 1 < words.length && motifs.size < MAX_REPEAT_CANDIDATES_PER_FLOOR; i++) {
                const bigram = `${words[i]} ${words[i + 1]}`;
                if (bigram.length >= 8) {
                    motifs.add(bigram);
                }
            }
        }
    }

    return motifs;
}

function sharesOverlap(a, b) {
    if (a === b) return true;
    if (a.length >= 4 && b.length >= 4) {
        if (a.slice(2) === b.slice(0, 2) || b.slice(2) === a.slice(0, 2)) return true;
        if (a.slice(1, 3) === b.slice(1, 3)) return true;
        if (a.includes(b.slice(0, 3)) || b.includes(a.slice(0, 3))) return true;
    }
    return false;
}

function analyzeCrossFloorRepeats(floors, properNounLike) {
    if (floors.length < 2) {
        return {
            repeatedClusterCount: 0,
            latestClusterCount: 0,
            spread3LatestCount: 0,
            maxFloorSpread: 0,
            latestHasRepeat: false,
            repeatRatePer1k: 0,
        };
    }

    const motifToFloors = new Map();
    let totalSampleChars = 0;

    for (let f = 0; f < floors.length; f++) {
        const clean = floors[f].clean;
        totalSampleChars += Math.min(clean.length, MAX_REPEAT_SCAN_CHARS);
        const motifs = extractFloorMotifs(clean, properNounLike);
        for (const m of motifs) {
            let list = motifToFloors.get(m);
            if (!list) {
                list = [];
                motifToFloors.set(m, list);
            }
            list.push(f);
        }
    }

    const latestIdx = floors.length - 1;
    const repeated = [];
    for (const [motif, floorIdxs] of motifToFloors.entries()) {
        if (floorIdxs.length >= 2) {
            repeated.push({ motif, floorIdxs });
        }
    }

    if (repeated.length === 0) {
        return {
            repeatedClusterCount: 0,
            latestClusterCount: 0,
            spread3LatestCount: 0,
            maxFloorSpread: 0,
            latestHasRepeat: false,
            repeatRatePer1k: 0,
        };
    }

    const clusters = [];
    for (let i = 0; i < repeated.length; i++) {
        const item = repeated[i];
        const sig = item.floorIdxs.join(',');
        let merged = false;
        for (let j = 0; j < clusters.length; j++) {
            const c = clusters[j];
            if (c.sig !== sig) continue;
            for (let k = 0; k < c.members.length; k++) {
                if (sharesOverlap(c.members[k], item.motif)) {
                    if (c.members.length < 16) {
                        c.members.push(item.motif);
                    }
                    merged = true;
                    break;
                }
            }
            if (merged) break;
        }
        if (!merged) {
            clusters.push({ members: [item.motif], floorIdxs: item.floorIdxs, sig });
        }
    }

    let maxFloorSpread = 0;
    let latestClusterCount = 0;
    let spread3LatestCount = 0;

    for (let i = 0; i < clusters.length; i++) {
        const len = clusters[i].floorIdxs.length;
        if (len > maxFloorSpread) maxFloorSpread = len;
        if (clusters[i].floorIdxs[len - 1] === latestIdx) {
            latestClusterCount++;
            if (len >= 3) spread3LatestCount++;
        }
    }

    const repeatRatePer1k = Number(((clusters.length * 1000) / Math.max(400, totalSampleChars)).toFixed(2));

    return {
        repeatedClusterCount: clusters.length,
        latestClusterCount,
        spread3LatestCount,
        maxFloorSpread,
        latestHasRepeat: latestClusterCount > 0,
        repeatRatePer1k,
    };
}

function measureSingleFloor(cleanText) {
    const fullChars = Math.max(1, countNonWsChars(cleanText));
    const sample = boundedSample(cleanText, MAX_METRIC_CHARS_PER_FLOOR);
    const sampleChars = Math.max(1, countNonWsChars(sample));

    const endingShape = classifyEnding(cleanText);

    let dialogueChars = 0;
    DIALOGUE_RE.lastIndex = 0;
    let dMatch;
    let dGuard = 0;
    while ((dMatch = DIALOGUE_RE.exec(sample)) !== null && dGuard < 800) {
        dGuard++;
        dialogueChars += countNonWsChars(dMatch[0]);
    }
    DIALOGUE_RE.lastIndex = 0;
    const dialogueRatio = Math.min(1, dialogueChars / sampleChars);

    const paras = splitParagraphs(sample);
    const paraCount = Math.max(1, paras.length);
    let paraTotalChars = 0;
    for (let i = 0; i < paras.length; i++) {
        paraTotalChars += countNonWsChars(paras[i]);
    }
    const avgParagraphLen = paraTotalChars / paraCount;

    const sentences = sample.match(SENTENCE_SPLIT_RE) || [];
    let sentCount = 0;
    let sentTotalChars = 0;
    let longSentCount = 0;
    for (let i = 0; i < sentences.length; i++) {
        const len = countNonWsChars(sentences[i]);
        if (len < 3) continue;
        sentCount++;
        sentTotalChars += len;
        if (len >= 48) longSentCount++;
    }
    const avgSentenceLen = sentCount > 0 ? sentTotalChars / sentCount : avgParagraphLen;
    const longSentenceRatio = sentCount > 0 ? longSentCount / sentCount : 0;

    const contrastiveCount = countRegex(sample, CONTRASTIVE_RE);
    const emDashCount = countRegex(sample, EM_DASH_RE);
    const hedgeCount = countRegex(sample, HEDGE_MODIFIER_RE);
    const parallelCount = countRegex(sample, PARALLEL_CLAUSE_RE);
    const sensoryCount = countRegex(sample, SENSORY_ANCHOR_RE);

    const scale = 1000 / Math.max(250, sampleChars);
    const contrastivePer1k = contrastiveCount * scale;
    const emDashPer1k = emDashCount * scale;
    const hedgePer1k = hedgeCount * scale;
    const parallelPer1k = parallelCount * scale;
    const sensoryPer1k = sensoryCount * scale;

    let density = 'medium';
    if (
        (dialogueRatio < 0.2 && avgParagraphLen >= 90)
        || (dialogueRatio < 0.28 && avgParagraphLen >= 135)
        || (dialogueRatio < 0.14 && avgSentenceLen >= 34)
    ) {
        density = 'heavy';
    } else if (
        (dialogueRatio >= 0.58 && avgParagraphLen < 58 && sensoryPer1k < 1.8)
        || (dialogueRatio >= 0.68 && avgParagraphLen < 72)
    ) {
        density = 'light';
    }

    const syntaxLoad =
        contrastivePer1k * 1.4
        + Math.max(0, emDashPer1k - 2.5) * 0.65
        + hedgePer1k * 1.35
        + parallelPer1k * 1.05
        + Math.max(0, longSentenceRatio - 0.3) * 8;

    return {
        fullChars,
        sampleChars,
        endingShape,
        dialogueRatio,
        avgParagraphLen,
        avgSentenceLen,
        longSentenceRatio,
        density,
        contrastivePer1k,
        emDashPer1k,
        hedgePer1k,
        parallelPer1k,
        sensoryPer1k,
        syntaxLoad,
    };
}

function trailingStreak(arr, pred) {
    let n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (pred(arr[i])) n++;
        else break;
    }
    return n;
}

/**
 * Reads rhythm usage history on the active branch:
 * - `.extra[EXT_KEY]?.stage?.rhythm` (`key`)
 * - `.extra[EXT_KEY]?.injectionVerified`
 *
 * Rules:
 * - If the immediately preceding AI floor had a verified rhythm key (`injectionVerified === true`),
 *   that key enters strict cooldown (`cooldownKeys`) AND `globalCooldown = true` (at least 1 full floor
 *   of breathing room so we never nag back-to-back or repeat the previous floor's verified key).
 * - If two floors ago (`floors[n - 2]`) had a verified key, track it as `penultimateVerifiedKey`
 *   so when multiple issues compete after cooldown, we rotate to another angle rather than repeating.
 * - Unverified records (`injectionVerified !== true`) do NOT consume cooldown.
 */
function inspectRhythmHistory(floors) {
    const cooldownKeys = new Set();
    const recentVerifiedKeys = [];
    let lastUsedKey = '';
    let lastUsedVerified = false;
    let penultimateVerifiedKey = '';
    let globalCooldown = false;

    for (let i = 0; i < floors.length; i++) {
        const trace = floors[i].trace;
        const rhythmMeta = trace && typeof trace === 'object' ? trace?.stage?.rhythm : null;
        const rawKey = typeof rhythmMeta === 'string'
            ? rhythmMeta
            : (rhythmMeta && typeof rhythmMeta === 'object' ? rhythmMeta.key : '');
        const keyTag = sanitizeKeyTag(rawKey);
        const verified = Boolean(trace && trace.injectionVerified === true);

        if (keyTag && verified) {
            recentVerifiedKeys.push(keyTag);
        }

        if (i === floors.length - 1 && keyTag) {
            lastUsedKey = keyTag;
            lastUsedVerified = verified;
            if (verified) {
                cooldownKeys.add(keyTag);
                globalCooldown = true;
            }
        } else if (i === floors.length - 2 && keyTag && verified) {
            penultimateVerifiedKey = keyTag;
        }
    }

    return {
        lastUsedKey,
        lastUsedVerified,
        penultimateVerifiedKey,
        globalCooldown,
        cooldownKeys,
        recentVerifiedKeys,
    };
}

function pickCueVariant(key, seed) {
    const entry = RHYTHM_CATALOG[key];
    if (!entry || entry.cues.length === 0) return '';
    const idx = Math.abs(Math.floor(seed)) % entry.cues.length;
    return entry.cues[idx];
}

function emptyDecision(reason, metrics) {
    return {
        key: '',
        cue: '',
        reason,
        metrics,
    };
}

/**
 * Synchronous pure local rhythm detector & cooldown selector.
 *
 * @param {Array<object>} messages
 * @param {number} [windowSize=4]
 * @returns {{ key: string, cue: string, reason: string, metrics: object }}
 */
export function chooseRhythm(messages, windowSize = DEFAULT_WINDOW_SIZE) {
    try {
        const limit = clampWindowSize(windowSize);
        const floors = [];

        if (Array.isArray(messages)) {
            for (let i = messages.length - 1; i >= 0 && floors.length < limit; i--) {
                const msg = messages[i];
                if (!isAiMessage(msg)) continue;
                const { rawText, trace } = resolveMessageBranch(msg);
                const clean = cleanNarrative(rawText);
                if (!clean) continue;
                floors.push({ msg, clean, trace });
            }
        }
        floors.reverse();

        if (floors.length === 0) {
            return emptyDecision('暂无可用AI正文，不干预', {
                analyzedFloors: 0,
                windowSize: limit,
                cooldownActive: false,
                lastVerifiedKey: '',
                dominantIssue: 'none',
            });
        }

        const history = inspectRhythmHistory(floors);
        const floorStats = floors.map((f) => measureSingleFloor(f.clean));
        const properNounHints = collectProperNounHints(floors, messages);
        const repeatStats = analyzeCrossFloorRepeats(floors, properNounHints);

        const n = floorStats.length;
        let sumDialogue = 0;
        let sumParaLen = 0;
        let sumSentLen = 0;
        let sumLongSent = 0;
        let sumContrastive = 0;
        let sumEmDash = 0;
        let sumHedge = 0;
        let sumParallel = 0;
        let sumSensory = 0;
        let sumSyntaxLoad = 0;
        let maxFloorChars = 0;

        for (let i = 0; i < n; i++) {
            const s = floorStats[i];
            sumDialogue += s.dialogueRatio;
            sumParaLen += s.avgParagraphLen;
            sumSentLen += s.avgSentenceLen;
            sumLongSent += s.longSentenceRatio;
            sumContrastive += s.contrastivePer1k;
            sumEmDash += s.emDashPer1k;
            sumHedge += s.hedgePer1k;
            sumParallel += s.parallelPer1k;
            sumSensory += s.sensoryPer1k;
            sumSyntaxLoad += s.syntaxLoad;
            if (s.fullChars > maxFloorChars) maxFloorChars = s.fullChars;
        }

        const avgDialogueRatio = Number((sumDialogue / n).toFixed(3));
        const avgParagraphLen = Math.round(sumParaLen / n);
        const avgSentenceLen = Math.round(sumSentLen / n);
        const longSentenceRatio = Number((sumLongSent / n).toFixed(3));
        const contrastivePer1k = Number((sumContrastive / n).toFixed(2));
        const emDashPer1k = Number((sumEmDash / n).toFixed(2));
        const hedgePer1k = Number((sumHedge / n).toFixed(2));
        const parallelPer1k = Number((sumParallel / n).toFixed(2));
        const sensoryPer1k = Number((sumSensory / n).toFixed(2));
        const avgSyntaxLoad = Number((sumSyntaxLoad / n).toFixed(2));

        const poeticEndStreak = trailingStreak(floorStats, (s) => s.endingShape === 'poetic_zoomout');
        const questionEndStreak = trailingStreak(floorStats, (s) => s.endingShape === 'question_toss');
        const heavyDensityStreak = trailingStreak(floorStats, (s) => s.density === 'heavy');
        const lightDensityStreak = trailingStreak(floorStats, (s) => s.density === 'light');
        const latestStat = floorStats[n - 1];

        let densityLabel = 'medium';
        if (heavyDensityStreak >= 2 || (avgDialogueRatio < 0.2 && avgParagraphLen >= 92)) {
            densityLabel = 'heavy';
        } else if (lightDensityStreak >= 2 || (avgDialogueRatio >= 0.6 && avgParagraphLen < 60)) {
            densityLabel = 'light';
        }

        const baseMetrics = {
            analyzedFloors: n,
            windowSize: limit,
            maxFloorChars,
            latestEnding: latestStat.endingShape,
            poeticEndStreak,
            questionEndStreak,
            densityLabel,
            heavyDensityStreak,
            lightDensityStreak,
            avgDialogueRatio,
            avgParagraphLen,
            avgSentenceLen,
            longSentenceRatio,
            contrastivePer1k,
            emDashPer1k,
            hedgePer1k,
            parallelPer1k,
            sensoryPer1k,
            avgSyntaxLoad,
            repeatedClusters: repeatStats.repeatedClusterCount,
            latestRepeatClusters: repeatStats.latestClusterCount,
            repeatMaxSpread: repeatStats.maxFloorSpread,
            repeatRatePer1k: repeatStats.repeatRatePer1k,
            latestHasRepeat: repeatStats.latestHasRepeat,
            lastVerifiedKey: history.lastUsedVerified ? history.lastUsedKey : '',
            cooldownActive: history.globalCooldown,
            dominantIssue: 'none',
        };

        if (n < 2) {
            return emptyDecision('历史楼层不足两楼，暂不干预', baseMetrics);
        }

        // At least 1 full floor cooldown after any verified intervention on the immediately preceding AI floor.
        if (history.globalCooldown) {
            const label = RHYTHM_CATALOG[history.lastUsedKey]?.label || history.lastUsedKey;
            return emptyDecision(
                `上一楼已生效(${label})，本轮冷却留白`,
                { ...baseMetrics, dominantIssue: 'cooldown' },
            );
        }

        const candidates = [];

        if (poeticEndStreak >= 2) {
            const score = 1.25 + (poeticEndStreak - 2) * 0.45;
            candidates.push({
                key: 'ending_land',
                score,
                reason: `近${poeticEndStreak}楼连续以抽象抒情收尾，建议动作落地收笔`,
            });
        }

        if (questionEndStreak >= 2) {
            const score = 1.2 + (questionEndStreak - 2) * 0.45;
            candidates.push({
                key: 'ending_open',
                score,
                reason: `近${questionEndStreak}楼连续以问句抛球收尾，建议改为动作或表态收束`,
            });
        }

        if (heavyDensityStreak >= 2) {
            const extra = (avgParagraphLen >= 130 ? 0.25 : 0) + (avgDialogueRatio < 0.14 ? 0.25 : 0);
            const score = 1.15 + (heavyDensityStreak - 2) * 0.4 + extra;
            candidates.push({
                key: 'light_pace',
                score,
                reason: `近${heavyDensityStreak}楼段长偏密且对白偏少(${Math.round(avgDialogueRatio * 100)}%)，建议放轻段落节奏`,
            });
        }

        if (lightDensityStreak >= 3 && sensoryPer1k < 1.6) {
            const score = 1.05 + (lightDensityStreak - 3) * 0.3;
            candidates.push({
                key: 'dense_ground',
                score,
                reason: `近${lightDensityStreak}楼连续高密度纯对白且环境锚点偏少，建议补一点现场具象`,
            });
        }

        const stiffFloorCount = floorStats.filter((s) => s.syntaxLoad >= 4.2).length;
        if (stiffFloorCount >= 2 && latestStat.syntaxLoad >= 3.6 && avgSyntaxLoad >= 4.0) {
            const score = 1.1 + Math.min(0.85, (avgSyntaxLoad - 4.0) * 0.2);
            candidates.push({
                key: 'clean_syntax',
                score,
                reason: `近${stiffFloorCount}楼归一化转折/修饰句式偏密(负荷${avgSyntaxLoad})，建议改用利落直陈短句`,
            });
        }

        const strongRepeat =
            (repeatStats.spread3LatestCount >= 2)
            || (n >= 3 && repeatStats.latestClusterCount >= 4 && repeatStats.repeatRatePer1k >= 0.75)
            || (n >= 3 && repeatStats.latestHasRepeat && repeatStats.repeatedClusterCount >= 6 && repeatStats.repeatRatePer1k >= 0.85);

        if (strongRepeat) {
            const score =
                1.08
                + Math.min(0.45, Math.max(0, repeatStats.spread3LatestCount - 1) * 0.14)
                + (repeatStats.repeatedClusterCount >= 6 ? 0.1 : 0);
            candidates.push({
                key: 'fresh_texture',
                score,
                reason: `跨${n}楼检测到${repeatStats.repeatedClusterCount}组重复描写片段(最高跨${repeatStats.maxFloorSpread}楼)，建议换角度取材`,
            });
        }

        if (candidates.length === 0) {
            return emptyDecision(`近${n}楼节奏自然均衡，无需干预`, baseMetrics);
        }

        // Mild rotation preference when a key was already verified 2 floors ago and another issue also needs attention.
        for (let i = 0; i < candidates.length; i++) {
            if (candidates[i].key === history.penultimateVerifiedKey) {
                candidates[i].effectiveScore = candidates[i].score * 0.85;
            } else {
                candidates[i].effectiveScore = candidates[i].score;
            }
        }

        candidates.sort((a, b) => b.effectiveScore - a.effectiveScore);
        let picked = null;
        for (let i = 0; i < candidates.length; i++) {
            if (!history.cooldownKeys.has(candidates[i].key)) {
                picked = candidates[i];
                break;
            }
        }

        if (!picked) {
            return emptyDecision('候选提示均在冷却中，本轮跳过干预', {
                ...baseMetrics,
                dominantIssue: candidates[0].key,
            });
        }

        const seed = n * 7 + avgParagraphLen + repeatStats.repeatedClusterCount * 3 + history.recentVerifiedKeys.length;
        const cue = pickCueVariant(picked.key, seed);

        return {
            key: picked.key,
            cue,
            reason: picked.reason,
            metrics: {
                ...baseMetrics,
                dominantIssue: picked.key,
                selectedScore: Number(picked.score.toFixed(2)),
            },
        };
    } catch {
        return emptyDecision('本地节奏检测降级，本轮不干预', {
            analyzedFloors: 0,
            windowSize: DEFAULT_WINDOW_SIZE,
            cooldownActive: false,
            lastVerifiedKey: '',
            dominantIssue: 'error_fallback',
        });
    }
}

/**
 * Pure read-only post-turn observation on ONE real AI floor and the previously chosen rhythm object.
 * Returns a short Chinese observational summary without making causal claims.
 *
 * @param {object|string} message
 * @param {object|string|null|undefined} rhythm
 * @returns {string}
 */
export function auditRhythm(message, rhythm) {
    try {
        if (message && typeof message === 'object' && !isAiMessage(message)) {
            return '非AI楼层，未作正文观测';
        }

        const rawText = typeof message === 'string'
            ? message
            : resolveMessageBranch(message).rawText;
        const clean = cleanNarrative(rawText);

        if (!clean) {
            return '本楼无可观测正文';
        }

        const stats = measureSingleFloor(clean);
        const rawKey = typeof rhythm === 'string'
            ? rhythm
            : (rhythm && typeof rhythm === 'object' ? rhythm.key : '');
        const key = sanitizeKeyTag(rawKey);

        const endingTag = stats.endingShape === 'poetic_zoomout'
            ? '抽象抒情收尾'
            : stats.endingShape === 'question_toss'
                ? '问句收尾'
                : '动作/对白落地收尾';

        const densityTag = stats.density === 'heavy'
            ? '段落偏密'
            : stats.density === 'light'
                ? '对白轻快'
                : '疏密适中';

        const dialoguePct = Math.round(stats.dialogueRatio * 100);
        const avgPara = Math.round(stats.avgParagraphLen);

        if (!key || !VALID_KEYS.has(key)) {
            return `未干预｜本楼呈${endingTag}，${densityTag}（对白${dialoguePct}%，均段${avgPara}字）`;
        }

        const label = RHYTHM_CATALOG[key].label;
        switch (key) {
            case 'ending_land':
                return `已提示[${label}]｜本楼实测${endingTag}（均段${avgPara}字）`;

            case 'ending_open':
                return `已提示[${label}]｜本楼实测${endingTag}（对白${dialoguePct}%）`;

            case 'light_pace':
                return `已提示[${label}]｜本楼实测${densityTag}（对白${dialoguePct}%，均段${avgPara}字）`;

            case 'dense_ground':
                return `已提示[${label}]｜本楼实测${densityTag}，感官锚点${stats.sensoryPer1k.toFixed(1)}/千字（均段${avgPara}字）`;

            case 'clean_syntax':
                return `已提示[${label}]｜本楼实测句式负荷${stats.syntaxLoad.toFixed(1)}，均句${Math.round(stats.avgSentenceLen)}字`;

            case 'fresh_texture':
                return `已提示[${label}]｜本楼实测${densityTag}、${endingTag}（感官锚点${stats.sensoryPer1k.toFixed(1)}/千字）`;

            default:
                return `本楼呈${endingTag}，${densityTag}（对白${dialoguePct}%，均段${avgPara}字）`;
        }
    } catch {
        return '本楼节奏观测降级';
    }
}
