import { EXT_KEY } from './constants.js';
import {
    getContext,
    getSettings,
    saveSettings,
    getChatStore,
    saveChatStore,
    isEffectiveEnabled,
} from './state.js';
import { detectEcosystem } from './ecosystem_bridge.js';
import { getAvailableConnectionProfiles } from './llm_client.js';
import { runManualBackfill, cancelBookkeeperRun } from './bookkeeper_queue.js';

const BANNER_ID = 'sd-live-status-banner';
let currentStopCallback = null;

/**
 * Escapes HTML entities safely for DOM rendering.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Loads `settings.html` relative to module location so install path depth never breaks loading.
 * @returns {Promise<string>}
 */
async function loadSettingsHtml() {
    const htmlUrl = new URL('../settings.html', import.meta.url);
    const resp = await fetch(htmlUrl);
    if (!resp.ok) {
        throw new Error(`Failed to load settings.html (${resp.status})`);
    }
    return await resp.text();
}

/**
 * Populates the 3 Connection Profile `<select>` controls dynamically.
 */
function populateProfileSelects() {
    if (typeof document === 'undefined') return;
    const profiles = getAvailableConnectionProfiles();
    const settings = getSettings();

    const pairs = [
        ['sd_director_profile', settings.directorProfile || 'inherit'],
        ['sd_npc_profile', settings.npcSandboxProfile || 'inherit'],
        ['sd_bookkeeper_profile', settings.bookkeeperProfile || 'inherit'],
    ];

    for (const [id, currentVal] of pairs) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.innerHTML = '';

        const inheritOpt = document.createElement('option');
        inheritOpt.value = 'inherit';
        inheritOpt.textContent = '跟随当前激活连接 (inherit)';
        el.appendChild(inheritOpt);

        let found = currentVal === 'inherit';
        for (const p of profiles) {
            const opt = document.createElement('option');
            opt.value = p.id;
            const modelTag = p.model ? ` [${p.model}]` : '';
            opt.textContent = `${p.name}${modelTag}`;
            el.appendChild(opt);
            if (p.id === currentVal) found = true;
        }

        el.value = found ? currentVal : 'inherit';
    }
}

/**
 * Synchronizes extension & per-chat settings onto DOM inputs.
 */
export function syncSettingsToDom() {
    if (typeof document === 'undefined') return;
    const settings = getSettings();
    const store = getChatStore();

    populateProfileSelects();

    const setChecked = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(val);
    };
    const setValue = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val == null ? '' : String(val);
    };

    setChecked('sd_enabled', settings.enabled);
    setValue('sd_chat_override', store.chat_enabled === true ? 'on' : store.chat_enabled === false ? 'off' : 'default');

    setChecked('sd_enable_role1', settings.enableRole1Director);
    setValue('sd_director_effort', settings.directorThinkingEffort);
    setValue('sd_posture', settings.delegationPosture);
    setChecked('sd_scan_wi', settings.scanUntriggeredWorldInfo);
    setChecked('sd_review_before_write', settings.reviewBeforeWrite);
    setValue('sd_max_brief_chars', settings.maxBriefChars);

    setChecked('sd_enable_role2', settings.enableRole2Override);
    setValue('sd_role2_model', settings.role2ModelOverride);
    setValue('sd_role2_rotate', settings.role2RotateEvery);
    setValue('sd_role2_effort', settings.role2ReasoningEffort);

    setChecked('sd_enable_detox', settings.enableContextDetox);
    setValue('sd_detox_keep', settings.detoxKeepRecent);
    setValue('sd_detox_step', settings.detoxBatchStep);
    setChecked('sd_protect_wi_depth', settings.protectWorldInfoDepth);
    setChecked('sd_reuse_qvink', settings.reuseQvinkSummaries);
    setChecked('sd_enable_bookkeeper', settings.enableAsyncBookkeeper);
    setValue('sd_bookkeeper_batch', settings.bookkeeperBatchSize);

    setChecked('sd_enable_cadence', settings.enableCadenceTelemetry);
    setValue('sd_cadence_window', settings.cadenceWindow);

    setChecked('sd_enable_npc', settings.enableNpcSandbox);
    setValue('sd_max_npc', settings.maxNpcAgents);
    setValue('sd_npc_effort', settings.npcThinkingEffort);
    setValue('sd_max_concurrency', settings.maxConcurrency);

    setChecked('sd_yield_stepped', settings.autoYieldSteppedThinking);
    setChecked('sd_yield_amily2', settings.autoYieldAmily2Detox);
    setValue('sd_custom_framing', settings.customFramingNote);

    const cacheCountEl = document.getElementById('sd_detox_cache_count');
    if (cacheCountEl) {
        const count = Object.keys(store.detox_by_hash || {}).length;
        cacheCountEl.textContent = `当前聊天已缓存 ${count} 条脱毒事实摘要`;
    }

    const statusBadge = document.getElementById('sd_effective_badge');
    if (statusBadge) {
        const active = isEffectiveEnabled();
        statusBadge.textContent = active ? '当前聊天：已启用' : '当前聊天：已关闭';
        statusBadge.className = `sd-badge ${active ? 'sd-badge-ok' : 'sd-badge-muted'}`;
    }
}

