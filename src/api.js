/**
 * AI Actor & Plot Player v1.0.0 - 多通道连接引擎：
 * 1. custom_gateway : 独立外部 OpenAI 兼容 API（浏览器直连 + SSE 流 + 429/5xx 指数退避重试）
 * 2. st_profile     : 酒馆内置 Connection Profile 连接配置档（ConnectionManagerRequestService，密钥留服务端免填 Key、走酒馆后端转发免 CORS！）
 * 3. st_main        : 零配置直接复用酒馆当前主连接（generateRaw）
 */

import { getSettings, getChatState } from './state.js';
import { extractRoleplayContext, buildDirectorPromptPayload } from './context.js';

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524]);

export function buildEndpointUrl(baseUrl, pathSuffix) {
    let clean = (baseUrl || '').trim().replace(/\/+$/, '');
    if (!clean) {
        throw new Error('请先在插件设置中填写外部 API Base URL（或切换为酒馆内置 Connection Profile 模式）');
    }
    if (clean.endsWith('/chat/completions')) {
        clean = clean.slice(0, -'/chat/completions'.length);
    }
    return `${clean}${pathSuffix}`;
}

/**
 * [v0.9 新增] 读取酒馆内置 Connection Manager 保存的所有连接配置档列表
 */
export function listStConnectionProfiles() {
    if (typeof globalThis.SillyTavern === 'undefined') return [];
    const context = SillyTavern.getContext();
    const profiles = context?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];

    return profiles
        .filter((p) => p && typeof p === 'object' && (p.id || p.name))
        .map((p) => ({
            id: String(p.id || p.name),
            name: String(p.name || p.id),
            api: String(p.api || p['api-type'] || ''),
            model: String(p.model || ''),
            preset: String(p.preset || ''),
        }));
}

export function isConnectionManagerAvailable() {
    if (typeof globalThis.SillyTavern === 'undefined') return false;
    const context = SillyTavern.getContext();
    return typeof context?.ConnectionManagerRequestService?.sendRequest === 'function';
}

/**
 * [v0.9 新增] 按 ID 优先、名称兜底定位目标酒馆 Connection Profile（防止用户导入备份后 Profile UUID 变化导致失联）
 */
export function resolveTargetConnectionProfile(profileId, profileNameFallback = '', profilesList = null) {
    const list = Array.isArray(profilesList) ? profilesList : listStConnectionProfiles();
    if (!list.length) return null;

    if (profileId) {
        const byId = list.find((p) => p.id === String(profileId));
        if (byId) return byId;
    }
    if (profileNameFallback) {
        const byName = list.find((p) => p.name === String(profileNameFallback));
        if (byName) return byName;
    }
    return null;
}

/**
 * 智能合并流式字段：同时兼容「累积式全量流（SillyTavern sendStreamingRequest 标准 {text, reasoning}）」与「增量 Delta 流」
 */
export function mergeStreamChunkText(prevAcc, incomingChunk) {
    const inc = String(incomingChunk ?? '');
    if (!inc) return prevAcc;
    if (!prevAcc) return inc;
    // 若新到达的字符串以之前累积的完整内容开头（且长度不小于之前），说明底层生成器产出的是累积全量快照
    if (inc.length >= prevAcc.length && inc.startsWith(prevAcc)) {
        return inc;
    }
    return prevAcc + inc;
}

