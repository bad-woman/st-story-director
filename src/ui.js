import { parseSeats } from './stage.js';
import { routeWarning } from './prewrite.js';
import { EXT_DISPLAY_NAME } from './constants.js';
import {
    getContext,
    getSettings,
    saveSettings,
    resetSettingsToDefault,
    getChatStore,
    saveChatStore,
    isEffectiveEnabled,
    getCustomApis,
    getCustomApiById,
    upsertCustomApi,
    deleteCustomApi,
    getAllDetoxEntries,
    getLastBookkeeperTrace,
    getLastTrace,
    getTraceHistory,
} from './state.js';
import { detectEcosystem } from './ecosystem_bridge.js';
import {
    getAvailableConnectionProfiles,
    normalizeApiBaseUrl,
    fetchCustomApiModels,
    testCustomApiConnection,
    testRoleConnection,
    describeRouteLabel,
    getCurrentTavernModelName,
} from './llm_client.js';
import { runManualBackfill, cancelBookkeeperRun } from './bookkeeper_queue.js';

const BANNER_ID = 'sd-live-status-banner';
let currentStopCallback = null;
let dryTestRunner = null;
let formFetchedModels = [];
let activeTab = 'pipeline';
let selectedLogIndex = 0;
const apiCardStatusMap = new Map();

const TAB_KEYS = ['pipeline', 'logs', 'apis', 'advanced'];

const ROLE_CONFIGS = [
    {
        key: 'director',
        label: '第 1 步导演策划',
        profileSettingKey: 'directorProfile',
        modelSettingKey: 'directorModel',
        profileSelectId: 'sd_director_profile',
        modelInputId: 'sd_director_model',
        modelSelectId: 'sd_director_model_select',
        datalistId: 'sd_director_models_list',
        fetchBtnId: 'sd_btn_fetch_director_models',
        testBtnId: 'sd_btn_test_director',
        gotoApiBtnId: 'sd_btn_goto_api_director',
        statusId: 'sd_director_test_status',
    },
    {
        key: 'npc',
        label: '第 2 步角色演练',
        profileSettingKey: 'npcSandboxProfile',
        modelSettingKey: 'npcModel',
        profileSelectId: 'sd_npc_profile',
        modelInputId: 'sd_npc_model',
        modelSelectId: 'sd_npc_model_select',
        datalistId: 'sd_npc_models_list',
        fetchBtnId: 'sd_btn_fetch_npc_models',
        testBtnId: 'sd_btn_test_npc',
        gotoApiBtnId: 'sd_btn_goto_api_npc',
        statusId: 'sd_npc_test_status',
    },
    {
        key: 'bookkeeper',
        label: '第 4 步旧楼整理',
        profileSettingKey: 'bookkeeperProfile',
        modelSettingKey: 'bookkeeperModel',
        profileSelectId: 'sd_bookkeeper_profile',
        modelInputId: 'sd_bookkeeper_model',
        modelSelectId: 'sd_bookkeeper_model_select',
        datalistId: 'sd_bookkeeper_models_list',
        fetchBtnId: 'sd_btn_fetch_bookkeeper_models',
        testBtnId: 'sd_btn_test_bookkeeper',
        gotoApiBtnId: 'sd_btn_goto_api_bookkeeper',
        statusId: 'sd_bookkeeper_test_status',
    },
];

/**
 * Registers the pipeline dry-test runner callback (injected from `index.js` without circular imports).
 * @param {(onProgress?: (msg: string) => void) => Promise<any>} fn
 */
export function setDryTestRunner(fn) {
    dryTestRunner = typeof fn === 'function' ? fn : null;
}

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
 * Deduplicates and cleans a model name array while preserving order.
 * @param {string[]} list
 * @returns {string[]}
 */
function uniqueModels(list) {
    const out = [];
    const seen = new Set();
    for (const item of list || []) {
        const m = String(item || '').trim();
        if (!m || seen.has(m)) continue;
        seen.add(m);
        out.push(m);
    }
    return out;
}

/**
 * Formats a millisecond duration into human-friendly Chinese text.
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '0ms';
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(1)}s`;
}

/**
 * Formats a timestamp to HH:MM:SS.
 * @param {number} ts
 * @returns {string}
 */
function formatClockTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Formats a test result message cleanly with latency when not already present.
 * @param {{ ok?: boolean, message?: string, error?: string, latencyMs?: number }} res
 * @returns {string}
 */
function formatTestResult(res) {
    const base = String(res?.message || res?.error || (res?.ok ? '连接正常' : '连接失败')).trim();
    const hasLatency = /\d+\s*ms/i.test(base) || /\d+(?:\.\d+)?\s*秒/.test(base);
    if (res?.ok && typeof res?.latencyMs === 'number' && res.latencyMs > 0 && !hasLatency) {
        return `${base}（耗时 ${res.latencyMs}ms）`;
    }
    return base;
}

/**
 * Derives a readable fallback API name from its URL when user leaves name blank.
 * @param {string} baseUrl
 * @returns {string}
 */
function deriveApiName(baseUrl) {
    try {
        const parsed = new URL(baseUrl);
        return parsed.host || '自定义接口';
    } catch {
        return '自定义接口';
    }
}

/**
 * Shortens a route label or model name for the compact top pipeline bar.
 * @param {string} label
 * @returns {string}
 */
function compactFlowModel(label) {
    const raw = String(label || '').trim();
    if (!raw) return '酒馆默认';
    const parts = raw.split('/').map((s) => s.trim()).filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : raw;
    if (tail.length <= 16) return tail;
    return `${tail.slice(0, 15)}…`;
}

/**
 * Sets inline status box styling (`ok` | `err` | `warn` | `info` | `none`).
 * @param {HTMLElement|null} el
 * @param {'ok'|'err'|'warn'|'info'|'none'} state
 * @param {string} text
 * @param {string} baseClass
 */
function setStatusBox(el, state, text, baseClass = 'sd-inline-status') {
    if (!el) return;
    if (state === 'none' || !text) {
        el.style.display = 'none';
        el.textContent = '';
        el.className = baseClass;
        return;
    }
    const cls = state === 'ok'
        ? 'sd-status-ok'
        : state === 'err'
            ? 'sd-status-err'
            : state === 'warn'
                ? 'sd-status-warn'
                : 'sd-status-info';
    el.className = `${baseClass} ${cls}`;
    el.textContent = text;
    el.style.display = 'block';
}

/**
 * Translates thinking effort code into plain Chinese label.
 * @param {string} effort
 * @returns {string}
 */
function formatEffortLabel(effort) {
    const map = {
        minimal: '极低思考',
        low: '低思考',
        medium: '中思考',
    };
    return map[effort] || '默认思考';
}

/**
 * Translates internal skip reasons to user-friendly Chinese.
 * @param {string} reason
 * @returns {string}
 */
function formatSkipReason(reason) {
    if (reason === 'disabled') return '已关闭';
    if (reason === 'yielded_to_stepped_thinking') return '已避让 Stepped Thinking';
    if (reason === 'no_director_nomination') return '等待导演召唤（本轮未点名）';
    return reason || '已跳过';
}

/**
 * Translates NPC target source code to plain Chinese.
 * @param {string} source
 * @returns {string}
 */
function formatNpcSource(source) {
    if (source === 'director') return '第 1 步导演提名';
    if (source === 'roster') return '手动指定角色';
    if (source === 'auto') return '自动识别出场角色';
    return '无目标';
}

/**
 * Translates injection verification method into badge text + class + optional advice.
 * @param {object} trace
 * @returns {{ cls: string, label: string, advice: string }}
 */
function describeInjectionStatus(trace) {
    const method = String(trace?.injectionMethod || '');
    if (trace?.type === 'dry_test' || method === 'dry_test_only') {
        return {
            cls: 'sd-badge-synergy',
            label: '试跑预览（未发送消息，仅预览剧本备忘）',
            advice: '',
        };
    }
    const labels = { preset_slot:'已放入预设系统插槽', budget_skip:'估算余量不足，未插入',
        slot_missing:'未命中系统插槽，未插入', review_overflow:'审核后超限，未插入', unverified:'无法核验出站位置',
        prompt_ready_splice:'已在玩家消息前插入', core_chat_direct:'已在出站消息中核验直插内容', extension_prompt:'已核验出站内容' };
    if (labels[method]) return {cls:trace.injectionVerified ? 'sd-badge-ok' : 'sd-badge-warn', label: labels[method], advice:''};
    if (trace?.injectionVerified) {
        if (method === 'core_chat_direct') {
            return {
                cls: 'sd-badge-ok',
                label: '已确认送达主笔请求（直插兼容模式）',
                advice: '',
            };
        }
        if (method === 'prompt_ready_splice') {
            return {
                cls: 'sd-badge-ok',
                label: '已确认送达主笔请求（直插兜底）',
                advice: '',
            };
        }
        return {
            cls: 'sd-badge-ok',
            label: '已确认送达主笔请求（扩展提示词）',
            advice: '',
        };
    }
    if (method === 'unverified_suggest_compat' || (trace?.briefChars > 0 && method !== 'pending')) {
        return {
            cls: 'sd-badge-warn',
            label: '未确认送达主笔请求',
            advice: '当前酒馆或预设可能未读取扩展提示词，建议切到「兼容与高级」开启「类酒馆直插兼容模式」。',
        };
    }
    if (method === 'pending') {
        return {
            cls: 'sd-badge-muted',
            label: '等待主笔请求组装中',
            advice: '',
        };
    }
    return {
        cls: 'sd-badge-muted',
        label: '本轮无额外剧本备忘',
        advice: '',
    };
}

/**
 * Translates internal or network error codes to clear plain Chinese.
 * @param {string|null|undefined} err
 * @param {boolean} refused
 * @returns {string}
 */
function formatDirectorError(err, refused) {
    const raw = String(err || '').trim();
    if (refused) {
        if (!raw || raw === 'empty') return '模型返回了空白内容';
        if (raw === 'soft_refusal_prefix' || raw === 'policy_boilerplate') {
            return '模型触发内容审核拒绝回答（可在「兼容与高级」补充虚构创作说明，或换一个模型）';
        }
        if (raw.startsWith('blocked:')) {
            return `模型内容审核拦截（${raw.slice(8)}）`;
        }
        return `模型拒绝回答（${raw}）`;
    }
    if (!raw || raw === 'director_failed') return '接口没有返回有效结果，请在「流水线」对应卡片点“测试”排查连接';
    if (raw === 'timeout') return '请求超时（接口响应太慢，建议换更快的模型或降低思考深度）';
    if (raw === 'aborted') return '已手动跳过或中断';
    if (raw === 'missing_st_context') return '酒馆尚未初始化完成';
    if (raw === 'unparseable_json' || raw === 'no_structured_output' || raw === 'primary_unparsed') {
        return '模型没有按要求返回结构化内容（建议换一个更稳定的模型）';
    }
    return raw;
}

/**
 * Loads `settings.html` relative to module location so install path depth never breaks loading.
 * @returns {Promise<string>}
 */
async function loadSettingsHtml() {
    const htmlUrl = new URL('../settings.html', import.meta.url);
    const resp = await fetch(htmlUrl);
    if (!resp.ok) {
        throw new Error(`加载 settings.html 失败 (${resp.status})`);
    }
    return await resp.text();
}