/**
 * Refreshes live Ecosystem Synergy & Conflict badges inside settings drawer.
 */
export function refreshEcosystemBadges() {
    if (typeof document === 'undefined') return;
    const container = document.getElementById('sd_eco_badges');
    if (!container) return;

    const eco = detectEcosystem();
    const settings = getSettings();
    const badges = [];

    if (eco.stMemoryEnhancement?.present) {
        const modeText = eco.stMemoryEnhancement.stepByStep ? '分步独立API·协同错峰10s' : '内联填表·协同保标签';
        badges.push({ label: `记忆表格 (${modeText})`, cls: 'sd-badge-synergy' });
    }
    if (eco.mvu?.present) {
        badges.push({ label: 'MVU 变量·只读协同', cls: 'sd-badge-synergy' });
    }
    if (eco.guidedGenerations?.present) {
        badges.push({ label: `Guided (${eco.guidedGenerations.guideCount}条引导·协同)`, cls: 'sd-badge-synergy' });
    }
    if (eco.memoryBooks?.present) {
        badges.push({ label: 'MemoryBooks·世界书协同', cls: 'sd-badge-synergy' });
    }
    if (eco.qvinkMemory?.present) {
        const qLabel = settings.reuseQvinkSummaries
            ? 'qvink_memory·复用摘要/避让忽略标'
            : 'qvink_memory·避让忽略标';
        badges.push({ label: qLabel, cls: 'sd-badge-synergy' });
    }
    if (eco.steppedThinking?.present) {
        const stCls = eco.steppedThinking.enabled
            ? (settings.autoYieldSteppedThinking ? 'sd-badge-warn' : 'sd-badge-danger')
            : 'sd-badge-muted';
        const stText = eco.steppedThinking.enabled
            ? (settings.autoYieldSteppedThinking ? 'SteppedThinking·已自动避让Role1' : 'SteppedThinking·可能双重前置思考')
            : 'SteppedThinking·未开启';
        badges.push({ label: stText, cls: stCls });
    }
    if (eco.amily2?.present) {
        const amCls = settings.autoYieldAmily2Detox ? 'sd-badge-warn' : 'sd-badge-danger';
        const amText = settings.autoYieldAmily2Detox
            ? 'Amily2·已自动避让脱毒'
            : 'Amily2·注意楼层隐藏冲突';
        badges.push({ label: amText, cls: amCls });
    }

    if (badges.length === 0) {
        badges.push({ label: '未检测到其他记忆/导演插件（独立运行）', cls: 'sd-badge-muted' });
    }

    container.innerHTML = badges
        .map((b) => `<span class="sd-badge ${b.cls}">${escapeHtml(b.label)}</span>`)
        .join('');
}

/**
 * Binds all settings inputs and action buttons once after settings HTML is mounted.
 */