export function parseDirectorJson(rawText, externalReasoning = '') {
    let text = String(rawText || '').trim();
    let extractedThink = String(externalReasoning || '').trim();

    const thinkMatch = text.match(/<(?:think|thinking)>([\s\S]*?)<\/(?:think|thinking)>/i);
    if (thinkMatch) {
        if (!extractedThink) {
            extractedThink = thinkMatch[1].trim();
        }
        text = text.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '').trim();
    }

    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenceMatch ? fenceMatch[1].trim() : text;

    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
            const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
            const fallbackMono = extractedThink ? extractedThink.slice(-95) : '';
            const mono = String(parsed.inner_monologue || parsed.thought || fallbackMono || '').trim();
            const replyText = String(parsed.reply || parsed.user_reply || '').trim();

            return {
                mood: String(parsed.mood || '').trim().slice(0, 24),
                inner_monologue: mono,
                thought: mono,
                impression_update: String(parsed.impression_update || '').trim(),
                reply: replyText,
                user_reply: replyText,
                progress: Math.max(0, Math.min(100, Number(parsed.progress) || 0)),
                goal_reached: Boolean(parsed.goal_reached),
                canon_fact: String(parsed.canon_fact || '').trim(),
                director_note: String(parsed.director_note || '').trim(),
            };
        } catch (err) {
            console.warn('[AIActor] JSON 解析失败，启用纯文本台词降级:', err);
        }
    }

    const fallbackMono = (extractedThink ? extractedThink.slice(-95) : '') || '（直觉本能反应）';
    return {
        mood: '',
        inner_monologue: fallbackMono,
        thought: fallbackMono,
        impression_update: '',
        reply: text,
        user_reply: text,
        progress: 0,
        goal_reached: false,
        canon_fact: '',
        director_note: '',
    };
}