/**
 * Switches the active settings studio tab (`pipeline` | `logs` | `apis` | `advanced`).
 * @param {string} tabName
 */
export function switchTab(tabName) {
    if (typeof document === 'undefined') return;
    const target = TAB_KEYS.includes(tabName) ? tabName : 'pipeline';
    activeTab = target;

    for (const key of TAB_KEYS) {
        const btn = document.getElementById(`sd_tab_btn_${key}`);
        const panel = document.getElementById(`sd_tab_panel_${key}`);
        const isOn = key === target;
        if (btn) {
            btn.className = isOn ? 'sd-tab-btn sd-tab-active' : 'sd-tab-btn';
            btn.setAttribute('aria-selected', isOn ? 'true' : 'false');
        }
        if (panel) {
            panel.style.display = isOn ? 'block' : 'none';
        }
    }

    if (target === 'logs') {
        renderRunLogs();
    } else if (target === 'advanced') {
        refreshEcosystemBadges();
    }
}

/**
 * Renders the top live horizontal pipeline flow bar (`① 导演 → ② 角色 → ③ 正文 → ④ 整理`).
 */
export function renderFlowBar() {
    if (typeof document === 'undefined') return;
    const bar = document.getElementById('sd_flow_bar');
    if (!bar) return;

    const s = getSettings();
    const mainModel = getCurrentTavernModelName();
    const stage = s.fastSignalMode === 'stage';
    const compact = stage || s.fastSignalMode === 'fast_signal';
    const mainOverrideFirst = !compact && s.enableRole2Override && s.role2ModelOverride
        ? String(s.role2ModelOverride).split(',')[0].trim()
        : '';
    const step3Full = mainOverrideFirst ? `临时:${mainOverrideFirst}` : mainModel;

    const fastSignal = compact;
    const step1Full = describeRouteLabel(s.directorProfile, s.directorModel);
    const step2Full = describeRouteLabel(s.npcSandboxProfile, s.npcModel);
    const step4Full = describeRouteLabel(s.bookkeeperProfile, s.bookkeeperModel);

    const nodes = [
        {
            step: '① 快讯',
            active: Boolean(s.enableRole1Director || s.enableNpcSandbox),
            model: fastSignal ? '并行短讯' : (s.enableRole1Director ? compactFlowModel(step1Full) : '已关闭'),
            title: fastSignal
                ? `Fast Signal：连续性与角色顾问并行；${step1Full} + ${step2Full}`
                : (s.enableRole1Director ? `第 1 步导演策划：${step1Full}` : '第 1 步导演策划已关闭'),
            cls: (fastSignal || s.enableRole1Director) ? 'sd-flow-node' : 'sd-flow-node sd-flow-node-off',
        },
        {
            step: fastSignal ? '② 主笔' : '② 角色',
            active: fastSignal ? true : Boolean(s.enableNpcSandbox),
            model: fastSignal ? compactFlowModel(step3Full) : (s.enableNpcSandbox ? compactFlowModel(step2Full) : '已关闭'),
            title: fastSignal
                ? `主笔写正文（只生成一次）：${step3Full}`
                : (s.enableNpcSandbox ? `第 2 步角色演练：${step2Full}` : '第 2 步角色演练已关闭'),
            cls: fastSignal ? 'sd-flow-node sd-flow-node-main' : (s.enableNpcSandbox ? 'sd-flow-node' : 'sd-flow-node sd-flow-node-off'),
        },
        ...(fastSignal ? [] : [{
            step: '③ 正文',
            active: true,
            model: compactFlowModel(step3Full),
            title: `第 3 步主笔写正文：${step3Full}`,
            cls: 'sd-flow-node sd-flow-node-main',
        }]),
        {
            step: '④ 整理',
            active: Boolean(s.enableContextDetox || s.enableAsyncBookkeeper),
            model: (s.enableContextDetox || s.enableAsyncBookkeeper)
                ? (s.enableAsyncBookkeeper ? compactFlowModel(step4Full) : `${compactFlowModel(step4Full)}·手动`)
                : '已关闭',
            title: (s.enableContextDetox || s.enableAsyncBookkeeper)
                ? `第 4 步旧楼整理（${s.enableAsyncBookkeeper ? '写完后自动' : '仅手动'}）：${step4Full}`
                : '第 4 步旧楼整理已关闭',
            cls: (s.enableContextDetox || s.enableAsyncBookkeeper) ? 'sd-flow-node sd-flow-node-post' : 'sd-flow-node sd-flow-node-off',
        },
    ];

    if (stage) {
        nodes[0] = { step:'① 分席', model:'独立试演', title:'只用本席资料和可见输入', cls:'sd-flow-node' };
        nodes[2] = { step:'③ 回看', model:s.enableCadenceTelemetry ? '本地' : '已关闭', title:'基于实际正文审计节奏', cls:'sd-flow-node sd-flow-node-post' };
    }
    updateStagePanel(s);
    bar.innerHTML = nodes.map((n, idx) => (
        `${idx > 0 ? '<span class="sd-flow-arrow" aria-hidden="true">→</span>' : ''}`
        + `<div class="${n.cls}" title="${escapeHtml(n.title)}">`
        + `<span class="sd-flow-step">${escapeHtml(n.step)}</span>`
        + `<span class="sd-flow-model">${escapeHtml(n.model)}</span>`
        + '</div>'
    )).join('');

    const mainModelEl = document.getElementById('sd_main_model_name');
    if (mainModelEl) {
        mainModelEl.textContent = mainModel;
    }
}

/**
 * Syncs step cards' collapsed / dimmed state based on their enable checkboxes.
 */
function syncStepCardVisibility() {
    const s = getSettings();

    const toggleCard = (cardId, bodyId, enabled) => {
        const card = document.getElementById(cardId);
        const body = document.getElementById(bodyId);
        if (card) {
            card.classList.toggle('sd-step-disabled', !enabled);
        }
        if (body) {
            body.style.display = enabled ? 'block' : 'none';
        }
    };

    toggleCard('sd_step1_card', 'sd_step1_body', Boolean(s.enableRole1Director));
    toggleCard('sd_step2_card', 'sd_step2_body', Boolean(s.enableNpcSandbox));
    toggleCard('sd_cadence_card', 'sd_cadence_body', Boolean(s.enableCadenceTelemetry));
    toggleCard('sd_step4_card', 'sd_step4_body', true);

    const role2Body = document.getElementById('sd_role2_body');
    if (role2Body) {
        role2Body.style.display = !s.fastSignalMode && s.enableRole2Override ? 'block' : 'none';
    }

    const recTip = document.getElementById('sd_rec_tip');
    if (recTip) {
        recTip.style.display = s.hideRecommendationTip ? 'none' : 'flex';
    }
}

/**
 * Populates a datalist and an optional quick-pick select dropdown with models.
 * @param {string} datalistId
 * @param {string} selectId
 * @param {string[]} models
 * @param {string} currentValue
 */
function populateModelCandidates(datalistId, selectId, models, currentValue) {
    const list = uniqueModels(models);
    const datalistEl = document.getElementById(datalistId);
    if (datalistEl) {
        datalistEl.innerHTML = '';
        for (const m of list) {
            const opt = document.createElement('option');
            opt.value = m;
            datalistEl.appendChild(opt);
        }
    }

    const selectEl = document.getElementById(selectId);
    if (!selectEl) return;

    if (list.length === 0) {
        selectEl.innerHTML = '';
        selectEl.style.display = 'none';
        return;
    }

    selectEl.innerHTML = '';
    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = `-- 从已获取的 ${list.length} 个模型中快速点选 --`;
    selectEl.appendChild(placeholderOpt);

    let matched = false;
    for (const m of list) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        selectEl.appendChild(opt);
        if (m === currentValue) matched = true;
    }

    selectEl.value = matched ? currentValue : '';
    selectEl.style.display = 'block';
}

/**
 * Renders the saved Custom APIs list inside `#sd_api_list`.
 */
export function renderCustomApiList() {
    if (typeof document === 'undefined') return;
    const container = document.getElementById('sd_api_list');
    if (!container) return;

    const apis = getCustomApis();
    if (apis.length === 0) {
        container.innerHTML = `
            <div class="sd-empty-tip">
                目前还没有添加自定义 API。点上方「+ 添加自定义 API」可接入中转站 / DeepSeek / OpenRouter / 本地反代；不添加也可以直接使用酒馆当前接口。
            </div>
        `;
        return;
    }

    container.innerHTML = apis.map((api) => {
        const modelCount = Array.isArray(api.models) ? api.models.length : 0;
        const countBadge = modelCount > 0
            ? `<span class="sd-badge sd-badge-synergy">已获取 ${modelCount} 个模型</span>`
            : '<span class="sd-badge sd-badge-muted">未拉取模型</span>';
        const defaultBadge = api.defaultModel
            ? `<span class="sd-badge sd-badge-ok">默认：${escapeHtml(api.defaultModel)}</span>`
            : '';
        const cardStatus = apiCardStatusMap.get(api.id);
        const statusCls = cardStatus?.state === 'ok'
            ? 'sd-status-ok'
            : cardStatus?.state === 'err'
                ? 'sd-status-err'
                : 'sd-status-info';
        const statusHtml = cardStatus?.text
            ? `<div class="sd-inline-status ${statusCls}" data-status-for="${escapeHtml(api.id)}">${escapeHtml(cardStatus.text)}</div>`
            : `<div class="sd-inline-status" data-status-for="${escapeHtml(api.id)}" style="display:none;"></div>`;

        return `
            <div class="sd-api-card" data-api-id="${escapeHtml(api.id)}">
                <div class="sd-api-card-top">
                    <div class="sd-api-card-title">
                        <strong>${escapeHtml(api.name || '未命名接口')}</strong>
                        ${countBadge}
                        ${defaultBadge}
                    </div>
                    <div class="sd-api-card-actions">
                        <button type="button" class="menu_button sd-mini-btn" data-action="edit" data-api-id="${escapeHtml(api.id)}">编辑</button>
                        <button type="button" class="menu_button sd-mini-btn" data-action="test" data-api-id="${escapeHtml(api.id)}">测试</button>
                        <button type="button" class="menu_button sd-mini-btn sd-danger-btn" data-action="delete" data-api-id="${escapeHtml(api.id)}">删除</button>
                    </div>
                </div>
                <div class="sd-api-card-url" title="${escapeHtml(api.baseUrl || '')}">${escapeHtml(api.baseUrl || '')}</div>
                ${statusHtml}
            </div>
        `;
    }).join('');
}

/**
 * Opens the Add / Edit Custom API inline form.
 * @param {object|null} api
 */