function bindSettingsEvents() {
    if (typeof document === 'undefined') return;

    const bindCheckbox = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            const s = getSettings();
            s[key] = Boolean(el.checked);
            saveSettings();
            syncSettingsToDom();
            refreshEcosystemBadges();
        });
    };

    const bindValue = (id, key, transform = (v) => v) => {
        const el = document.getElementById(id);
        if (!el) return;
        const handler = () => {
            const s = getSettings();
            s[key] = transform(el.value);
            saveSettings();
        };
        el.addEventListener('change', handler);
        if (el.tagName === 'TEXTAREA' || el.type === 'text') {
            el.addEventListener('input', handler);
        }
    };

    const toInt = (min, max, fallback) => (v) => {
        const n = parseInt(v, 10);
        if (Number.isNaN(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    };

    bindCheckbox('sd_enabled', 'enabled');
    bindCheckbox('sd_enable_role1', 'enableRole1Director');
    bindValue('sd_director_profile', 'directorProfile');
    bindValue('sd_director_effort', 'directorThinkingEffort');
    bindValue('sd_posture', 'delegationPosture');
    bindCheckbox('sd_scan_wi', 'scanUntriggeredWorldInfo');
    bindCheckbox('sd_review_before_write', 'reviewBeforeWrite');
    bindValue('sd_max_brief_chars', 'maxBriefChars', toInt(400, 8000, 2800));

    bindCheckbox('sd_enable_role2', 'enableRole2Override');
    bindValue('sd_role2_model', 'role2ModelOverride', (v) => String(v || '').trim());
    bindValue('sd_role2_rotate', 'role2RotateEvery', toInt(0, 100, 0));
    bindValue('sd_role2_effort', 'role2ReasoningEffort');

    bindCheckbox('sd_enable_detox', 'enableContextDetox');
    bindValue('sd_detox_keep', 'detoxKeepRecent', toInt(1, 30, 4));
    bindValue('sd_detox_step', 'detoxBatchStep', toInt(1, 20, 5));
    bindCheckbox('sd_protect_wi_depth', 'protectWorldInfoDepth');
    bindCheckbox('sd_reuse_qvink', 'reuseQvinkSummaries');
    bindCheckbox('sd_enable_bookkeeper', 'enableAsyncBookkeeper');
    bindValue('sd_bookkeeper_profile', 'bookkeeperProfile');
    bindValue('sd_bookkeeper_batch', 'bookkeeperBatchSize', toInt(1, 10, 4));

    bindCheckbox('sd_enable_cadence', 'enableCadenceTelemetry');
    bindValue('sd_cadence_window', 'cadenceWindow', toInt(2, 10, 4));

    bindCheckbox('sd_enable_npc', 'enableNpcSandbox');
    bindValue('sd_npc_profile', 'npcSandboxProfile');
    bindValue('sd_max_npc', 'maxNpcAgents', toInt(1, 3, 2));
    bindValue('sd_npc_effort', 'npcThinkingEffort');
    bindValue('sd_max_concurrency', 'maxConcurrency', toInt(1, 4, 2));

    bindCheckbox('sd_yield_stepped', 'autoYieldSteppedThinking');
    bindCheckbox('sd_yield_amily2', 'autoYieldAmily2Detox');
    bindValue('sd_custom_framing', 'customFramingNote');

    const chatOverrideEl = document.getElementById('sd_chat_override');
    if (chatOverrideEl) {
        chatOverrideEl.addEventListener('change', () => {
            const store = getChatStore();
            const val = chatOverrideEl.value;
            store.chat_enabled = val === 'on' ? true : val === 'off' ? false : null;
            saveChatStore();
            syncSettingsToDom();
        });
    }

    const backfillBtn = document.getElementById('sd_btn_backfill');
    const cancelBackfillBtn = document.getElementById('sd_btn_cancel_backfill');
    const progressEl = document.getElementById('sd_backfill_progress');

    if (backfillBtn) {
        backfillBtn.addEventListener('click', async () => {
            backfillBtn.disabled = true;
            if (cancelBackfillBtn) cancelBackfillBtn.style.display = 'inline-block';
            if (progressEl) progressEl.textContent = '正在扫描历史楼层...';
            try {
                const res = await runManualBackfill((p) => {
                    if (!progressEl) return;
                    if (typeof p === 'string') {
                        progressEl.textContent = p;
                    } else if (p && typeof p === 'object') {
                        const note = p.message || p.status || '';
                        progressEl.textContent = `脱毒进度：${p.done ?? 0} / ${p.total ?? 0}${note ? ` (${note})` : ''}`;
                    }
                });
                if (progressEl) {
                    const saved = res?.done ?? res?.summarized ?? res?.processed ?? 0;
                    progressEl.textContent = `补全完成（新增 ${saved} 条事实摘要）`;
                }
            } catch (err) {
                if (progressEl) progressEl.textContent = `补全中断：${err?.message || err}`;
            } finally {
                backfillBtn.disabled = false;
                if (cancelBackfillBtn) cancelBackfillBtn.style.display = 'none';
                syncSettingsToDom();
            }
        });
    }

    if (cancelBackfillBtn) {
        cancelBackfillBtn.addEventListener('click', () => {
            cancelBookkeeperRun('user_cancelled_backfill');
            if (progressEl) progressEl.textContent = '已取消后台补全';
        });
    }

    const clearBtn = document.getElementById('sd_btn_clear_detox');
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            const store = getChatStore();
            store.detox_by_hash = {};
            saveChatStore();
            syncSettingsToDom();
            if (progressEl) progressEl.textContent = '已清空当前聊天脱毒缓存';
        });
    }

    const refreshBtn = document.getElementById('sd_btn_refresh_eco');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
            syncSettingsToDom();
            refreshEcosystemBadges();
        });
    }
}

