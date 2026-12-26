import { getContext, getCustomApiById } from './state.js';
import { getAvailableConnectionProfiles, resolveProfileId } from './llm_client.js';

export const clamp = (n, lo, hi, def) => Math.max(lo, Math.min(hi, Math.floor(Number(n)) || def));
export const deadlineMs = (s) => clamp(s.fastSignalHardTimeoutMs, 500, 6000, 6000);
export const signalLimit = (s) => clamp(s.fastSignalMaxChars, 180, 1200, 1200);

// No silent fallthrough from an unavailable auxiliary profile to the active writer.
export function routeWarning(profile, model) {
    const p = String(profile || 'inherit').trim() || 'inherit';
    const m = String(model || '').trim();
    if (p === 'inherit') return m ? '' : '未指定辅助模型，已跳过，避免误调当前主笔';
    if (p.startsWith('custom:')) {
        const api = getCustomApiById(p.slice(7));
        return api && (m || String(api.defaultModel || '').trim()) ? '' : '自定义接口缺失或未指定模型';
    }
    const found = getAvailableConnectionProfiles().find(x => x.id === resolveProfileId(p));
    if (!found || !getContext()?.ConnectionManagerRequestService?.sendRequest) return '酒馆连接配置不可用，已跳过';
    return m || found.model ? '' : '连接配置没有指定模型';
}

// POSITIVE deadline on the whole operation, not on each HTTP attempt. Ignore providers
// that resolve after abort, even if they fail to implement AbortSignal properly.
export async function parallelUntil(tasks, deadlineAt, signal) {
    const results = [], errors = [], started = Date.now();
    const ctrl = new AbortController();
    let timer, finish, closed = false, requested = 0, timedOut = false;
    const stop = new Promise(resolve => { finish = resolve; });
    const abort = () => { closed = true; finish(); ctrl.abort('prewrite_cancel'); };
    const timeout = () => { timedOut = true; abort(); };
    const valid = () => !closed && !signal?.aborted && Date.now() < deadlineAt;
    try {
        if (signal?.aborted) abort();
        else if (started >= deadlineAt) timeout();
        else {
            signal?.addEventListener('abort', abort, { once: true });
            timer = setTimeout(timeout, Math.max(1, deadlineAt - Date.now()));
            await Promise.race([stop, Promise.all(tasks.map(async (task, index) => {
                if (!valid()) return;
                requested++;
                try {
                    const res = await task(ctrl.signal);
                    if (valid()) results[index] = res;
                } catch {
                    if (valid()) errors.push(`第 ${index + 1} 路调用失败`);
                }
            }))]);
            if (!closed && Date.now() >= deadlineAt) timeout();
        }
    } finally {
        closed = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
    if (timedOut) errors.push('写前总时限已到，仅保留已完成的结果');
    return { results: results.filter(Boolean), errors, timedOut, requestedCount: requested, durationMs: Date.now() - started };
}

export function wrapNotes(lines, limit) {
    const prefix = '<story_director_notes>\n', suffix = '\n</story_director_notes>';
    const rows = [];
    let left = limit - prefix.length - suffix.length;
    for (const line of lines) {
        const text = String(line || '').trim().replace(/[<>{}]/g, '');
        if (text && text.length <= left) { rows.push(text); left -= text.length + 1; }
    }
    return rows.length > 1 ? prefix + rows.join('\n') + suffix : '';
}