function openApiForm(api = null) {
    const form = document.getElementById('sd_api_form');
    if (!form) return;

    const titleEl = document.getElementById('sd_api_form_title');
    const idEl = document.getElementById('sd_api_edit_id');
    const nameEl = document.getElementById('sd_api_name');
    const urlEl = document.getElementById('sd_api_url');
    const keyEl = document.getElementById('sd_api_key');
    const keyToggleEl = document.getElementById('sd_api_key_toggle');
    const defaultModelEl = document.getElementById('sd_api_default_model');
    const modelsStatusEl = document.getElementById('sd_api_models_status');
    const testResultEl = document.getElementById('sd_api_test_result');

    if (api) {
        if (titleEl) titleEl.textContent = `编辑自定义 API：${api.name || ''}`;
        if (idEl) idEl.value = api.id || '';
        if (nameEl) nameEl.value = api.name || '';
        if (urlEl) urlEl.value = api.baseUrl || '';
        if (keyEl) keyEl.value = api.apiKey || '';
        if (defaultModelEl) defaultModelEl.value = api.defaultModel || '';
        formFetchedModels = uniqueModels(api.models || []);
    } else {
        if (titleEl) titleEl.textContent = '添加自定义 API';
        if (idEl) idEl.value = '';
        if (nameEl) nameEl.value = '';
        if (urlEl) urlEl.value = '';
        if (keyEl) keyEl.value = '';
        if (defaultModelEl) defaultModelEl.value = '';
        formFetchedModels = [];
    }

    if (keyEl) keyEl.type = 'password';
    if (keyToggleEl) keyToggleEl.innerHTML = '<i class="fa-solid fa-eye"></i>';

    if (modelsStatusEl) {
        modelsStatusEl.className = 'sd-status-text';
        modelsStatusEl.textContent = formFetchedModels.length > 0
            ? `已保存 ${formFetchedModels.length} 个候选模型`
            : '';
    }

    populateModelCandidates(
        'sd_api_form_models_list',
        'sd_api_default_model_select',
        formFetchedModels,
        defaultModelEl?.value || '',
    );
    setStatusBox(testResultEl, 'none', '', 'sd-status-box');

    form.style.display = 'block';
    nameEl?.focus?.();
}

/**
 * Hides and clears the Add / Edit Custom API form.
 */
function closeApiForm() {
    const form = document.getElementById('sd_api_form');
    if (form) form.style.display = 'none';
    const idEl = document.getElementById('sd_api_edit_id');
    if (idEl) idEl.value = '';
    formFetchedModels = [];
    setStatusBox(document.getElementById('sd_api_test_result'), 'none', '', 'sd-status-box');
}

/**
 * Syncs one role's model input placeholder, datalist, quick-select dropdown, and fetch button.
 * @param {typeof ROLE_CONFIGS[number]} role
 * @param {Array<{ id: string, name: string, model: string }>} stProfiles
 */
function syncRoleModelControls(role, stProfiles) {
    const settings = getSettings();
    const profileChoice = String(settings[role.profileSettingKey] || 'inherit');
    const modelValue = String(settings[role.modelSettingKey] || '');

    const inputEl = document.getElementById(role.modelInputId);
    const fetchBtn = document.getElementById(role.fetchBtnId);

    if (inputEl && inputEl.value !== modelValue) {
        inputEl.value = modelValue;
    }

    if (profileChoice.startsWith('custom:')) {
        const apiId = profileChoice.slice('custom:'.length);
        const api = getCustomApiById(apiId);
        if (fetchBtn) fetchBtn.style.display = 'inline-block';

        const candidates = uniqueModels([
            ...(api?.defaultModel ? [api.defaultModel] : []),
            ...(Array.isArray(api?.models) ? api.models : []),
        ]);
        populateModelCandidates(role.datalistId, role.modelSelectId, candidates, modelValue);

        if (inputEl) {
            if (api?.defaultModel) {
                inputEl.placeholder = `留空=用该接口默认模型（${api.defaultModel}）；也可点选或手填其他模型`;
            } else if (candidates.length > 0) {
                inputEl.placeholder = `留空=用首个模型（${candidates[0]}）；也可点选或手填`;
            } else {
                inputEl.placeholder = '请填写模型名，或点右侧“拉取模型”获取列表';
            }
        }
        return;
    }

    if (fetchBtn) fetchBtn.style.display = 'none';
    populateModelCandidates(role.datalistId, role.modelSelectId, [], '');

    if (profileChoice === 'inherit') {
        if (inputEl) {
            inputEl.placeholder = '留空=跟酒馆当前模型相同；也可填其他模型名（同中转站直接切模型）';
        }
        return;
    }

    const matchedProfile = (stProfiles || []).find((p) => p.id === profileChoice);
    if (inputEl) {
        inputEl.placeholder = matchedProfile?.model
            ? `留空=使用该预设模型（${matchedProfile.model}）；也可手填覆盖`
            : '留空=使用该预设默认模型；也可手填其他模型名';
    }
}

/**
 * Populates the 3 role profile `<select>` controls grouped by Inherit / Custom APIs / ST Profiles.
 */
function populateProfileSelects() {
    if (typeof document === 'undefined') return;
    const customApis = getCustomApis();
    const stProfiles = getAvailableConnectionProfiles();
    const settings = getSettings();

    for (const role of ROLE_CONFIGS) {
        const el = document.getElementById(role.profileSelectId);
        if (!el) continue;

        const currentVal = String(settings[role.profileSettingKey] || 'inherit');
        el.innerHTML = '';

        const inheritOpt = document.createElement('option');
        inheritOpt.value = 'inherit';
        inheritOpt.textContent = '跟随酒馆当前接口（无需配置）';
        el.appendChild(inheritOpt);

        let found = currentVal === 'inherit';

        if (customApis.length > 0) {
            const customGroup = document.createElement('optgroup');
            customGroup.label = '自定义 API';
            for (const api of customApis) {
                const val = `custom:${api.id}`;
                const opt = document.createElement('option');
                opt.value = val;
                const modelTag = api.defaultModel ? `（${api.defaultModel}）` : '';
                opt.textContent = `${api.name || '未命名接口'}${modelTag}`;
                customGroup.appendChild(opt);
                if (val === currentVal) found = true;
            }
            el.appendChild(customGroup);
        }

        if (stProfiles.length > 0) {
            const stGroup = document.createElement('optgroup');
            stGroup.label = '酒馆连接预设';
            for (const p of stProfiles) {
                const opt = document.createElement('option');
                opt.value = p.id;
                const modelTag = p.model ? `（${p.model}）` : '';
                opt.textContent = `${p.name}${modelTag}`;
                stGroup.appendChild(opt);
                if (p.id === currentVal) found = true;
            }
            el.appendChild(stGroup);
        }

        el.value = found ? currentVal : 'inherit';

        syncRoleModelControls(role, stProfiles);
    }
}

/**
 * Returns normalized run history list sorted newest-first (up to 5 runs).
 * @returns {Array<object>}
 */
function getSortedTraceHistory() {
    const raw = getTraceHistory();
    const list = Array.isArray(raw) && raw.length > 0
        ? raw.slice()
        : (getLastTrace() ? [getLastTrace()] : []);
    return list
        .filter((item) => item && typeof item === 'object')
        .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
        .slice(0, 5);
}

/**
 * Renders Tab 2 Run Logs (recent 5 runs, per-step outputs, full brief text, bookkeeper log, and saved notes).
 */