export function buildCompanionSendSlashCommand(companionName, replyText, triggerReply = true) {
    const safeName = String(companionName || '同伴')
        .replace(/["\\\r\n|]/g, '')
        .trim() || '同伴';

    let safeBody = String(replyText || '').trim();
    if (safeBody.startsWith('/')) {
        safeBody = ` ${safeBody}`;
    }
    safeBody = safeBody
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|');

    return triggerReply
        ? `/send name="${safeName}" ${safeBody} | /trigger`
        : `/send name="${safeName}" ${safeBody}`;
}

export function sleepWithAbort(ms, userSignal) {
    return new Promise((resolve, reject) => {
        if (userSignal?.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
            return;
        }
        let timer = null;
        const onAbort = () => {
            if (timer) clearTimeout(timer);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
        };
        userSignal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
            userSignal?.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(0, ms));
    });
}

function computeRetryDelayMs(attemptIndex, baseDelayMs, retryAfterHeader = null) {
    if (retryAfterHeader) {
        const sec = Number(retryAfterHeader);
        if (!Number.isNaN(sec) && sec > 0) {
            return Math.min(15000, Math.round(sec * 1000));
        }
    }
    const base = Math.max(100, Number(baseDelayMs) || 1200);
    const exp = base * (2 ** attemptIndex);
    const jitter = Math.floor(Math.random() * Math.min(300, Math.round(base * 0.25)));
    return Math.min(15000, exp + jitter);
}

export async function fetchWithTimeoutAndRetry({
    url,
    options = {},
    userSignal = null,
    firstByteTimeoutMs = 45000,
    maxRetries = 2,
    retryBaseDelayMs = 1200,
    onRetryNotice = null,
    fetchImpl = globalThis.fetch,
}) {
    const allowedRetries = Math.max(0, Number(maxRetries) ?? 2);
    const timeoutBudget = Math.max(200, Number(firstByteTimeoutMs) || 45000);

    let lastError = null;

    for (let attempt = 0; attempt <= allowedRetries; attempt++) {
        if (userSignal?.aborted) {
            const abortErr = new Error('请求已被用户取消');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        const attemptCtrl = new AbortController();
        let timedOut = false;

        const forwardUserAbort = () => attemptCtrl.abort();
        userSignal?.addEventListener('abort', forwardUserAbort, { once: true });

        const timer = setTimeout(() => {
            timedOut = true;
            attemptCtrl.abort();
        }, timeoutBudget);

        try {
            const response = await fetchImpl(url, {
                ...options,
                signal: attemptCtrl.signal,
            });

            clearTimeout(timer);
            userSignal?.removeEventListener('abort', forwardUserAbort);

            if (response.ok) {
                return response;
            }

            const status = response.status;
            const errBody = await response.text().catch(() => '');

            if (!RETRYABLE_HTTP_STATUSES.has(status) || attempt >= allowedRetries) {
                const finalErr = new Error(`外部 API 请求失败 (${status}): ${errBody.slice(0, 180)}`);
                finalErr.status = status;
                finalErr.nonRetryable = !RETRYABLE_HTTP_STATUSES.has(status);
                throw finalErr;
            }

            const retryAfter = response.headers?.get?.('retry-after') || null;
            const waitMs = computeRetryDelayMs(attempt, retryBaseDelayMs, retryAfter);
            if (typeof onRetryNotice === 'function') {
                onRetryNotice({
                    attempt: attempt + 1,
                    maxRetries: allowedRetries,
                    reason: `网关返回 HTTP ${status}`,
                    waitMs,
                });
            }
            await sleepWithAbort(waitMs, userSignal);
        } catch (err) {
            clearTimeout(timer);
            userSignal?.removeEventListener('abort', forwardUserAbort);

            if (userSignal?.aborted || (err.name === 'AbortError' && !timedOut)) {
                const abortErr = new Error('请求已被用户取消');
                abortErr.name = 'AbortError';
                throw abortErr;
            }

            if (err.nonRetryable) {
                throw err;
            }

            const reasonLabel = timedOut
                ? `首包等待超时 (>${(timeoutBudget / 1000).toFixed(1)}s)`
                : (err.message || '网络异常');

            lastError = timedOut
                ? new Error(`外部网关首包响应超时 (${(timeoutBudget / 1000).toFixed(1)}s)，请检查模型状态或适当调大超时秒数`)
                : err;

            if (attempt >= allowedRetries) {
                throw lastError;
            }

            const waitMs = computeRetryDelayMs(attempt, retryBaseDelayMs, null);
            if (typeof onRetryNotice === 'function') {
                onRetryNotice({
                    attempt: attempt + 1,
                    maxRetries: allowedRetries,
                    reason: reasonLabel,
                    waitMs,
                });
            }
            await sleepWithAbort(waitMs, userSignal);
        }
    }

    throw lastError || new Error('外部网关请求失败');
}

export async function consumeSseChatStream(readableStream, onProgress, { chunkTimeoutMs = 45000, userSignal = null } = {}) {
    const reader = readableStream.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let contentAcc = '';
    let reasoningAcc = '';
    let streamDone = false;

    const readWithIdleTimeout = async () => {
        if (!chunkTimeoutMs || chunkTimeoutMs <= 0) {
            return reader.read();
        }
        let timer = null;
        const onUserAbort = () => {
            if (timer) clearTimeout(timer);
            reader.cancel().catch(() => {});
        };
        userSignal?.addEventListener('abort', onUserAbort, { once: true });

        try {
            return await Promise.race([
                reader.read(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const err = new Error(`SSE 流分块空闲超时 (>${(chunkTimeoutMs / 1000).toFixed(1)}s 无新数据)`);
                        err.name = 'StreamTimeoutError';
                        reject(err);
                    }, chunkTimeoutMs);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
            userSignal?.removeEventListener('abort', onUserAbort);
        }
    };

    const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) return;
        if (!line.startsWith('data:')) return;

        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') {
            streamDone = true;
            return;
        }

        try {
            const packet = JSON.parse(dataStr);
            const delta = packet?.choices?.[0]?.delta;
            if (!delta) return;

            const rChunk = delta.reasoning_content ?? delta.reasoning ?? '';
            const cChunk = delta.content ?? '';

            if (rChunk) reasoningAcc += rChunk;
            if (cChunk) contentAcc += cChunk;

            if ((rChunk || cChunk) && typeof onProgress === 'function') {
                onProgress({ contentAcc, reasoningAcc });
            }
        } catch (_err) {
            // Ignore heartbeat frames
        }
    };

    try {
        while (!streamDone) {
            if (userSignal?.aborted) {
                const abortErr = new Error('流读取已取消');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            const { value, done } = await readWithIdleTimeout();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            let newlineIdx;
            while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newlineIdx);
                buffer = buffer.slice(newlineIdx + 1);
                processLine(line);
                if (streamDone) break;
            }
        }
        buffer += decoder.decode();
        if (!streamDone && buffer.trim()) {
            for (const remLine of buffer.split('\n')) {
                processLine(remLine);
            }
        }
    } finally {
        reader.releaseLock();
    }

    return { contentAcc, reasoningAcc };
}

