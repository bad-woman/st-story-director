import { estimateTokens } from './tag_sanitizer.js';

// ST passes getMaxPromptTokens(), i.e. the response allowance is already removed.
export function inputBudget(ctx, explicit) {
    if (Number.isFinite(explicit)) return Math.max(0, explicit);
    const o = ctx?.chatCompletionSettings;
    const guess = Number(o?.openai_max_context) - Number(o?.openai_max_tokens);
    return Number.isFinite(guess) ? Math.max(0, guess) : null;
}
export function messageText(msg) {
    if (typeof msg?.content === 'string') return msg.content;
    if (Array.isArray(msg?.content)) return msg.content.map(p => typeof p === 'string' ? p : p?.text || '').join('\n');
    return typeof msg?.mes === 'string' ? msg.mes : '';
}

// A local estimate, not a claim that every provider uses the same tokenizer.
export function fits(messages, notes, budget) {
    if (budget == null) return true;
    let count = 96 + Math.ceil(estimateTokens(notes) * 1.2);
    for (let i = messages.length - 1; i >= 0 && count <= budget; i--) {
        const m = messages[i];
        count += 8 + Math.ceil(estimateTokens(messageText(m)) * 1.15);
        if (m?.tool_calls) count += estimateTokens(JSON.stringify(m.tool_calls));
        if (Array.isArray(m?.content)) count += 1024 * m.content.filter(x => x?.type && x.type !== 'text').length;
    }
    return count <= budget;
}

const norm = s => String(s || '').replace(/\s+/g, '');
function userPosition(messages, anchors) {
    // Not necessarily the last role=user: a preset may end with PHI/user and a prefill.
    const keys = anchors.map(norm).filter(Boolean);
    if (!keys.length) return -1;
    let partial = -1, suffixed = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'user') continue;
        const body = norm(messageText(messages[i]));
        if (keys.includes(body)) return i;
        if (partial < 0 && keys.some(x => x.length >= 4 && body.includes(x))) partial = i;
        if (suffixed < 0 && keys.some(x => body.endsWith(x) && body.length <= x.length + 24)) suffixed = i;
    }
    return partial >= 0 ? partial : suffixed;
}

// In strict mode the registered macro returns only an opaque, per-turn sentinel.
// Replace the first *system* occurrence; scrub duplicates and any accidental
// non-system occurrence so the sentinel never leaks to the provider.
function slots(messages, marker) {
    const systemHits = [], nonSystemHits = [];
    if (!marker) return { systemHits, nonSystemHits };
    for (const m of messages) {
        const target = m?.role === 'system' ? systemHits : nonSystemHits;
        if (typeof m?.content === 'string' && m.content.includes(marker)) target.push([m, 'content']);
        if (Array.isArray(m?.content)) m.content.forEach((p, i) => {
            if (typeof p === 'string' && p.includes(marker)) target.push([m.content, i]);
            if (typeof p?.text === 'string' && p.text.includes(marker)) target.push([p, 'text']);
        });
    }
    return { systemHits, nonSystemHits };
}

export function placeNotes(messages, armed, out) {
    const { trace, budget, marker, anchors, placement } = out;
    const { systemHits: slot, nonSystemHits } = slots(messages, marker);
    const already = messages.some(m => messageText(m).includes(armed));
    const position = userPosition(messages, anchors);
    // generateRaw/other plugins can also emit PROMPT_READY. Leave our turn armed.
    if (!already && !slot.length && !nonSystemHits.length && position < 0) return false;
    let payload = '';
    if (already) {
        trace.injectionVerified = true;
        trace.injectionMethod = placement === 'direct' ? 'core_chat_direct' : 'extension_prompt';
    } else if (placement === 'slot' && !slot.length) {
        trace.injectionMethod = 'slot_missing';
    } else if (!fits(messages, armed, budget)) {
        trace.injectionMethod = 'budget_skip';
    } else if (slot.length) {
        payload = armed;
        trace.injectionMethod = 'preset_slot';
        trace.injectionVerified = true;
    } else if (position >= 0) {
        messages.splice(position, 0, { role: 'system', content: armed });
        trace.injectionVerified = true;
        trace.injectionMethod = 'prompt_ready_splice';
    }
    for (const [obj, key] of slot) {
        const parts = obj[key].split(marker);
        obj[key] = parts.shift() + payload + parts.join('');
        payload = '';
    }
    for (const [obj, key] of nonSystemHits) {
        obj[key] = obj[key].split(marker).join('');
    }
    return true;
}