export function renderRunLogs() {
    if (typeof document === 'undefined') return;
    const selectorEl = document.getElementById('sd_log_selector');
    const detailEl = document.getElementById('sd_log_detail');
    const bkEl = document.getElementById('sd_bookkeeper_log_box');
    const notesSummaryEl = document.getElementById('sd_notes_summary');
    const notesListEl = document.getElementById('sd_notes_list');

    const history = getSortedTraceHistory();

    if (selectorEl) {
        selectorEl.innerHTML = '';
        if (history.length === 0) {
            const opt = document.createElement('option');
            opt.value = '0';
            opt.textContent = '暂无运行记录（发送消息或点“试跑写前步骤”后立即显示）';
            selectorEl.appendChild(opt);
            selectedLogIndex = 0;
        } else {
            if (selectedLogIndex >= history.length || selectedLogIndex < 0) {
                selectedLogIndex = 0;
            }
            history.forEach((tr, idx) => {
                const opt = document.createElement('option');
                opt.value = String(idx);
                const kind = tr.type === 'dry_test' ? '试跑预览' : '实战回合';
                const dur = tr.totalDurationMs ? ` · 耗时 ${formatDuration(tr.totalDurationMs)}` : '';
                const chars = tr.briefChars > 0 ? ` · 备忘 ${tr.briefChars} 字` : ' · 无备忘';
                opt.textContent = `#${idx + 1} [${kind}] ${formatClockTime(tr.ts)}${dur}${chars}`;
                selectorEl.appendChild(opt);
            });
            selectorEl.value = String(selectedLogIndex);
        }
    }

    if (detailEl) {
        if (history.length === 0) {
            detailEl.innerHTML = `
                <div class="sd-empty-tip">
                    当前聊天还没有运行记录。你可以在「流水线」页点最下方的<strong>「试跑写前步骤」</strong>按钮，不用发消息就能马上看到每一步的实际模型、耗时和产出内容。
                </div>
            `;
        } else {
            const tr = history[selectedLogIndex] || history[0];
            const kindLabel = tr.type === 'dry_test' ? '试跑预览' : '实战回合';
            const totalMs = Number(tr.totalDurationMs)
                || ((Number(tr.director?.durationMs) || 0) + (Number(tr.npc?.durationMs) || 0));
            const inj = describeInjectionStatus(tr);

            const parts = [];

            // Header summary + Injection Verification Badge
            parts.push(`
                <div class="sd-log-meta">
                    <span class="sd-badge ${tr.type === 'dry_test' ? 'sd-badge-synergy' : 'sd-badge-ok'}">${kindLabel}</span>
                    <span>时间：${escapeHtml(formatClockTime(tr.ts))}</span>
                    <span>总耗时：${escapeHtml(formatDuration(totalMs))}</span>
                    <span class="sd-badge ${inj.cls}">${escapeHtml(inj.label)}</span>
                </div>
            `);
            if (inj.advice) {
                parts.push(`<div class="sd-inline-status sd-status-warn">${escapeHtml(inj.advice)}</div>`);
            }

            if (tr.stage) {
                const g = tr.stage;
                parts.push(`<div class="sd-log-card"><strong>分席盲演 · 短调用完成 ${g.completedCount}/${g.requestedCount}</strong>${stageRows(g)}</div>`);
            } else {
            // Step 1: Director
            const dir = tr.director || {};
            const fs = tr.fastSignal || null;
            const dirModel = dir.routeLabel || dir.resolvedModel || '未记录';
            let dirBadge = fs
                ? `<span class="sd-badge ${fs.completedCount > 0 ? 'sd-badge-ok' : 'sd-badge-danger'}">Fast Signal ${fs.completedCount}/${fs.requestedCount} 路 · ${formatDuration(fs.durationMs)}</span>`
                : '<span class="sd-badge sd-badge-muted">未运行</span>';
            const dirRows = [];
            if (fs) {
                if (fs.continuity) {
                    if (fs.continuity.scene_anchor) dirRows.push(`<div><strong>场景锚点：</strong>${escapeHtml(fs.continuity.scene_anchor)}</div>`);
                    if (fs.continuity.continuity_facts?.length) dirRows.push(`<div><strong>连续性事实：</strong><ul>${fs.continuity.continuity_facts.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`);
                    if (fs.continuity.causal_pressure) dirRows.push(`<div><strong>因果压力：</strong>${escapeHtml(fs.continuity.causal_pressure)}</div>`);
                }
                if (fs.character) {
                    if (fs.character.character_signals?.length) dirRows.push(`<div><strong>角色信号：</strong><ul>${fs.character.character_signals.map((x) => `<li>${escapeHtml(x.name)}：${escapeHtml(x.impulse || '')}；${escapeHtml(x.friction || '')}</li>`).join('')}</ul></div>`);
                    if (fs.character.scene_focus) dirRows.push(`<div><strong>关系焦点：</strong>${escapeHtml(fs.character.scene_focus)}</div>`);
                    if (fs.character.concrete_anchor) dirRows.push(`<div><strong>具体落点：</strong>${escapeHtml(fs.character.concrete_anchor)}</div>`);
                }
                if (fs.errors?.length) dirRows.push(`<div class="sd-trace-warn">${escapeHtml(fs.errors.join('；'))}</div>`);
            } else if (dir.refused) {
                dirBadge = '<span class="sd-badge sd-badge-danger">被拒答</span>';
                dirRows.push(`<div class="sd-trace-error">${escapeHtml(formatDirectorError(dir.error, true))}</div>`);
            } else if (dir.error) {
                dirBadge = '<span class="sd-badge sd-badge-danger">调用失败</span>';
                dirRows.push(`<div class="sd-trace-error">${escapeHtml(formatDirectorError(dir.error, false))}</div>`);
            } else if (dir.skipped) {
                dirBadge = `<span class="sd-badge sd-badge-muted">已跳过（${escapeHtml(formatSkipReason(dir.reason))}）</span>`;
            } else if (dir.plan) {
                const actLabel = dir.plan.action === 'write_now' ? '直接开写' : '已生成剧情建议';
                dirBadge = `<span class="sd-badge sd-badge-ok">${actLabel}</span>`;
                if (dir.plan.plot_direction) {
                    dirRows.push(`<div><strong>本轮剧情走向：</strong>${escapeHtml(dir.plan.plot_direction)}</div>`);
                }
                if (dir.plan.reason) {
                    dirRows.push(`<div><strong>策划依据：</strong>${escapeHtml(dir.plan.reason)}</div>`);
                }
                if (Array.isArray(dir.plan.canon_and_lore_facts) && dir.plan.canon_and_lore_facts.length > 0) {
                    dirRows.push(
                        `<div><strong>设定与后果核对：</strong><ul>${dir.plan.canon_and_lore_facts.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`,
                    );
                }
                if (Array.isArray(dir.plan.verbatim_callbacks) && dir.plan.verbatim_callbacks.length > 0) {
                    dirRows.push(
                        `<div><strong>旧剧情呼应：</strong><ul>${dir.plan.verbatim_callbacks.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`,
                    );
                }
                if (dir.plan.conflict_hard_bone) {
                    dirRows.push(`<div><strong>保持冲突张力：</strong>${escapeHtml(dir.plan.conflict_hard_bone)}</div>`);
                }
                if (Array.isArray(dir.plan.blind_npcs) && dir.plan.blind_npcs.length > 0) {
                    const names = dir.plan.blind_npcs.map((n) => n.name).filter(Boolean).join('、');
                    dirRows.push(`<div><strong>提名演练角色：</strong>${escapeHtml(names)}</div>`);
                }
            }

            parts.push(`
                <div class="sd-log-card">
                    <div class="sd-log-card-head">
                        <strong>① ${fs ? '并行 Fast Signal 快讯' : '导演策划'}</strong>
                        <div>${dirBadge}</div>
                    </div>
                    <div class="sd-trace-muted">调用模型：${escapeHtml(fs?.routeLabel || dirModel)} ｜ 耗时：${escapeHtml(formatDuration(fs?.durationMs || dir.durationMs))}</div>
                    <div class="sd-log-kv">${dirRows.join('') || '<span class="sd-trace-muted">无输出</span>'}</div>
                </div>
            `);

            // Step 2: NPC Reaction Rehearsal
            const npc = tr.npc || {};
            if (tr.fastSignal) {
                // Fast Signal's character pass is already rendered in the first card.
                // Keep the legacy NPC card concise so old trace records remain readable.
                parts.push(`
                    <div class="sd-log-card">
                        <div class="sd-log-card-head"><strong>② 角色独立演练</strong><span class="sd-badge sd-badge-muted">已并入 Fast Signal</span></div>
                        <div class="sd-trace-muted">本模式不执行传统串行 NPC 演练，避免让轻量顾问变成第二个写作者。</div>
                    </div>
                `);
            } else {
            
            const npcModel = npc.routeLabel || npc.resolvedModel || '未记录';
            const impulses = Array.isArray(npc.impulses) ? npc.impulses : [];
            const npcErrors = Array.isArray(npc.errors) ? npc.errors.filter(Boolean) : [];
            const targetNames = Array.isArray(npc.targetNames) ? npc.targetNames.filter(Boolean) : [];
            let npcBadge = '<span class="sd-badge sd-badge-muted">未触发</span>';
            if (npc.skipped) {
                npcBadge = `<span class="sd-badge sd-badge-muted">已跳过（${escapeHtml(formatSkipReason(npc.reason))}）</span>`;
            } else if (impulses.length > 0) {
                npcBadge = `<span class="sd-badge sd-badge-ok">成功 ${impulses.length} 位</span>`;
            } else if (npcErrors.length > 0 || npc.droppedCount > 0) {
                npcBadge = `<span class="sd-badge sd-badge-danger">失败（${npc.droppedCount || npcErrors.length} 位）</span>`;
            }

            const npcRows = [];
            if (npc.source && npc.source !== 'none') {
                npcRows.push(
                    `<div><strong>角色来源：</strong>${escapeHtml(formatNpcSource(npc.source))}${targetNames.length ? `（${escapeHtml(targetNames.join('、'))}）` : ''}</div>`,
                );
            }
            if (impulses.length > 0) {
                const listHtml = impulses.map((imp) => (
                    `<li><strong>${escapeHtml(imp.name)}</strong>：`
                    + `${escapeHtml(imp.gut_reaction || '')}`
                    + (imp.blunt_line_or_action ? `<br /><em>脱口台词/动作：</em>${escapeHtml(imp.blunt_line_or_action)}` : '')
                    + (imp.stubborn_bias ? `<br /><em>固执偏见：</em>${escapeHtml(imp.stubborn_bias)}` : '')
                    + '</li>'
                )).join('');
                npcRows.push(`<ul>${listHtml}</ul>`);
            }
            if (npcErrors.length > 0) {
                npcRows.push(`<div class="sd-trace-error">失败原因：${escapeHtml(npcErrors.join('；'))}</div>`);
            } else if (npc.droppedCount > 0 && impulses.length === 0) {
                npcRows.push(`<div class="sd-trace-warn">有 ${npc.droppedCount} 位角色演练未返回有效内容，已自动忽略。</div>`);
            }

            parts.push(`
                <div class="sd-log-card">
                    <div class="sd-log-card-head">
                        <strong>② 角色独立演练</strong>
                        <div>${npcBadge}</div>
                    </div>
                    <div class="sd-trace-muted">调用模型：${escapeHtml(npcModel)} ｜ 耗时：${escapeHtml(formatDuration(npc.durationMs))}</div>
                    <div class="sd-log-kv">${npcRows.join('') || '<span class="sd-trace-muted">本轮未产出角色独立反应</span>'}</div>
                </div>
            `);
            }

            }
            // Local Cadence Check
            const cad = tr.cadence;
            if (cad) {
                const dirs = Array.isArray(cad.positiveDirectives) ? cad.positiveDirectives : [];
                parts.push(`
                    <div class="sd-log-card">
                        <div class="sd-log-card-head">
                            <strong>本地防套路与节奏检查（本地）</strong>
                            <span class="sd-badge ${dirs.length > 0 ? 'sd-badge-synergy' : 'sd-badge-muted'}">${dirs.length > 0 ? `生成 ${dirs.length} 条提示` : '节奏正常'}</span>
                        </div>
                        <div>${escapeHtml(cad.summaryLine || '暂无足够历史楼层')}</div>
                        ${dirs.length > 0 ? `<div class="sd-log-kv"><ul>${dirs.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul></div>` : ''}
                    </div>
                `);
            }

            // Step 3: Exact Brief Sent to Main Writer
            const briefText = String(tr.briefText || '');
            const briefLen = briefText.length || Number(tr.briefChars) || 0;
            const mainLabel = tr.mainModelLabel || getCurrentTavernModelName();
            parts.push(`
                <div class="sd-log-card">
                    <div class="sd-log-card-head">
                        <strong>写前生成的「剧本备忘」原文（${briefLen} 字）</strong>
                        ${briefText ? '<button type="button" class="menu_button sd-mini-btn" data-action="copy-brief">复制全文</button>' : ''}
                    </div>
                    <div class="sd-trace-muted">主笔模型：${escapeHtml(mainLabel)}${tr.onstageOverride?.model ? `（本轮临时切换为：${escapeHtml(tr.onstageOverride.model)}）` : ''}</div>
                    ${briefText
                        ? `<details open><summary>展开/收起完整原文</summary><textarea class="sd-log-brief-text text_pole" readonly rows="8">${escapeHtml(briefText)}</textarea></details>`
                        : '<div class="sd-trace-muted">本轮未生成剧本备忘（主笔按原样回复）。</div>'}
                </div>
            `);

            detailEl.innerHTML = parts.join('');
        }
    }

    // Step 4: Last Bookkeeper Trace
    if (bkEl) {
        const bk = getLastBookkeeperTrace();
        if (!bk) {
            bkEl.innerHTML = '<span class="sd-trace-muted">本聊天暂无第 4 步后台旧楼整理记录（默认关闭，开启后并配置路由才会自动运行）。</span>';
        } else {
            const triggerText = bk.trigger === 'manual' ? '手动整理' : '写完后后台自动';
            const statusCls = bk.error ? 'sd-text-err' : 'sd-text-ok';
            const statusLine = bk.error
                ? `失败：${bk.error}`
                : `新增 ${bk.processed ?? 0} 条笔记，剩余待整理 ${bk.remaining ?? 0} 条`;
            bkEl.innerHTML = `
                <div><strong>最近一次：</strong>${escapeHtml(formatClockTime(bk.ts))}（${escapeHtml(triggerText)}）</div>
                <div><strong>调用模型：</strong>${escapeHtml(bk.modelLabel || '未知')} ｜ <strong>耗时：</strong>${escapeHtml(formatDuration(bk.durationMs))}</div>
                <div class="${statusCls}"><strong>结果：</strong>${escapeHtml(statusLine)}</div>
            `;
        }
    }

    // Saved Notes List
    const entries = getAllDetoxEntries();
    if (notesSummaryEl) {
        notesSummaryEl.textContent = `查看已整理的旧楼笔记（${entries.length} 条）`;
    }
    if (notesListEl) {
        if (entries.length === 0) {
            notesListEl.innerHTML = '<div class="sd-trace-muted">当前聊天暂无已整理的旧楼笔记。</div>';
        } else {
            notesListEl.innerHTML = entries.map((e, idx) => `
                <div class="sd-note-item">
                    <div class="sd-note-time">#${idx + 1} · 整理于 ${escapeHtml(formatClockTime(e.ts))}</div>
                    <div>${escapeHtml(e.summary)}</div>
                </div>
            `).join('');
        }
    }
}

/**
 * Synchronizes extension & per-chat settings onto DOM inputs.
 */
export function syncSettingsToDom() {
    if (typeof document === 'undefined') return;
    const settings = getSettings();
    const store = getChatStore();

    renderCustomApiList();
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
    setValue('sd_director_mode', settings.fastSignalMode || settings.directorMode || 'always');
    setValue('sd_signal_ms', settings.fastSignalHardTimeoutMs);
    setValue('sd_signal_chars', settings.fastSignalMaxChars);
    setValue('sd_placement', settings.stagePlacement);
    setValue('sd_stage_seats', store.stageSeats || '');
    setValue('sd_visibility', store.stageVisibility || 'speech');
    setValue('sd_director_effort', settings.directorThinkingEffort ?? '');
    setValue('sd_posture', settings.delegationPosture || 'balanced');
    setChecked('sd_scan_wi', settings.scanUntriggeredWorldInfo);
    setChecked('sd_review_before_write', settings.reviewBeforeWrite);
    setValue('sd_max_brief_chars', settings.maxBriefChars);

    setChecked('sd_enable_role2', settings.enableRole2Override);
    setValue('sd_role2_model', settings.role2ModelOverride);
    setValue('sd_role2_rotate', settings.role2RotateEvery);
    setValue('sd_role2_effort', settings.role2ReasoningEffort ?? '');

    setChecked('sd_enable_detox', settings.enableContextDetox);
    setValue('sd_detox_keep', settings.detoxKeepRecent);
    setValue('sd_detox_step', settings.detoxBatchStep);
    setChecked('sd_protect_wi_depth', settings.protectWorldInfoDepth);
    setChecked('sd_reuse_qvink', settings.reuseQvinkSummaries);
    setChecked('sd_enable_bookkeeper', settings.enableAsyncBookkeeper);
    setValue('sd_bookkeeper_batch', settings.bookkeeperBatchSize);
    setValue('sd_bookkeeper_effort', settings.bookkeeperThinkingEffort ?? '');

    setChecked('sd_enable_cadence', settings.enableCadenceTelemetry);
    setValue('sd_cadence_window', settings.cadenceWindow);

    setChecked('sd_enable_npc', settings.enableNpcSandbox);
    setValue('sd_npc_mode', settings.npcMode || 'always');
    setValue('sd_max_npc', settings.maxNpcAgents);
    setValue('sd_npc_roster_hint', settings.npcRosterHint || '');
    setValue('sd_npc_effort', settings.npcThinkingEffort ?? '');
    setValue('sd_max_concurrency', settings.maxConcurrency);

    setChecked('sd_direct_core_inject', settings.directCoreChatInject);
    setChecked('sd_yield_stepped', settings.autoYieldSteppedThinking);
    setChecked('sd_yield_amily2', settings.autoYieldAmily2Detox);
    setValue('sd_custom_framing', settings.customFramingNote);

    const cacheCountEl = document.getElementById('sd_detox_cache_count');
    if (cacheCountEl) {
        const count = Object.keys(store.detox_by_hash || {}).length;
        cacheCountEl.textContent = `当前聊天已整理 ${count} 条旧楼笔记`;
    }

    const statusBadge = document.getElementById('sd_effective_badge');
    if (statusBadge) {
        const active = isEffectiveEnabled();
        statusBadge.textContent = active ? '当前聊天：已开启' : '当前聊天：已关闭';
        statusBadge.className = `sd-badge ${active ? 'sd-badge-ok' : 'sd-badge-muted'}`;
    }

    syncStepCardVisibility();
    renderFlowBar();
    renderRunLogs();
}

/**
 * Refreshes live Ecosystem compatibility badges inside Tab 4 in plain Chinese.
 */
export function refreshEcosystemBadges() {
    if (typeof document === 'undefined') return;
    const container = document.getElementById('sd_eco_badges');
    if (!container) return;

    const eco = detectEcosystem();
    const settings = getSettings();
    const badges = [];

    if (eco.stMemoryEnhancement?.present) {
        const modeText = eco.stMemoryEnhancement.stepByStep ? '分步模式·已自动错峰' : '内联填表·已保留表格格式';
        badges.push({ label: `记忆表格插件（${modeText}）`, cls: 'sd-badge-synergy' });
    }
    if (eco.mvu?.present) {
        badges.push({ label: 'MVU 变量插件（已自动读取）', cls: 'sd-badge-synergy' });
    }
    if (eco.guidedGenerations?.present) {
        badges.push({ label: `Guided 引导（${eco.guidedGenerations.guideCount} 条引导·自动配合）`, cls: 'sd-badge-synergy' });
    }
    if (eco.memoryBooks?.present) {
        badges.push({ label: 'MemoryBooks 记忆书（已自动读取）', cls: 'sd-badge-synergy' });
    }
    if (eco.qvinkMemory?.present) {
        const qLabel = settings.reuseQvinkSummaries
            ? 'qvink_memory（直接复用已有摘要）'
            : 'qvink_memory（自动避开隐藏楼层）';
        badges.push({ label: qLabel, cls: 'sd-badge-synergy' });
    }
    if (eco.steppedThinking?.present) {
        const stCls = eco.steppedThinking.enabled
            ? (settings.autoYieldSteppedThinking ? 'sd-badge-warn' : 'sd-badge-danger')
            : 'sd-badge-muted';
        const stText = eco.steppedThinking.enabled
            ? (settings.autoYieldSteppedThinking ? 'Stepped Thinking（已自动暂停第 1 步导演）' : 'Stepped Thinking（注意：可能会重复前置思考）')
            : 'Stepped Thinking（未开启）';
        badges.push({ label: stText, cls: stCls });
    }
    if (eco.amily2?.present) {
        const amCls = settings.autoYieldAmily2Detox ? 'sd-badge-warn' : 'sd-badge-danger';
        const amText = settings.autoYieldAmily2Detox
            ? 'Amily2（已自动暂停第 4 步旧楼整理）'
            : 'Amily2（注意：可能与第 4 步旧楼整理重叠）';
        badges.push({ label: amText, cls: amCls });
    }

    if (badges.length === 0) {
        badges.push({ label: '未检测到其他记忆或剧情插件（当前独立运行）', cls: 'sd-badge-muted' });
    }

    container.innerHTML = badges
        .map((b) => `<span class="sd-badge ${b.cls}">${escapeHtml(b.label)}</span>`)
        .join('');
}

/**
 * Triggers the pipeline dry-test preview from either Pipeline tab or Run Logs tab.
 */
async function triggerDryTest() {
    const btnMain = document.getElementById('sd_btn_dry_test');
    const btnLogs = document.getElementById('sd_btn_run_dry_from_logs');
    const statusEl = document.getElementById('sd_dry_test_status');

    let runner = dryTestRunner;
    if (!runner) {
        try {
            const mod = await import('../index.js');
            if (typeof mod?.runPipelineDryTest === 'function') {
                runner = mod.runPipelineDryTest;
                dryTestRunner = runner;
            }
        } catch {
            // Fall through to error notice.
        }
    }

    if (!runner) {
        setStatusBox(statusEl, 'err', '试跑模块尚未就绪，请刷新页面后重试');
        return;
    }

    if (btnMain) btnMain.disabled = true;
    if (btnLogs) btnLogs.disabled = true;
    setStatusBox(statusEl, 'info', '正在试跑写前步骤（不发消息、不改聊天记录）...');

    try {
        await runner((msg) => {
            if (msg) setStatusBox(statusEl, 'info', msg);
        });
        selectedLogIndex = 0;
        setStatusBox(statusEl, 'ok', '试跑完成，已切换到「运行记录」查看实际产出');
        switchTab('logs');
    } catch (err) {
        setStatusBox(statusEl, 'err', `试跑失败：${err?.message || err}`);
    } finally {
        if (btnMain) btnMain.disabled = false;
        if (btnLogs) btnLogs.disabled = false;
    }
}

/**
 * Binds Custom API add/edit/list/test/fetch events.
 */
function bindCustomApiEvents() {
    const addBtn = document.getElementById('sd_btn_add_api');
    const cancelBtn = document.getElementById('sd_btn_cancel_api');
    const saveBtn = document.getElementById('sd_btn_save_api');
    const testBtn = document.getElementById('sd_btn_test_api');
    const fetchBtn = document.getElementById('sd_btn_fetch_api_models');
    const keyToggleBtn = document.getElementById('sd_api_key_toggle');
    const keyInput = document.getElementById('sd_api_key');
    const defaultModelInput = document.getElementById('sd_api_default_model');
    const defaultModelSelect = document.getElementById('sd_api_default_model_select');
    const apiListEl = document.getElementById('sd_api_list');

    if (addBtn) {
        addBtn.addEventListener('click', () => openApiForm(null));
    }

    if (cancelBtn) {
        cancelBtn.addEventListener('click', () => closeApiForm());
    }

    if (keyToggleBtn && keyInput) {
        keyToggleBtn.addEventListener('click', () => {
            const isHidden = keyInput.type === 'password';
            keyInput.type = isHidden ? 'text' : 'password';
            keyToggleBtn.innerHTML = isHidden
                ? '<i class="fa-solid fa-eye-slash"></i>'
                : '<i class="fa-solid fa-eye"></i>';
        });
    }

    if (defaultModelSelect && defaultModelInput) {
        defaultModelSelect.addEventListener('change', () => {
            if (defaultModelSelect.value) {
                defaultModelInput.value = defaultModelSelect.value;
            }
        });
        defaultModelInput.addEventListener('input', () => {
            const val = defaultModelInput.value.trim();
            const hasOpt = Array.from(defaultModelSelect.options).some((o) => o.value === val);
            defaultModelSelect.value = hasOpt ? val : '';
        });
    }

    if (fetchBtn) {
        fetchBtn.addEventListener('click', async () => {
            const urlEl = document.getElementById('sd_api_url');
            const modelsStatusEl = document.getElementById('sd_api_models_status');
            const baseUrl = String(urlEl?.value || '').trim();
            const apiKey = String(keyInput?.value || '').trim();

            if (!baseUrl) {
                if (modelsStatusEl) {
                    modelsStatusEl.className = 'sd-status-text sd-text-err';
                    modelsStatusEl.textContent = '请先填写 API 地址';
                }
                return;
            }

            fetchBtn.disabled = true;
            if (modelsStatusEl) {
                modelsStatusEl.className = 'sd-status-text';
                modelsStatusEl.textContent = '正在获取模型列表...';
            }

            try {
                const res = await fetchCustomApiModels({ baseUrl, apiKey });
                if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
                    formFetchedModels = uniqueModels(res.models);
                    if (defaultModelInput && !defaultModelInput.value.trim() && formFetchedModels.length === 1) {
                        defaultModelInput.value = formFetchedModels[0];
                    }
                    populateModelCandidates(
                        'sd_api_form_models_list',
                        'sd_api_default_model_select',
                        formFetchedModels,
                        defaultModelInput?.value.trim() || '',
                    );
                    if (modelsStatusEl) {
                        modelsStatusEl.className = 'sd-status-text sd-text-ok';
                        modelsStatusEl.textContent = `已获取 ${formFetchedModels.length} 个模型，可在下方点选`;
                    }
                } else {
                    if (modelsStatusEl) {
                        modelsStatusEl.className = 'sd-status-text sd-text-err';
                        modelsStatusEl.textContent = res.error || '没有获取到模型，也可以直接在下方手动输入模型名';
                    }
                }
            } catch (err) {
                if (modelsStatusEl) {
                    modelsStatusEl.className = 'sd-status-text sd-text-err';
                    modelsStatusEl.textContent = `获取失败：${err?.message || err}`;
                }
            } finally {
                fetchBtn.disabled = false;
            }
        });
    }

    if (testBtn) {
        testBtn.addEventListener('click', async () => {
            const urlEl = document.getElementById('sd_api_url');
            const testResultEl = document.getElementById('sd_api_test_result');
            const baseUrl = String(urlEl?.value || '').trim();
            const apiKey = String(keyInput?.value || '').trim();
            const model = String(defaultModelInput?.value || '').trim();

            if (!baseUrl) {
                setStatusBox(testResultEl, 'err', '请先填写 API 地址', 'sd-status-box');
                return;
            }

            testBtn.disabled = true;
            setStatusBox(testResultEl, 'info', '正在测试连接...', 'sd-status-box');
            try {
                const res = await testCustomApiConnection({ baseUrl, apiKey, model });
                if (res.ok && Array.isArray(res.models) && res.models.length > 0 && formFetchedModels.length === 0) {
                    formFetchedModels = uniqueModels(res.models);
                    populateModelCandidates(
                        'sd_api_form_models_list',
                        'sd_api_default_model_select',
                        formFetchedModels,
                        model,
                    );
                }
                setStatusBox(
                    testResultEl,
                    res.ok ? 'ok' : 'err',
                    formatTestResult(res),
                    'sd-status-box',
                );
            } catch (err) {
                setStatusBox(testResultEl, 'err', `测试出错：${err?.message || err}`, 'sd-status-box');
            } finally {
                testBtn.disabled = false;
            }
        });
    }

    if (saveBtn) {
        saveBtn.addEventListener('click', () => {
            const idEl = document.getElementById('sd_api_edit_id');
            const nameEl = document.getElementById('sd_api_name');
            const urlEl = document.getElementById('sd_api_url');
            const testResultEl = document.getElementById('sd_api_test_result');

            const rawUrl = String(urlEl?.value || '').trim();
            if (!rawUrl) {
                setStatusBox(testResultEl, 'err', '请填写 API 地址后再保存', 'sd-status-box');
                return;
            }

            const normalizedUrl = normalizeApiBaseUrl(rawUrl);
            const rawName = String(nameEl?.value || '').trim();
            const name = rawName || deriveApiName(normalizedUrl);
            const apiKey = String(keyInput?.value || '').trim();
            const defaultModel = String(defaultModelInput?.value || '').trim();
            const editId = String(idEl?.value || '').trim();
            const mergedModels = uniqueModels([
                ...formFetchedModels,
                ...(defaultModel ? [defaultModel] : []),
            ]);

            const saved = upsertCustomApi({
                ...(editId ? { id: editId } : {}),
                name,
                baseUrl: normalizedUrl,
                apiKey,
                models: mergedModels,
                defaultModel,
            });
            if (saved?.id) {
                apiCardStatusMap.delete(saved.id);
            }

            closeApiForm();
            syncSettingsToDom();
        });
    }

    if (apiListEl) {
        apiListEl.addEventListener('click', async (event) => {
            const btn = event.target?.closest?.('button[data-action]');
            if (!btn) return;
            const action = btn.getAttribute('data-action');
            const apiId = btn.getAttribute('data-api-id');
            if (!apiId) return;

            const api = getCustomApiById(apiId);
            if (!api) return;

            if (action === 'edit') {
                openApiForm(api);
                return;
            }

            if (action === 'delete') {
                const editIdEl = document.getElementById('sd_api_edit_id');
                if (editIdEl && editIdEl.value === apiId) {
                    closeApiForm();
                }
                deleteCustomApi(apiId);
                apiCardStatusMap.delete(apiId);
                syncSettingsToDom();
                return;
            }

            if (action === 'test') {
                btn.disabled = true;
                apiCardStatusMap.set(apiId, { state: 'info', text: '正在测试连接...' });
                const statusEl = Array.from(apiListEl.querySelectorAll('[data-status-for]'))
                    .find((node) => node.getAttribute('data-status-for') === apiId) || null;
                setStatusBox(statusEl, 'info', '正在测试连接...');
                try {
                    const testModel = api.defaultModel || api.models?.[0] || '';
                    const res = await testCustomApiConnection({
                        baseUrl: api.baseUrl,
                        apiKey: api.apiKey,
                        model: testModel,
                    });
                    if (res.ok && Array.isArray(res.models) && res.models.length > 0 && (!api.models || api.models.length === 0)) {
                        upsertCustomApi({ ...api, models: res.models });
                    }
                    apiCardStatusMap.set(apiId, {
                        state: res.ok ? 'ok' : 'err',
                        text: formatTestResult(res),
                    });
                } catch (err) {
                    apiCardStatusMap.set(apiId, {
                        state: 'err',
                        text: `测试出错：${err?.message || err}`,
                    });
                } finally {
                    btn.disabled = false;
                    syncSettingsToDom();
                }
            }
        });
    }
}