/**
 * Mounts the settings drawer into SillyTavern `#extensions_settings2` (fallback `#extensions_settings`).
 */
export async function initUi() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('sd_settings_root')) {
        syncSettingsToDom();
        refreshEcosystemBadges();
        return;
    }

    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;

    const html = await loadSettingsHtml();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    while (wrapper.firstChild) {
        host.appendChild(wrapper.firstChild);
    }

    bindSettingsEvents();
    syncSettingsToDom();
    refreshEcosystemBadges();
}

/**
 * Shows a compact floating live status banner during pre-generation orchestration.
 * @param {string} text
 * @param {Function} [onStop]
 */
export function showLiveStatusBanner(text, onStop = null) {
    if (typeof document === 'undefined' || !document.body) return;
    currentStopCallback = typeof onStop === 'function' ? onStop : null;

    let banner = document.getElementById(BANNER_ID);
    if (!banner) {
        banner = document.createElement('div');
        banner.id = BANNER_ID;
        banner.className = 'sd-live-banner';
        banner.innerHTML = `
            <span class="sd-live-dot"></span>
            <span class="sd-live-text"></span>
            <button type="button" class="sd-live-stop menu_button">跳过/停止</button>
        `;
        const stopBtn = banner.querySelector('.sd-live-stop');
        stopBtn?.addEventListener('click', () => {
            if (typeof currentStopCallback === 'function') {
                currentStopCallback();
            }
            hideLiveStatusBanner();
        });
        document.body.appendChild(banner);
    }

    const textEl = banner.querySelector('.sd-live-text');
    if (textEl) textEl.textContent = text;
    banner.style.display = 'flex';
}

/**
 * Updates live banner message text.
 * @param {string} text
 */
export function updateLiveStatusBanner(text) {
    if (typeof document === 'undefined') return;
    const banner = document.getElementById(BANNER_ID);
    const textEl = banner?.querySelector('.sd-live-text');
    if (textEl) textEl.textContent = text;
}

/**
 * Hides the floating live status banner.
 */
export function hideLiveStatusBanner() {
    currentStopCallback = null;
    if (typeof document === 'undefined') return;
    const banner = document.getElementById(BANNER_ID);
    if (banner) {
        banner.style.display = 'none';
    }
}

/**
 * Optional "Director Pause / Review Before Write" popup.
 * Returns edited brief string if confirmed, or `''` if skipped/cancelled.
 *
 * @param {string} briefText
 * @param {object} trace
 * @returns {Promise<string>}
 */