/**
 * [v0.9 新增核心] 通过酒馆内置 ConnectionManagerRequestService.sendRequest 发送请求
 * - 密钥由酒馆后端从 secrets.json 自动注入，前端无需填写 API Key，且走酒馆服务端转发彻底免除 CORS 限制
 * - 兼容流式 AsyncGenerator（{text, reasoning} 累积流或增量流）及非流式自动回退（Text Completion / 不支持流式的配置档）
 * - 内置 429/5xx 指数退避重试与用户 Stop 信号即时中断
 */
export async function requestViaStConnectionProfile({
    profileId,
    profileNameFallback = '',
    messages,
    maxTokens = 1400,
    enableStreaming = true,
    overridePayload = {},
    userSignal = null,
    timeoutMs = 45000,
    maxRetries = 2,
    retryBaseDelayMs = 1200,
    onStreamChunkUi = null,
    onRetryUi = null,
    serviceOverride = null,
    profilesOverride = null,
}) {
    const context = typeof globalThis.SillyTavern !== 'undefined' ? SillyTavern.getContext() : null;
    const service = serviceOverride || context?.ConnectionManagerRequestService;
    if (!service || typeof service.sendRequest !== 'function') {
        throw new Error('当前酒馆环境未提供 ConnectionManagerRequestService（请确认酒馆版本 >= 1.12.14 且已启用内置 Connection Profiles 扩展）');
    }

    const targetProfile = resolveTargetConnectionProfile(profileId, profileNameFallback, profilesOverride);
    if (!targetProfile) {
        throw new Error('请先在插件设置中选择一个有效的酒馆 Connection Profile 连接配置档');
    }

    const allowedRetries = Math.max(0, Number(maxRetries) ?? 2);
    const tokenBudget = Math.max(256, Number(maxTokens) || 1400);

    const executeSingleAttempt = async (wantStream, attemptSignal) => {
        let rawResult = await service.sendRequest(
            targetProfile.id,
            messages,
            tokenBudget,
            {
                stream: wantStream,
                signal: attemptSignal,
                extractData: true,
                // 保持 false：我们已在 messages 中完成第一主角视角提示词与预设视角镜像反转，避免叠加 NPC 原始预设造成视角冲突
                includePreset: false,
                includeInstruct: false,
            },
            overridePayload && Object.keys(overridePayload).length > 0 ? overridePayload : undefined,
        );

        if (typeof rawResult === 'function') {
            rawResult = await rawResult();
        }

        // 流式 AsyncGenerator 消费
        if (rawResult && typeof rawResult[Symbol.asyncIterator] === 'function') {
            let contentAcc = '';
            let reasoningAcc = '';
            let lastUiTick = 0;

            for await (const chunk of rawResult) {
                if (attemptSignal?.aborted) {
                    const abortErr = new Error('请求已取消');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (typeof chunk === 'string') {
                    contentAcc = mergeStreamChunkText(contentAcc, chunk);
                } else if (chunk && typeof chunk === 'object') {
                    const cField = chunk.text ?? chunk.content ?? chunk?.choices?.[0]?.delta?.content ?? '';
                    const rField = chunk.reasoning ?? chunk.reasoning_content ?? chunk?.choices?.[0]?.delta?.reasoning_content ?? '';
                    if (cField) contentAcc = mergeStreamChunkText(contentAcc, cField);
                    if (rField) reasoningAcc = mergeStreamChunkText(reasoningAcc, rField);
                }

                if (typeof onStreamChunkUi === 'function' && (contentAcc || reasoningAcc)) {
                    const now = Date.now();
                    if (now - lastUiTick >= 110) {
                        lastUiTick = now;
                        onStreamChunkUi({ contentAcc, reasoningAcc });
                    }
                }
            }
            return { content: contentAcc, reasoning: reasoningAcc };
        }

        // 非流式结果归一化
        if (typeof rawResult === 'string') {
            return { content: rawResult, reasoning: '' };
        }
        const content = String(
            rawResult?.content
            ?? rawResult?.text
            ?? rawResult?.choices?.[0]?.message?.content
            ?? '',
        );
        const reasoning = String(
            rawResult?.reasoning
            ?? rawResult?.reasoning_content
            ?? rawResult?.choices?.[0]?.message?.reasoning_content
            ?? '',
        );
        return { content, reasoning };
    };

    let lastErr = null;
    for (let attempt = 0; attempt <= allowedRetries; attempt++) {
        if (userSignal?.aborted) {
            const abortErr = new Error('请求已被用户取消');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        const attemptCtrl = new AbortController();
        let timedOut = false;
        const forwardAbort = () => attemptCtrl.abort();
        userSignal?.addEventListener('abort', forwardAbort, { once: true });

        const timer = setTimeout(() => {
            timedOut = true;
            attemptCtrl.abort();
        }, Math.max(1000, timeoutMs));

        try {
            let resultPair;
            try {
                resultPair = await executeSingleAttempt(Boolean(enableStreaming), attemptCtrl.signal);
            } catch (streamErr) {
                // 若选中的配置档不支持流式（例如部分 Text Completion 后端），且并非用户取消或超时，则自动无缝回退非流式一次
                if (enableStreaming && !userSignal?.aborted && !timedOut && streamErr?.name !== 'AbortError') {
                    console.warn('[AIActor] Connection Profile 流式调用受限，自动降级为非流式请求:', streamErr.message);
                    resultPair = await executeSingleAttempt(false, attemptCtrl.signal);
                } else {
                    throw streamErr;
                }
            }

            clearTimeout(timer);
            userSignal?.removeEventListener('abort', forwardAbort);

            if (!resultPair.content && !resultPair.reasoning) {
                throw new Error(`连接配置档「${targetProfile.name}」返回内容为空`);
            }
            return resultPair;
        } catch (err) {
            clearTimeout(timer);
            userSignal?.removeEventListener('abort', forwardAbort);

            if (userSignal?.aborted || (err.name === 'AbortError' && !timedOut)) {
                const abortErr = new Error('请求已被用户取消');
                abortErr.name = 'AbortError';
                throw abortErr;
            }

            const status = Number(err.status) || 0;
            const msgStr = String(err.message || '');
            const isAuthOrConfigErr = err.nonRetryable
                || status === 400 || status === 401 || status === 403 || status === 404
                || /\b(401|403|unauthorized|invalid api key)\b/i.test(msgStr);

            lastErr = timedOut
                ? new Error(`连接配置档「${targetProfile.name}」响应超时 (>${(timeoutMs / 1000).toFixed(0)}s)`)
                : err;

            if (isAuthOrConfigErr || attempt >= allowedRetries) {
                throw lastErr;
            }

            const waitMs = computeRetryDelayMs(attempt, retryBaseDelayMs, null);
            if (typeof onRetryUi === 'function') {
                onRetryUi({
                    attempt: attempt + 1,
                    maxRetries: allowedRetries,
                    reason: timedOut ? '配置档请求超时' : (msgStr.slice(0, 48) || '连接配置档瞬态异常'),
                    waitMs,
                });
            }
            await sleepWithAbort(waitMs, userSignal);
        }
    }

    throw lastErr || new Error('Connection Profile 请求失败');
}

/**
 * [v0.9 新增] 零配置复用酒馆当前激活的主聊天连接 (generateRaw)
 */
export async function requestViaStMainConnection({ systemContent, userContent }) {
    const context = SillyTavern.getContext();
    if (typeof context?.generateRaw !== 'function') {
        throw new Error('当前酒馆版本未暴露 generateRaw 接口，请改用 Connection Profile 或独立外部 API 模式');
    }
    const rawReply = await context.generateRaw({
        systemPrompt: systemContent,
        prompt: userContent,
    });
    const content = String(rawReply || '').trim();
    if (!content) {
        throw new Error('酒馆当前主连接返回为空，请确认顶栏主 API 已连接成功');
    }
    return { content, reasoning: '' };
}

/**
 * 统一角色扮演推演请求分发路由（根据 settings.connectionSource 自动分发到 st_profile / st_main / custom_gateway）
 */
export async function requestExternalDirectorDecision(signal, { onStreamChunkUi = null, onRetryUi = null } = {}) {
    const settings = getSettings();
    const chatState = getChatState();
    const { systemContent, userContent, requestBody } = await buildDirectorPromptPayload();

    const timeoutMs = Math.max(5, Number(settings.firstByteTimeoutSec) || 45) * 1000;
    const source = settings.connectionSource || 'custom_gateway';

    // 通道 A：酒馆内置 Connection Profile（免填 Key + 走酒馆后端转发免 CORS！）
    if (source === 'st_profile') {
        const overridePayload = {};
        if (settings.usePresetSampling && settings.importedPresetData?.sampling) {
            overridePayload.temperature = requestBody.temperature;
            if (requestBody.top_p !== undefined) overridePayload.top_p = requestBody.top_p;
            if (requestBody.frequency_penalty !== undefined) overridePayload.frequency_penalty = requestBody.frequency_penalty;
            if (requestBody.presence_penalty !== undefined) overridePayload.presence_penalty = requestBody.presence_penalty;
        }

        const tokenCap = requestBody.max_tokens || Number(settings.profileMaxTokens) || 1400;
        const { content, reasoning } = await requestViaStConnectionProfile({
            profileId: settings.connectionProfileId,
            profileNameFallback: settings.connectionProfileName,
            messages: requestBody.messages,
            maxTokens: tokenCap,
            enableStreaming: Boolean(settings.enableStreaming),
            overridePayload,
            userSignal: signal,
            timeoutMs,
            maxRetries: Number(settings.maxRetries) ?? 2,
            retryBaseDelayMs: Number(settings.retryBaseDelayMs) || 1200,
            onStreamChunkUi,
            onRetryUi,
        });

        const parsed = parseDirectorJson(content, reasoning);
        if (!parsed.progress && chatState.progress && !content.includes('"progress"')) {
            parsed.progress = chatState.progress;
        }
        return parsed;
    }

    // 通道 B：零配置直接复用酒馆当前主聊天连接
    if (source === 'st_main') {
        const { content, reasoning } = await requestViaStMainConnection({ systemContent, userContent });
        const parsed = parseDirectorJson(content, reasoning);
        if (!parsed.progress && chatState.progress && !content.includes('"progress"')) {
            parsed.progress = chatState.progress;
        }
        return parsed;
    }

    // 通道 C：独立外部 OpenAI 兼容网关（浏览器直连）
    const endpoint = buildEndpointUrl(settings.apiBaseUrl, '/chat/completions');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.apiKey.trim()) {
        headers['Authorization'] = `Bearer ${settings.apiKey.trim()}`;
    }

    const response = await fetchWithTimeoutAndRetry({
        url: endpoint,
        options: {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody),
        },
        userSignal: signal,
        firstByteTimeoutMs: timeoutMs,
        maxRetries: Number(settings.maxRetries) ?? 2,
        retryBaseDelayMs: Number(settings.retryBaseDelayMs) || 1200,
        onRetryNotice: onRetryUi,
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (requestBody.stream && response.body && contentType.includes('text/event-stream')) {
        let lastUiTick = 0;
        const { contentAcc, reasoningAcc } = await consumeSseChatStream(
            response.body,
            ({ contentAcc: c, reasoningAcc: r }) => {
                if (typeof onStreamChunkUi !== 'function') return;
                const now = Date.now();
                if (now - lastUiTick < 110) return;
                lastUiTick = now;
                onStreamChunkUi({ contentAcc: c, reasoningAcc: r });
            },
            { chunkTimeoutMs: timeoutMs, userSignal: signal },
        );

        if (!contentAcc && !reasoningAcc) {
            throw new Error('SSE 流式响应结束但未收到有效内容，请检查网关流式兼容性或关闭流式开关重试');
        }
        const parsed = parseDirectorJson(contentAcc, reasoningAcc);
        if (!parsed.progress && chatState.progress && !contentAcc.includes('"progress"')) {
            parsed.progress = chatState.progress;
        }
        return parsed;
    }

    const data = await response.json();
    const msg = data?.choices?.[0]?.message;
    const content = msg?.content || '';
    const reasoning = msg?.reasoning_content || msg?.reasoning || '';
    if (!content && !reasoning) {
        throw new Error('外部 API 返回内容为空，请检查模型名称与网关兼容性');
    }

    const parsed = parseDirectorJson(content, reasoning);
    if (!parsed.progress && chatState.progress && !content.includes('"progress"')) {
        parsed.progress = chatState.progress;
    }
    return parsed;
}

export async function fetchGatewayModels() {
    const settings = getSettings();
    const url = buildEndpointUrl(settings.apiBaseUrl, '/models');
    const headers = {};
    if (settings.apiKey.trim()) {
        headers['Authorization'] = `Bearer ${settings.apiKey.trim()}`;
    }
    const res = await fetchWithTimeoutAndRetry({
        url,
        options: { method: 'GET', headers },
        firstByteTimeoutMs: 15000,
        maxRetries: 1,
        retryBaseDelayMs: 800,
    });
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
}

/**
 * 统一连通性测试（自动测试当前选中的通道：Connection Profile / 酒馆主连接 / 独立外部 API）
 */
export async function testGatewayConnection() {
    const settings = getSettings();
    const source = settings.connectionSource || 'custom_gateway';
    const timeoutMs = Math.max(5, Number(settings.firstByteTimeoutSec) || 45) * 1000;

    if (source === 'st_profile') {
        const { content, reasoning } = await requestViaStConnectionProfile({
            profileId: settings.connectionProfileId,
            profileNameFallback: settings.connectionProfileName,
            messages: [{ role: 'user', content: 'Reply with OK' }],
            maxTokens: 64,
            enableStreaming: false,
            timeoutMs,
            maxRetries: 0,
        });
        return content || reasoning || '(配置档连接成功)';
    }

    if (source === 'st_main') {
        const { content } = await requestViaStMainConnection({
            systemContent: 'You are a test responder.',
            userContent: 'Reply with OK',
        });
        return content || '(主连接响应成功)';
    }

    const url = buildEndpointUrl(settings.apiBaseUrl, '/chat/completions');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.apiKey.trim()) {
        headers['Authorization'] = `Bearer ${settings.apiKey.trim()}`;
    }
    const res = await fetchWithTimeoutAndRetry({
        url,
        options: {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: settings.model.trim() || 'gpt-4o-mini',
                max_tokens: 16,
                messages: [{ role: 'user', content: 'Reply with OK' }],
            }),
        },
        firstByteTimeoutMs: timeoutMs,
        maxRetries: 0,
    });
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || '(无文本)';
}