/**
 * Binds profile selector, model input/dropdown, model fetch, jump-to-API, and connection test for all 3 steps.
 */
function bindRoleSelectorEvents() {
    for (const role of ROLE_CONFIGS) {
        const profileEl = document.getElementById(role.profileSelectId);
        const modelInputEl = document.getElementById(role.modelInputId);
        const modelSelectEl = document.getElementById(role.modelSelectId);
        const fetchBtn = document.getElementById(role.fetchBtnId);
        const testBtn = document.getElementById(role.testBtnId);
        const gotoApiBtn = document.getElementById(role.gotoApiBtnId);
        const statusEl = document.getElementById(role.statusId);

        if (gotoApiBtn) {
            gotoApiBtn.addEventListener('click', () => {
                switchTab('apis');
                if (getCustomApis().length === 0) {
                    openApiForm(null);
                }
            });
        }

        if (profileEl) {
            profileEl.addEventListener('change', () => {
                const s = getSettings();
                s[role.profileSettingKey] = profileEl.value || 'inherit';
                saveSettings();
                setStatusBox(statusEl, 'none', '');
                syncRoleModelControls(role, getAvailableConnectionProfiles());
                renderFlowBar();
            });
        }

        if (modelInputEl) {
            const onModelChange = () => {
                const s = getSettings();
                const val = modelInputEl.value.trim();
                s[role.modelSettingKey] = val;
                saveSettings();
                if (modelSelectEl && modelSelectEl.style.display !== 'none') {
                    const hasOpt = Array.from(modelSelectEl.options).some((o) => o.value === val);
                    modelSelectEl.value = hasOpt ? val : '';
                }
                renderFlowBar();
            };
            modelInputEl.addEventListener('input', onModelChange);
            modelInputEl.addEventListener('change', onModelChange);
        }

        if (modelSelectEl && modelInputEl) {
            modelSelectEl.addEventListener('change', () => {
                if (!modelSelectEl.value) return;
                modelInputEl.value = modelSelectEl.value;
                const s = getSettings();
                s[role.modelSettingKey] = modelSelectEl.value;
                saveSettings();
                renderFlowBar();
            });
        }

        if (fetchBtn) {
            fetchBtn.addEventListener('click', async () => {
                const s = getSettings();
                const choice = String(s[role.profileSettingKey] || '');
                if (!choice.startsWith('custom:')) return;
                const api = getCustomApiById(choice.slice('custom:'.length));
                if (!api) {
                    setStatusBox(statusEl, 'err', '找不到对应的自定义 API，请重新选择');
                    return;
                }

                fetchBtn.disabled = true;
                setStatusBox(statusEl, 'info', '正在拉取模型列表...');
                try {
                    const res = await fetchCustomApiModels({
                        baseUrl: api.baseUrl,
                        apiKey: api.apiKey,
                    });
                    if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
                        upsertCustomApi({
                            ...api,
                            models: res.models,
                        });
                        syncSettingsToDom();
                        setStatusBox(statusEl, 'ok', `已拉取 ${res.models.length} 个模型，可在下方点选`);
                    } else {
                        setStatusBox(statusEl, 'err', res.error || '未获取到模型列表，可直接手动输入模型名');
                    }
                } catch (err) {
                    setStatusBox(statusEl, 'err', `拉取失败：${err?.message || err}`);
                } finally {
                    fetchBtn.disabled = false;
                }
            });
        }

        if (testBtn) {
            testBtn.addEventListener('click', async () => {
                const s = getSettings();
                const profileChoice = s[role.profileSettingKey] || 'inherit';
                const modelOverride = String(s[role.modelSettingKey] || '').trim();

                testBtn.disabled = true;
                setStatusBox(statusEl, 'info', `正在测试${role.label}接口...`);
                try {
                    const res = await testRoleConnection({ profileChoice, modelOverride });
                    setStatusBox(statusEl, res.ok ? 'ok' : 'err', formatTestResult(res));
                } catch (err) {
                    setStatusBox(statusEl, 'err', `测试出错：${err?.message || err}`);
                } finally {
                    testBtn.disabled = false;
                }
            });
        }
    }
}