export async function showReviewPopup(briefText, trace) {
    const ctx = getContext();
    if (typeof document === 'undefined' || !ctx?.callGenericPopup) {
        return briefText;
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'sd-review-popup';

    const metaLines = [];
    if (trace?.detox?.active) {
        metaLines.push(`脱毒替换 ${trace.detox.swappedCount + trace.detox.reusedQvinkCount} 楼（待补 ${trace.detox.missCount}）`);
    }
    if (trace?.director?.plan?.action) {
        metaLines.push(`幕后决策: ${trace.director.plan.action}`);
    }
    if (trace?.npc?.impulses?.length) {
        metaLines.push(`盲演NPC: ${trace.npc.impulses.map((x) => x.name).join('、')}`);
    }

    wrapper.innerHTML = `
        <div class="sd-review-header">
            <strong>Story Director · 开写前审核</strong>
            <div class="sd-review-meta">${escapeHtml(metaLines.join(' · ') || '幕后简报已就绪')}</div>
        </div>
        <p class="sd-review-hint">可直接删改以下将注入前台主笔的幕后参考；点“取消”将跳过注入直接原样开写。</p>
        <textarea class="sd-review-textarea text_pole" rows="12"></textarea>
    `;

    const textarea = wrapper.querySelector('textarea');
    if (textarea) textarea.value = briefText || '';

    const confirmType = ctx.POPUP_TYPE?.CONFIRM ?? 2;
    const result = await ctx.callGenericPopup(wrapper, confirmType, '', {
        okButton: '采用并开写',
        cancelButton: '跳过简报直接写',
        wide: true,
        large: true,
    });

    const isOk = result === true || result === (ctx.POPUP_RESULT?.AFFIRMATIVE ?? 1);
    if (!isOk) {
        return '';
    }
    return textarea ? textarea.value.trim() : briefText;
}

/**
 * Renders or updates a sleek collapsible `.sd-trace-card` on the target rendered message DOM.
 * Pure visual attachment — never modifies message text or prompt history.
 *
 * @param {number} mesId
 * @param {object|null} trace
 */
export function renderTraceCardOnMessage(mesId, trace) {
    if (typeof document === 'undefined' || mesId == null || mesId < 0) return;
    if (!trace || typeof trace !== 'object') return;

    const mesTextEl = document.querySelector(`.mes[mesid="${mesId}"] .mes_text`);
    if (!mesTextEl) return;

    let card = mesTextEl.parentElement?.querySelector(`.sd-trace-card[data-sd-mesid="${mesId}"]`);
    if (!card) {
        card = document.createElement('details');
        card.className = 'sd-trace-card';
        card.setAttribute('data-sd-mesid', String(mesId));
        mesTextEl.insertAdjacentElement('afterend', card);
    }

    const summaryChips = [];
    if (trace.director?.plan?.action) {
        summaryChips.push(`幕后:${trace.director.plan.action}`);
    } else if (trace.director?.skipped) {
        summaryChips.push(`幕后:跳过(${trace.director.reason || ''})`);
    }
    if (trace.detox?.active) {
        summaryChips.push(`脱毒:${trace.detox.swappedCount + trace.detox.reusedQvinkCount}楼`);
    }
    if (trace.cadence?.positiveDirectives?.length) {
        summaryChips.push(`节奏:${trace.cadence.positiveDirectives.length}项`);
    }
    if (trace.npc?.impulses?.length) {
        summaryChips.push(`盲演:${trace.npc.impulses.map((x) => x.name).join('/')}`);
    }
    if (trace.onstageOverride?.model || trace.onstageOverride?.reasoningEffort) {
        summaryChips.push(`前台微调:${trace.onstageOverride.model || '同模型'}/${trace.onstageOverride.reasoningEffort || '默认'}`);
    }

    const bodyParts = [];
    if (trace.cadence?.summaryLine) {
        bodyParts.push(`<div class="sd-trace-row"><strong>节奏遥测：</strong>${escapeHtml(trace.cadence.summaryLine)}</div>`);
    }
    if (trace.cadence?.positiveDirectives?.length) {
        bodyParts.push(
            `<div class="sd-trace-row"><strong>正向结构指令：</strong><ul>${trace.cadence.positiveDirectives.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul></div>`,
        );
    }
    if (trace.director?.plan?.reason) {
        bodyParts.push(`<div class="sd-trace-row"><strong>幕后判定：</strong>${escapeHtml(trace.director.plan.reason)}</div>`);
    }
    if (trace.director?.plan?.conflict_hard_bone) {
        bodyParts.push(`<div class="sd-trace-row"><strong>冲突硬骨头：</strong>${escapeHtml(trace.director.plan.conflict_hard_bone)}</div>`);
    }
    if (trace.npc?.impulses?.length) {
        const npcHtml = trace.npc.impulses.map((imp) => (
            `<li><strong>${escapeHtml(imp.name)}</strong>：${escapeHtml(imp.gut_reaction)}`
            + (imp.blunt_line_or_action ? ` ｜ <em>${escapeHtml(imp.blunt_line_or_action)}</em>` : '')
            + `</li>`
        )).join('');
        bodyParts.push(`<div class="sd-trace-row"><strong>盲演原始冲动：</strong><ul>${npcHtml}</ul></div>`);
    }
    if (trace.briefChars > 0) {
        bodyParts.push(`<div class="sd-trace-row sd-trace-muted">注入幕后简报 ${trace.briefChars} 字（depth=1, role=USER, 用后即焚）</div>`);
    }

    card.innerHTML = `
        <summary>Story Director · ${escapeHtml(summaryChips.join(' · ') || EXT_KEY)}</summary>
        <div class="sd-trace-body">${bodyParts.join('') || '<div class="sd-trace-muted">本轮无额外注入</div>'}</div>
    `;
}