export async function syncStateToWebhook(triggerReason = 'step') {
    const settings = getSettings();
    if (!settings.webhookUrl.trim()) return;

    const context = SillyTavern.getContext();
    const chatState = getChatState();
    const rpCtx = extractRoleplayContext();

    try {
        const res = await fetchWithTimeoutAndRetry({
            url: settings.webhookUrl.trim(),
            options: {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    event: triggerReason,
                    timestamp: new Date().toISOString(),
                    chatId: typeof context.getCurrentChatId === 'function' ? context.getCurrentChatId() : null,
                    characterName: context.name2 || null,
                    connectionSource: settings.connectionSource,
                    actorIdentity: rpCtx.identityMode,
                    actorName: rpCtx.actorName,
                    personaSource: rpCtx.personaSourceLabel,
                    state: chatState,
                }),
            },
            firstByteTimeoutMs: 12000,
            maxRetries: 1,
            retryBaseDelayMs: 1000,
        });
        if (res.ok && triggerReason === 'manual') {
            toastr.success('角色游玩状态已同步至外部 Webhook', 'AI 角色玩家');
        }
    } catch (err) {
        console.warn('[AIActor] Webhook 同步失败:', err);
        if (triggerReason === 'manual') {
            toastr.error(`Webhook 同步失败: ${err.message}`, 'AI 角色玩家');
        }
    }
}