/**
 * Binds tab navigation, run log selector, copy brief, and notes viewer events.
 */
function bindStudioNavigationAndLogEvents() {
    for (const key of TAB_KEYS) {
        const btn = document.getElementById(`sd_tab_btn_${key}`);
        if (btn) {
            btn.addEventListener('click', () => switchTab(key));
        }
    }

    const hideRecBtn = document.getElementById('sd_btn_hide_rec_tip');
    if (hideRecBtn) {
        hideRecBtn.addEventListener('click', () => {
            const s = getSettings();
            s.hideRecommendationTip = true;
            saveSettings();
            syncStepCardVisibility();
        });
    }

    const dryTestBtn = document.getElementById('sd_btn_dry_test');
    if (dryTestBtn) {
        dryTestBtn.addEventListener('click', () => void triggerDryTest());
    }

    const dryTestFromLogsBtn = document.getElementById('sd_btn_run_dry_from_logs');
    if (dryTestFromLogsBtn) {
        dryTestFromLogsBtn.addEventListener('click', () => void triggerDryTest());
    }

    const logSelector = document.getElementById('sd_log_selector');
    if (logSelector) {
        logSelector.addEventListener('change', () => {
            selectedLogIndex = Math.max(0, parseInt(logSelector.value, 10) || 0);
            renderRunLogs();
        });
    }

    const refreshLogsBtn = document.getElementById('sd_btn_refresh_logs');
    if (refreshLogsBtn) {
        refreshLogsBtn.addEventListener('click', () => renderRunLogs());
    }

    const viewNotesBtn = document.getElementById('sd_btn_view_notes');
    if (viewNotesBtn) {
        viewNotesBtn.addEventListener('click', () => {
            switchTab('logs');
            const notesDetails = document.getElementById('sd_notes_details');
            if (notesDetails) {
                notesDetails.open = true;
                notesDetails.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
            }
        });
    }

    const logDetailEl = document.getElementById('sd_log_detail');
    if (logDetailEl) {
        logDetailEl.addEventListener('click', async (event) => {
            const btn = event.target?.closest?.('button[data-action="copy-brief"]');
            if (!btn) return;
            const history = getSortedTraceHistory();
            const tr = history[selectedLogIndex] || history[0];
            const text = String(tr?.briefText || '');
            if (!text) return;

            try {
                if (globalThis.navigator?.clipboard?.writeText) {
                    await globalThis.navigator.clipboard.writeText(text);
                } else {
                    const ta = logDetailEl.querySelector('.sd-log-brief-text');
                    if (ta) {
                        ta.select();
                        document.execCommand?.('copy');
                    }
                }
                const oldText = btn.textContent;
                btn.textContent = '已复制';
                setTimeout(() => {
                    btn.textContent = oldText || '复制全文';
                }, 1500);
            } catch {
                btn.textContent = '请手动选中复制';
            }
        });
    }

    const resetBtn = document.getElementById('sd_btn_reset_settings');
    const resetStatusEl = document.getElementById('sd_reset_status');
    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            resetSettingsToDefault();
            syncSettingsToDom();
            refreshEcosystemBadges();
            setStatusBox(resetStatusEl, 'ok', '已恢复默认配置（你添加的自定义 API 均已完整保留）');
        });
    }
}

/**
 * Binds all settings inputs and action buttons once after settings HTML is mounted.
 */
function bindSettingsEvents() {
    if (typeof document === 'undefined') return;

    bindStudioNavigationAndLogEvents();
    bindCustomApiEvents();
    bindRoleSelectorEvents();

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

    const bindValue = (id, key, transform = (v) => v, onAfter = null) => {
        const el = document.getElementById(id);
        if (!el) return;
        const handler = () => {
            const s = getSettings();
            s[key] = transform(el.value);
            saveSettings();
            if (typeof onAfter === 'function') onAfter();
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
    bindValue('sd_director_mode', 'directorMode', (v) => {
        const mode = String(v || 'always');
        const s = getSettings();
        s.fastSignalMode = ['stage', 'fast_signal'].includes(mode) ? mode : '';
        cancelBookkeeperRun('mode_change', true);
        return s.fastSignalMode ? 'always' : mode;
    }, syncSettingsToDom);
    bindValue('sd_signal_ms', 'fastSignalHardTimeoutMs', toInt(500, 6000, 6000), syncSettingsToDom);
    bindValue('sd_signal_chars', 'fastSignalMaxChars', toInt(180, 1200, 1200), syncSettingsToDom);
    bindValue('sd_placement', 'stagePlacement');
    for (const [id, key] of [['sd_stage_seats', 'stageSeats'], ['sd_visibility', 'stageVisibility']]) {
        const el = document.getElementById(id);
        const onChange = () => {
            getChatStore()[key] = el.value;
            if (getContext()?.saveMetadataDebounced) getContext().saveMetadataDebounced();
            else void saveChatStore();
            updateStagePanel(getSettings());
        };
        el?.addEventListener('change', onChange);
        if (el?.tagName === 'TEXTAREA') el.addEventListener('input', onChange);
    }
    bindValue('sd_director_effort', 'directorThinkingEffort');
    bindValue('sd_posture', 'delegationPosture');
    bindCheckbox('sd_scan_wi', 'scanUntriggeredWorldInfo');
    bindCheckbox('sd_review_before_write', 'reviewBeforeWrite');
    bindValue('sd_max_brief_chars', 'maxBriefChars', toInt(400, 8000, 2800));

    bindCheckbox('sd_enable_role2', 'enableRole2Override');
    bindValue('sd_role2_model', 'role2ModelOverride', (v) => String(v || '').trim(), renderFlowBar);
    bindValue('sd_role2_rotate', 'role2RotateEvery', toInt(0, 100, 0));
    bindValue('sd_role2_effort', 'role2ReasoningEffort');

    bindCheckbox('sd_enable_detox', 'enableContextDetox');
    bindValue('sd_detox_keep', 'detoxKeepRecent', toInt(1, 30, 4));
    bindValue('sd_detox_step', 'detoxBatchStep', toInt(1, 20, 5));
    bindCheckbox('sd_protect_wi_depth', 'protectWorldInfoDepth');
    bindCheckbox('sd_reuse_qvink', 'reuseQvinkSummaries');
    bindCheckbox('sd_enable_bookkeeper', 'enableAsyncBookkeeper');
    bindValue('sd_bookkeeper_batch', 'bookkeeperBatchSize', toInt(1, 10, 4));
    bindValue('sd_bookkeeper_effort', 'bookkeeperThinkingEffort');

    bindCheckbox('sd_enable_cadence', 'enableCadenceTelemetry');
    bindValue('sd_cadence_window', 'cadenceWindow', toInt(2, 10, 4));

    bindCheckbox('sd_enable_npc', 'enableNpcSandbox');
    bindValue('sd_npc_mode', 'npcMode');
    bindValue('sd_max_npc', 'maxNpcAgents', toInt(1, 3, 2));
    bindValue('sd_npc_roster_hint', 'npcRosterHint', (v) => String(v || '').trim());
    bindValue('sd_npc_effort', 'npcThinkingEffort');
    bindValue('sd_max_concurrency', 'maxConcurrency', toInt(1, 4, 2));

    bindCheckbox('sd_direct_core_inject', 'directCoreChatInject');
    bindCheckbox('sd_yield_stepped', 'autoYieldSteppedThinking');
    bindCheckbox('sd_yield_amily2', 'autoYieldAmily2Detox');
    bindValue('sd_custom_framing', 'customFramingNote');

    const chatOverrideEl = document.getElementById('sd_chat_override');
    if (chatOverrideEl) {
        chatOverrideEl.addEventListener('change', () => {
            const store = getChatStore();
            const val = chatOverrideEl.value;
            store.chat_enabled = val === 'on' ? true : val === 'off' ? false : null;
            void saveChatStore();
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
            if (progressEl) {
                progressEl.className = 'sd-hint';
                progressEl.textContent = '正在扫描需要整理的旧楼层...';
            }
            try {
                const res = await runManualBackfill((p) => {
                    if (!progressEl) return;
                    if (typeof p === 'string') {
                        progressEl.textContent = p;
                    } else if (p && typeof p === 'object') {
                        if (p.status === 'empty') {
                            progressEl.textContent = '目前没有需要整理的旧楼层';
                        } else if (p.status === 'rate_limited') {
                            progressEl.className = 'sd-hint sd-text-err';
                            progressEl.textContent = `接口限流，已暂停（已完成 ${p.done ?? 0} / ${p.total ?? 0}）`;
                        } else {
                            progressEl.textContent = `整理进度：${p.done ?? 0} / ${p.total ?? 0}`;
                        }
                    }
                });
                if (progressEl) {
                    const saved = res?.done ?? 0;
                    const total = res?.total ?? 0;
                    if (res?.aborted) {
                        progressEl.className = 'sd-hint';
                        progressEl.textContent = `已取消整理（已保存 ${saved} 条旧楼笔记）`;
                    } else if (res?.rateLimited) {
                        progressEl.className = 'sd-hint sd-text-err';
                        progressEl.textContent = `接口请求太快触发限流，已暂停（已完成 ${saved} / ${total} 条，稍后再试）`;
                    } else if (res?.error) {
                        progressEl.className = 'sd-hint sd-text-err';
                        progressEl.textContent = `整理失败：${res.error}${saved > 0 ? `（此前已保存 ${saved} 条）` : ''}`;
                    } else if (total === 0) {
                        progressEl.className = 'sd-hint';
                        progressEl.textContent = '目前没有需要整理的旧楼层（最近保留楼层之外均已整理）';
                    } else {
                        progressEl.className = 'sd-hint sd-text-ok';
                        progressEl.textContent = `整理完成，新增 ${saved} 条旧楼笔记`;
                    }
                }
            } catch (err) {
                if (progressEl) {
                    progressEl.className = 'sd-hint sd-text-err';
                    progressEl.textContent = `整理中断：${err?.message || err}`;
                }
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
            if (progressEl) {
                progressEl.className = 'sd-hint';
                progressEl.textContent = '正在取消整理...';
            }
        });
    }

    const clearBtn = document.getElementById('sd_btn_clear_detox');
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            const store = getChatStore();
            store.detox_by_hash = {};
            void saveChatStore();
            syncSettingsToDom();
            if (progressEl) {
                progressEl.className = 'sd-hint';
                progressEl.textContent = '已清空当前聊天的旧楼整理缓存（原聊天记录不受影响）';
            }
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
 * @param {{ onRunDryTest?: (onProgress?: (msg: string) => void) => Promise<any> }} [options]
 */
export async function initUi(options = {}) {
    if (typeof options?.onRunDryTest === 'function') {
        dryTestRunner = options.onRunDryTest;
    }
    if (typeof document === 'undefined') return;
    if (document.getElementById('sd_settings_root')) {
        syncSettingsToDom();
        refreshEcosystemBadges();
        switchTab(activeTab);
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
    switchTab('pipeline');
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
            <button type="button" class="sd-live-stop menu_button">跳过</button>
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
 * Optional "Review Before Write" popup.
 * Returns edited suggestion string if confirmed, or `''` if skipped/cancelled.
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
        const swapped = (trace.detox.swappedCount || 0) + (trace.detox.reusedQvinkCount || 0);
        const missPart = trace.detox.missCount > 0 ? `（另有 ${trace.detox.missCount} 楼待整理）` : '';
        metaLines.push(`旧楼精简：已替换 ${swapped} 楼${missPart}`);
    }
    if (trace?.director?.plan?.action) {
        metaLines.push(
            trace.director.plan.action === 'write_now'
                ? '第 1 步导演：直接开写'
                : '第 1 步导演：已整理剧本备忘',
        );
    }
    if (trace?.npc?.impulses?.length) {
        metaLines.push(`第 2 步角色演练：${trace.npc.impulses.map((x) => x.name).join('、')}`);
    }

    wrapper.innerHTML = `
        <div class="sd-review-header">
            <strong>${escapeHtml(EXT_DISPLAY_NAME)} · 开写前审核剧本备忘</strong>
            <div class="sd-review-meta">${escapeHtml(metaLines.join(' · ') || '剧本备忘已准备好')}</div>
        </div>
        <p class="sd-review-hint">你可以直接修改下面这段发给主笔模型的剧本备忘；点“跳过备忘直接写”将不附带参考，直接让主笔回复。</p>
        <textarea class="sd-review-textarea text_pole" rows="12"></textarea>
    `;

    const textarea = wrapper.querySelector('textarea');
    if (textarea) textarea.value = briefText || '';

    const confirmType = ctx.POPUP_TYPE?.CONFIRM ?? 2;
    const result = await ctx.callGenericPopup(wrapper, confirmType, '', {
        okButton: '采用并开写',
        cancelButton: '跳过备忘直接写',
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

    const hasDirectorError = Boolean(trace.director?.error || trace.director?.refused);
    const hasNpcError = Array.isArray(trace.npc?.errors) && trace.npc.errors.length > 0;
    card.className = (hasDirectorError || hasNpcError)
        ? 'sd-trace-card sd-trace-card-error'
        : 'sd-trace-card';

    const summaryChips = [];
    if (trace.stage) summaryChips.push(`盲演 ${trace.stage.completedCount}/${trace.stage.requestedCount}`);
    else if (trace.fastSignal) {
        const fs = trace.fastSignal;
        summaryChips.push(`快讯:${fs.completedCount}/${fs.requestedCount}路 ${formatDuration(fs.durationMs)}`);
    } else if (trace.director?.refused) {
        summaryChips.push('①导演被拒答');
    } else if (trace.director?.error) {
        summaryChips.push('①导演失败');
    } else if (trace.director?.plan?.action) {
        const dur = trace.director.durationMs ? ` ${formatDuration(trace.director.durationMs)}` : '';
        summaryChips.push(
            trace.director.plan.action === 'write_now' ? `①导演:直接开写${dur}` : `①导演:已给建议${dur}`,
        );
    } else if (trace.director?.skipped) {
        summaryChips.push(`①导演:${formatSkipReason(trace.director.reason)}`);
    }

    if (trace.npc?.impulses?.length) {
        const dur = trace.npc.durationMs ? ` ${formatDuration(trace.npc.durationMs)}` : '';
        summaryChips.push(`②角色:${trace.npc.impulses.map((x) => x.name).join('/')}${dur}`);
    } else if (hasNpcError || trace.npc?.droppedCount > 0) {
        summaryChips.push(`②角色:${trace.npc.droppedCount || trace.npc.errors.length}位失败`);
    }

    if (trace.cadence?.positiveDirectives?.length) {
        summaryChips.push(`换节奏:${trace.cadence.positiveDirectives.length}条`);
    }
    if (trace.detox?.active) {
        summaryChips.push(`旧楼替换:${(trace.detox.swappedCount || 0) + (trace.detox.reusedQvinkCount || 0)}楼`);
    }
    if (trace.onstageOverride?.model || trace.onstageOverride?.reasoningEffort) {
        const modelLabel = trace.onstageOverride.model || '原模型';
        const effortLabel = trace.onstageOverride.reasoningEffort
            ? `/${formatEffortLabel(trace.onstageOverride.reasoningEffort)}`
            : '';
        summaryChips.push(`③正文微调:${modelLabel}${effortLabel}`);
    }

    const inj = describeInjectionStatus(trace);
    const bodyParts = trace.stage ? [stageRows(trace.stage)] : [];

    if (trace.briefChars > 0) {
        bodyParts.push(
            `<div class="sd-trace-row"><strong>送达验证：</strong><span class="sd-badge ${inj.cls}">${escapeHtml(inj.label)}</span>${inj.advice ? `<div class="sd-trace-warn">${escapeHtml(inj.advice)}</div>` : ''}</div>`,
        );
    }

    if (hasDirectorError) {
        const reasonText = formatDirectorError(trace.director.error, Boolean(trace.director.refused));
        bodyParts.push(
            `<div class="sd-trace-row sd-trace-error"><strong>① 导演策划未生效：</strong>${escapeHtml(reasonText)}<div class="sd-trace-muted">调用模型：${escapeHtml(trace.director.routeLabel || '未记录')} ｜ 本轮正文已照常生成，可打开插件设置点“测试”排查。</div></div>`,
        );
    } else if (trace.director?.plan) {
        const dirMeta = [
            trace.director.routeLabel ? `模型：${trace.director.routeLabel}` : '',
            trace.director.durationMs ? `耗时：${formatDuration(trace.director.durationMs)}` : '',
        ].filter(Boolean).join(' ｜ ');
        if (dirMeta) {
            bodyParts.push(`<div class="sd-trace-row sd-trace-muted">① 导演策划（${escapeHtml(dirMeta)}）</div>`);
        }
        if (trace.director.plan.plot_direction) {
            bodyParts.push(`<div class="sd-trace-row"><strong>本轮剧情走向：</strong>${escapeHtml(trace.director.plan.plot_direction)}</div>`);
        }
        if (trace.director.plan.reason) {
            bodyParts.push(`<div class="sd-trace-row"><strong>策划说明：</strong>${escapeHtml(trace.director.plan.reason)}</div>`);
        }
        if (trace.director.plan.canon_and_lore_facts?.length) {
            bodyParts.push(
                `<div class="sd-trace-row"><strong>核对到的设定与后果：</strong><ul>${trace.director.plan.canon_and_lore_facts.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul></div>`,
            );
        }
        if (trace.director.plan.conflict_hard_bone) {
            bodyParts.push(`<div class="sd-trace-row"><strong>保持的冲突张力：</strong>${escapeHtml(trace.director.plan.conflict_hard_bone)}</div>`);
        }
    }

    if (trace.fastSignal) {
        const fs = trace.fastSignal;
        if (fs.continuity) {
            if (fs.continuity.scene_anchor) bodyParts.push(`<div class="sd-trace-row"><strong>连续性场景锚点：</strong>${escapeHtml(fs.continuity.scene_anchor)}</div>`);
            if (fs.continuity.continuity_facts?.length) bodyParts.push(`<div class="sd-trace-row"><strong>连续性事实：</strong><ul>${fs.continuity.continuity_facts.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`);
            if (fs.continuity.causal_pressure) bodyParts.push(`<div class="sd-trace-row"><strong>因果压力：</strong>${escapeHtml(fs.continuity.causal_pressure)}</div>`);
        }
        if (fs.character?.character_signals?.length) {
            bodyParts.push(`<div class="sd-trace-row"><strong>角色快讯：</strong><ul>${fs.character.character_signals.map((x) => `<li>${escapeHtml(x.name)}：${escapeHtml(x.impulse || '')}；${escapeHtml(x.friction || '')}</li>`).join('')}</ul></div>`);
        }
        if (fs.errors?.length) bodyParts.push(`<div class="sd-trace-row sd-trace-warn">${escapeHtml(fs.errors.join('；'))}</div>`);
    }

    if (trace.npc?.impulses?.length) {
        const npcMeta = [
            trace.npc.routeLabel ? `模型：${trace.npc.routeLabel}` : '',
            trace.npc.durationMs ? `耗时：${formatDuration(trace.npc.durationMs)}` : '',
            trace.npc.source && trace.npc.source !== 'none' ? formatNpcSource(trace.npc.source) : '',
        ].filter(Boolean).join(' ｜ ');
        const npcHtml = trace.npc.impulses.map((imp) => (
            `<li><strong>${escapeHtml(imp.name)}</strong>：${escapeHtml(imp.gut_reaction)}`
            + (imp.blunt_line_or_action ? ` ｜ <em>${escapeHtml(imp.blunt_line_or_action)}</em>` : '')
            + '</li>'
        )).join('');
        bodyParts.push(
            `<div class="sd-trace-row"><strong>② 角色独立反应</strong>${npcMeta ? ` <span class="sd-trace-muted">（${escapeHtml(npcMeta)}）</span>` : ''}：<ul>${npcHtml}</ul></div>`,
        );
    }
    if (hasNpcError) {
        bodyParts.push(
            `<div class="sd-trace-row sd-trace-error"><strong>② 角色演练失败：</strong>${escapeHtml(trace.npc.errors.join('；'))}</div>`,
        );
    } else if (trace.npc?.droppedCount > 0) {
        bodyParts.push(`<div class="sd-trace-row sd-trace-warn">有 ${trace.npc.droppedCount} 位角色演练失败或被拒答，已自动忽略。</div>`);
    }

    if (trace.cadence?.summaryLine) {
        bodyParts.push(`<div class="sd-trace-row"><strong>节奏检查：</strong>${escapeHtml(trace.cadence.summaryLine)}</div>`);
    }
    if (trace.cadence?.positiveDirectives?.length) {
        bodyParts.push(
            `<div class="sd-trace-row"><strong>换节奏提示：</strong><ul>${trace.cadence.positiveDirectives.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul></div>`,
        );
    }
    if (trace.briefChars > 0) {
        bodyParts.push(`<div class="sd-trace-row sd-trace-muted">本轮准备了 ${trace.briefChars} 字剧本备忘（可在插件「运行记录」查看全文，绝不修改聊天记录）</div>`);
    }

    card.innerHTML = `
        <summary>${escapeHtml(EXT_DISPLAY_NAME)} · ${escapeHtml(summaryChips.join(' · ') || '已运行')}</summary>
        <div class="sd-trace-body">${bodyParts.join('') || '<div class="sd-trace-muted">本轮正常回复，未附加额外提示</div>'}</div>
    `;
}

function updateStagePanel(s) {
    const byId = id => document.getElementById(id);
    const stage = s.fastSignalMode === 'stage', compact = stage || s.fastSignalMode === 'fast_signal';
    const show = (el, on) => { if (el) el.style.display = on ? '' : 'none'; };
    const text = (el, v) => { if (el) el.textContent = v; };
    for (const id of ['sd_stage_panel']) show(byId(id), stage);
    show(byId('sd_step4_card'), !stage);
    show(byId('sd_signal_limits'), compact);
    for (const el of document.querySelectorAll('#sd_settings_root .sd-legacy-item')) show(el, !stage);
    show(byId('sd_enable_role2')?.closest('label'), !compact);
    const seats = parseSeats(getChatStore().stageSeats, getContext()?.name1);
    text(byId('sd_stage_status'), seats.length ? `有效席位：${seats.map(x => x.name).join('、')}。调整场景后请同步更新本席资料。` : '未设席位，仅本地节奏检查，不发演员请求。');
    const warnings = [];
    for (const [i, role] of ROLE_CONFIGS.slice(0,2).entries()) {
        const legacyName = i ? '角色演练' : '导演策划';
        const tag = stage ? `席位 ${i+1} · ${seats[i]?.name || '未设演员'}` : `步骤 ${i+1} · ${compact ? (i ? '角色快讯' : '连续性快讯') : legacyName}`;
        const card = byId(`sd_step${i+1}_card`);
        text(card?.querySelector('.sd-step-title strong'), tag);
        text(card?.querySelector('.sd-step-badge'), compact ? '写前并行' : `写前第 ${i+1} 步`);
        const active = i ? s.enableNpcSandbox : s.enableRole1Director;
        const warn = routeWarning(s[role.profileSettingKey], s[role.modelSettingKey]);
        if (warn && active && (!stage || seats[i])) warnings.push(`${tag}：${compact ? warn : '传统模式可能使用当前主笔，请检查路由'}`);
    }
    if (!stage && s.enableAsyncBookkeeper && routeWarning(s.bookkeeperProfile, s.bookkeeperModel)) warnings.push('后台整理：请指定可用的辅助模型');
    text(byId('sd_first_desc'), stage ? '只使用第一席的资料与可见输入，最多 240 输出 tokens。' : compact ? '连续性与因果压力，可能与数据库推进重复。' : '策划与设定核对，传统模式没有 6 秒总时限。');
    text(byId('sd_second_desc'), stage ? '独立请求，不接收第一席的资料或输出。' : compact ? '角色立场与现场焦点。' : '按传统流程演练角色反应。');
    text(byId('sd_route_warn'), warnings.join('；'));
    show(byId('sd_route_warn'), warnings.length > 0);
}
function stageRows(stage) {
    const rows = [stage.routeLabel, ...stage.actors.map(a => `${a.name}：${a.move} · ${a.ms} ms`), ...stage.diagnostics,
        stage.rhythm?.reason, stage.rhythm?.cue && `节拍建议：${stage.rhythm.cue}`, stage.audit && `实际正文：${stage.audit}`];
    return rows.filter(Boolean).map(x => `<div class="sd-trace-row">${escapeHtml(x)}</div>`).join('');
}
