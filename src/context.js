/**
 * AI Actor & Plot Player v1.0.0 - 纯主观玩家视野、酒馆预设文风/采样参数融合、双身份人设与主观印象笔记组装
 */

import {
    PROMPT_INJECT_KEY,
    DEFAULT_SYSTEM_PROMPT,
    REPLY_LENGTH_TIERS,
} from './constants.js';
import {
    runtime,
    getSettings,
    getChatState,
    isFreeRoamMode,
    resolveActiveActorIdentity,
    formatMilestoneArcForPrompt,
    isStagnationTriggered,
    collectCompletedCanonFacts,
} from './state.js';
import { buildActivePresetPromptBlock } from './preset.js';

export function sanitizeMessageText(rawMes, cleanEnabled = true, customRegexText = '') {
    let text = String(rawMes || '');
    if (!cleanEnabled) {
        return text.trim();
    }

    text = text.replace(/<(?:think|thinking|thought)(?:\s[^>]*)?>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '');
    text = text.replace(/<details(?:\s[^>]*)?>[\s\S]*?<\/details>/gi, '');
    text = text.replace(/<!--[\s\S]*?-->/g, '');

    const lines = String(customRegexText || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

    for (const pattern of lines) {
        try {
            const re = new RegExp(pattern, 'gi');
            text = text.replace(re, '');
        } catch (err) {
            console.warn(`[AIActor] 忽略无效的自定义清洗正则 "${pattern}":`, err.message);
        }
    }

    return text.replace(/\n{3,}/g, '\n\n').trim();
}

export function estimateApproxTokens(text) {
    const str = String(text || '');
    if (!str) return 0;
    let cjkCount = 0;
    for (let i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) > 0x2e80) cjkCount++;
    }
    const asciiCount = str.length - cjkCount;
    return Math.max(1, Math.round(cjkCount * 0.72 + asciiCount * 0.26));
}

export function resolveMacros(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const context = SillyTavern.getContext();
    if (typeof context.substituteParams === 'function') {
        try {
            return String(context.substituteParams(raw) || '').trim();
        } catch (_err) {
            return raw;
        }
    }
    return raw;
}

export function extractRoleplayContext() {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    const chatState = getChatState();

    const stUserName = context.name1 || 'User';
    const identity = resolveActiveActorIdentity(chatState, settings, stUserName);

    let stPersona = '';
    if (settings.syncStPersona && identity.identityMode === 'user') {
        if (typeof context.substituteParams === 'function') {
            const expanded = String(context.substituteParams('{{persona}}') || '').trim();
            if (expanded && expanded !== '{{persona}}') {
                stPersona = expanded;
            }
        }
        if (!stPersona) {
            stPersona = String(
                context.powerUserSettings?.persona_description
                || context.power_user?.persona_description
                || '',
            ).trim();
        }
    }

    let activePersona = '';
    let personaSourceLabel = '';
    if (chatState.chatCustomPersona?.trim()) {
        activePersona = resolveMacros(chatState.chatCustomPersona);
        if (stPersona && identity.identityMode === 'user') {
            activePersona = `${activePersona}\n（基础玩家设定参考：${stPersona.slice(0, 300)}）`;
        }
        personaSourceLabel = identity.identityMode === 'companion'
            ? `同伴「${identity.actorName}」会话人设`
            : '主角会话人设';
    } else if (settings.customPersona?.trim()) {
        activePersona = resolveMacros(settings.customPersona);
        if (stPersona && identity.identityMode === 'user') {
            activePersona = `${activePersona}\n（基础玩家设定参考：${stPersona.slice(0, 300)}）`;
        }
        personaSourceLabel = identity.identityMode === 'companion'
            ? `同伴「${identity.actorName}」人设`
            : '主角自定义人设';
    } else if (identity.identityMode === 'companion') {
        activePersona = `你是名为「${identity.actorName}」的同行伙伴角色，拥有独立鲜明的性格与判断力，会主动与在场角色及 ${stUserName} 自然互动搭话。`;
        personaSourceLabel = `同伴「${identity.actorName}」默认设定`;
    } else if (stPersona) {
        activePersona = stPersona;
        personaSourceLabel = '酒馆玩家 Persona';
    } else {
        activePersona = '未指定固定人设，请结合最近对话记录中你展现出的语气、性格与视角自然沉浸扮演。';
        personaSourceLabel = '自由本色扮演';
    }

    let activeDirectorStyle = '';
    let styleSourceLabel = '';
    if (chatState.chatDirectorStyle?.trim()) {
        activeDirectorStyle = resolveMacros(chatState.chatDirectorStyle);
        styleSourceLabel = '会话表演风味';
    } else if (settings.directorStyle?.trim()) {
        activeDirectorStyle = resolveMacros(settings.directorStyle);
        styleSourceLabel = '全局表演风味';
    }

    let charSummary = '';
    const maxChars = Math.max(100, Number(settings.charSummaryMaxChars) || 600);

    if (settings.syncCharSummary) {
        if (context.groupId && Array.isArray(context.groups) && Array.isArray(context.characters)) {
            const group = context.groups.find((g) => String(g?.id) === String(context.groupId));
            const members = Array.isArray(group?.members) ? group.members : [];
            const perMemberBudget = Math.max(120, Math.floor(maxChars / Math.max(1, members.length)));
            const blocks = [];
            for (const avatar of members) {
                const ch = context.characters.find((c) => c && c.avatar === avatar);
                if (!ch) continue;
                const desc = resolveMacros(ch.description || ch.data?.description || '');
                const pers = resolveMacros(ch.personality || ch.data?.personality || '');
                const merged = [desc, pers ? `性格: ${pers}` : ''].filter(Boolean).join(' | ').slice(0, perMemberBudget);
                if (merged) {
                    blocks.push(`- ${ch.name || avatar}: ${merged}`);
                }
            }
            charSummary = blocks.join('\n').slice(0, maxChars);
        } else if (context.characterId !== undefined && context.characters?.[context.characterId]) {
            const ch = context.characters[context.characterId];
            const desc = resolveMacros(ch.description || ch.data?.description || '');
            const pers = resolveMacros(ch.personality || ch.data?.personality || '');
            const scen = resolveMacros(ch.scenario || ch.data?.scenario || '');
            const segments = [];
            if (desc) segments.push(`简介: ${desc}`);
            if (pers) segments.push(`性格: ${pers}`);
            if (scen) segments.push(`场景: ${scen}`);
            charSummary = segments.join('\n').slice(0, maxChars);
        }
    }

    return {
        identityMode: identity.identityMode,
        actorName: identity.actorName,
        companionName: identity.companionName,
        stUserName,
        activePersona,
        personaSourceLabel,
        activeDirectorStyle,
        styleSourceLabel,
        charSummary,
        isPureSubjectiveVision: !settings.syncCharSummary && !settings.peekWorldInfo && !settings.enableBackstageNotes,
    };
}

export async function extractWorldAndSummaryContext(cleanMessagesNewestFirst) {
    const settings = getSettings();
    const context = SillyTavern.getContext();
    const maxBudget = Math.max(200, Number(settings.worldSummaryMaxChars) || 800);
    const collected = [];
    let hasSummary = false;
    let hasWorldInfo = false;

    if (settings.syncChatSummary) {
        let summaryText = String(
            context.extensionPrompts?.['1_memory']?.value
            || context.extensionPrompts?.['memory']?.value
            || '',
        ).trim();

        if (!summaryText && Array.isArray(context.chat)) {
            for (let i = context.chat.length - 1; i >= 0; i--) {
                const mem = context.chat[i]?.extra?.memory;
                if (typeof mem === 'string' && mem.trim()) {
                    summaryText = mem.trim();
                    break;
                }
            }
        }
        if (summaryText) {
            hasSummary = true;
            collected.push(`【我亲身经历过的前情回顾】\n${resolveMacros(summaryText)}`);
        }
    }

    if (settings.peekWorldInfo) {
        let wiGetter = typeof context.getWorldInfoPrompt === 'function' ? context.getWorldInfoPrompt : null;
        if (!wiGetter && runtime.cachedWorldInfoModule === undefined) {
            try {
                runtime.cachedWorldInfoModule = await import('/scripts/world-info.js');
            } catch (_err) {
                runtime.cachedWorldInfoModule = null;
            }
        }
        if (!wiGetter && runtime.cachedWorldInfoModule && typeof runtime.cachedWorldInfoModule.getWorldInfoPrompt === 'function') {
            wiGetter = runtime.cachedWorldInfoModule.getWorldInfoPrompt;
        }

        if (wiGetter && cleanMessagesNewestFirst.length) {
            try {
                const maxCtx = Number(context.maxContext) || 8192;
                const wiRes = await wiGetter(cleanMessagesNewestFirst, maxCtx, true);
                const wiText = String(
                    wiRes?.worldInfoString
                    || [wiRes?.worldInfoBefore, wiRes?.worldInfoAfter].filter(Boolean).join('\n')
                    || '',
                ).replace(/<!--[\s\S]*?-->/g, '').trim();

                if (wiText) {
                    hasWorldInfo = true;
                    collected.push(`【已知世界观背景知识】\n${resolveMacros(wiText)}`);
                }
            } catch (err) {
                console.warn('[AIActor] 世界书扫描跳过:', err.message);
            }
        }
    }

    return {
        combinedText: collected.join('\n\n').slice(0, maxBudget),
        hasSummary,
        hasWorldInfo,
    };
}

export function buildMainModelInjectionString(chatState, settings, activeDirectorStyle = '') {
    if (!settings?.enabled) return '';

    const parts = [];

    if (settings.feedCanonToMainModel) {
        const canonFacts = collectCompletedCanonFacts(chatState, 8);
        if (canonFacts.length) {
            const factLines = canonFacts.map((f) => `- ${f}`).join('\n');
            parts.push(`[前情已达成既定事实:\n${factLines}]`);
        }
    }

    if (settings.enableBackstageNotes) {
        const hasActiveGoal = Boolean(chatState?.objective?.trim() && !chatState.goalReached);
        if (hasActiveGoal) {
            const totalStages = chatState.milestones.filter((m) => m.title.trim()).length;
            const stagePrefix = totalStages > 1
                ? `[剧情当前阶段 (第 ${chatState.activeMilestoneIndex + 1}/${totalStages} 幕): ${chatState.objective}]`
                : `[剧情阶段目标: ${chatState.objective}]`;
            parts.push(stagePrefix);
            if (activeDirectorStyle) {
                parts.push(`[叙事基调: ${activeDirectorStyle}]`);
            }
        }
        if (chatState?.activeDirectorNote?.trim()) {
            parts.push(`[幕后指引: ${chatState.activeDirectorNote.trim()}]`);
        }
    }

    return parts.join('\n');
}

export function syncExtensionPromptInjection() {
    const context = SillyTavern.getContext();
    if (typeof context.setExtensionPrompt !== 'function') return;

    const settings = getSettings();
    const chatState = getChatState();
    const promptTypes = context.extension_prompt_types || { IN_CHAT: 1 };
    const { activeDirectorStyle } = extractRoleplayContext();

    const injectionText = buildMainModelInjectionString(chatState, settings, activeDirectorStyle);

    context.setExtensionPrompt(
        PROMPT_INJECT_KEY,
        injectionText,
        promptTypes.IN_CHAT ?? 1,
        Number(settings.injectDepth) || 1,
        false,
        0,
    );
}

export function buildStagnationPivotDirective(chatState, settings) {
    if (!isStagnationTriggered(chatState, settings)) return '';
    const threshold = Math.max(0, Number(settings.stagnationDeltaThreshold) ?? 5);
    return `【💡 角色思路变招提醒】\n你发现用刚才那套话术连续试探了 ${chatState.stagnantTurns} 轮，对方口风依然很紧（进度增幅不超过 ${threshold}%）。继续原地追问只会惹人生疑，这一轮不妨顺着你的性格换个路数（比如故意岔开话题观察反应、抛出利益交换、或者借周围环境细节试探）！`;
}

export async function buildDirectorPromptPayload() {
    const settings = getSettings();
    const chatState = getChatState();
    const context = SillyTavern.getContext();

    const rpCtx = extractRoleplayContext();
    const freeRoam = isFreeRoamMode(chatState);
    const tierKey = REPLY_LENGTH_TIERS[settings.replyLengthTier] ? settings.replyLengthTier : 'novel';
    const lengthTier = REPLY_LENGTH_TIERS[tierKey];

    const chatLog = Array.isArray(context.chat) ? context.chat : [];
    const maxMsgs = Math.max(2, Number(settings.maxContextMessages) || 14);

    const candidateEntries = [];
    for (let i = Math.max(0, chatLog.length - maxMsgs * 2); i < chatLog.length; i++) {
        const m = chatLog[i];
        if (!m || m.is_system || typeof m.mes !== 'string') continue;
        const rawTrimmed = m.mes.trim();
        if (!rawTrimmed) continue;
        const cleaned = sanitizeMessageText(rawTrimmed, settings.cleanChatNoise, settings.customCleanRegex);
        if (!cleaned) continue;
        const speaker = m.name || (m.is_user ? rpCtx.stUserName : (context.name2 || '角色'));
        candidateEntries.push({
            speaker,
            rawChars: rawTrimmed.length,
            cleaned,
        });
    }

    const slicedEntries = candidateEntries.slice(-maxMsgs);
    const rawChatChars = slicedEntries.reduce((acc, e) => acc + e.rawChars, 0);
    const cleanChatChars = slicedEntries.reduce((acc, e) => acc + e.cleaned.length, 0);
    const savedNoiseChars = Math.max(0, rawChatChars - cleanChatChars);
    const savedNoisePercent = rawChatChars > 0 ? Math.round((savedNoiseChars / rawChatChars) * 100) : 0;

    const recentMessages = slicedEntries.map((e) => `${e.speaker}: ${e.cleaned}`).join('\n\n');
    const newestFirstStrings = slicedEntries.map((e) => e.cleaned).reverse();
    const worldInfoPack = await extractWorldAndSummaryContext(newestFirstStrings);

    const charName = context.name2 || '当前互动角色';

    const baseSystemContent = (settings.directorSystemPrompt || DEFAULT_SYSTEM_PROMPT)
        .replaceAll('{{actor_name}}', rpCtx.actorName)
        .replaceAll('{{user}}', rpCtx.stUserName)
        .replaceAll('{{char}}', charName);

    // [v0.8 新增] 融合酒馆预设文风/叙事条目（自动执行 {{char}} <-> actorName 镜像视角反转）
    let presetStyleBlock = '';
    let activePresetEntriesCount = 0;
    if (settings.enablePresetPrompts && settings.importedPresetData) {
        activePresetEntriesCount = (settings.importedPresetData.entries || []).filter((e) => e?.enabled).length;
        presetStyleBlock = buildActivePresetPromptBlock(settings.importedPresetData, {
            actorName: rpCtx.actorName,
            opponentName: charName,
            invertPerspective: Boolean(settings.invertPresetPerspective),
        });
    }

    const systemContent = presetStyleBlock
        ? `${presetStyleBlock}\n\n${baseSystemContent}`
        : baseSystemContent;

    const identityBanner = rpCtx.identityMode === 'companion'
        ? `【我扮演的独立同伴身份】我的名字叫「${rpCtx.actorName}」（我是独立于玩家主角「${rpCtx.stUserName}」之外的同行角色，发言时代表「${rpCtx.actorName}」本人，可与「${charName}」及「${rpCtx.stUserName}」自然三方互动）`
        : `【我扮演的主角身份】我是「${rpCtx.actorName}」，正在与「${charName}」当面互动`;

    const payloadSections = [
        identityBanner,
        `【我的角色人设（来源: ${rpCtx.personaSourceLabel}）】\n${rpCtx.activePersona}`,
    ];

    if (rpCtx.activeDirectorStyle) {
        payloadSections.push(`【我的表演风味与性格习惯】\n${rpCtx.activeDirectorStyle}`);
    }

    if (Array.isArray(chatState.impressionNotes) && chatState.impressionNotes.length > 0) {
        const notesFormatted = chatState.impressionNotes.map((n, i) => `${i + 1}. ${n}`).join('\n');
        payloadSections.push(`【我的主观印象与小算盘笔记（我之前在心里记下的判断）】\n${notesFormatted}`);
    }

    if (chatState.currentMood) {
        payloadSections.push(`【我上一轮的情绪余韵】${chatState.currentMood}`);
    }

    if (worldInfoPack.combinedText) {
        payloadSections.push(worldInfoPack.combinedText);
    }

    if (rpCtx.charSummary) {
        payloadSections.push(`【已知对方表面信息】\n${rpCtx.charSummary}`);
    }

    const arcInfo = formatMilestoneArcForPrompt(chatState, settings.maxAutoTurns);
    payloadSections.push(arcInfo.promptBlock);

    const stagnationDirective = buildStagnationPivotDirective(chatState, settings);
    if (stagnationDirective) {
        payloadSections.push(stagnationDirective);
    }

    payloadSections.push(
        lengthTier.instruction,
        `【最近现场对话记录】\n${recentMessages || '（场景刚刚拉开帷幕，请以你的角色性格主动做出开场反应或第一句搭话）'}`,
    );

    const userContent = payloadSections.join('\n\n');
    const fullCombined = `${systemContent}\n${userContent}`;

    let estimatedTokens = estimateApproxTokens(fullCombined);
    if (typeof context.getTokenCountAsync === 'function') {
        try {
            const stTokens = await context.getTokenCountAsync(fullCombined);
            if (Number(stTokens) > 0) {
                estimatedTokens = Number(stTokens);
            }
        } catch (_err) {
            // 回退近似值
        }
    }

    // [v0.8 新增] 融合酒馆预设采样参数（temperature, top_p, frequency_penalty, presence_penalty，可选 max_tokens）
    const pSampling = (settings.usePresetSampling && settings.importedPresetData?.sampling)
        ? settings.importedPresetData.sampling
        : null;

    const requestBody = {
        model: settings.model.trim() || 'gpt-4o-mini',
        temperature: pSampling ? Number(pSampling.temperature) : (Number(settings.temperature) ?? 0.78),
        stream: Boolean(settings.enableStreaming),
        messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent },
        ],
    };

    if (pSampling) {
        if (typeof pSampling.top_p === 'number' && pSampling.top_p > 0 && pSampling.top_p <= 1) {
            requestBody.top_p = pSampling.top_p;
        }
        if (typeof pSampling.frequency_penalty === 'number' && pSampling.frequency_penalty !== 0) {
            requestBody.frequency_penalty = pSampling.frequency_penalty;
        }
        if (typeof pSampling.presence_penalty === 'number' && pSampling.presence_penalty !== 0) {
            requestBody.presence_penalty = pSampling.presence_penalty;
        }
        if (settings.usePresetMaxTokens && Number(pSampling.max_tokens) >= 256) {
            requestBody.max_tokens = Number(pSampling.max_tokens);
        }
    }

    return {
        systemContent,
        userContent,
        requestBody,
        diagnostics: {
            connectionSource: settings.connectionSource || 'custom_gateway',
            connectionLabel: settings.connectionSource === 'st_profile'
                ? `酒馆配置档「${settings.connectionProfileName || settings.connectionProfileId || '未选择'}」(免CORS)`
                : (settings.connectionSource === 'st_main' ? '复用酒馆主连接' : `独立网关 (${requestBody.model})`),
            model: requestBody.model,
            stream: requestBody.stream,
            actorName: rpCtx.actorName,
            identityMode: rpCtx.identityMode,
            isPureSubjectiveVision: rpCtx.isPureSubjectiveVision,
            isFreeRoam: freeRoam,
            replyLengthLabel: lengthTier.label,
            presetActiveName: (settings.enablePresetPrompts || settings.usePresetSampling) && settings.importedPresetData
                ? settings.importedPresetData.name
                : '',
            activePresetEntriesCount,
            presetSamplingActive: Boolean(pSampling),
            impressionNotesCount: chatState.impressionNotes?.length || 0,
            personaSource: rpCtx.personaSourceLabel,
            hasWorldInfo: worldInfoPack.hasWorldInfo,
            hasSummary: worldInfoPack.hasSummary,
            stagnationActive: Boolean(stagnationDirective),
            stagnantTurns: chatState.stagnantTurns || 0,
            includedMessages: slicedEntries.length,
            rawChatChars,
            cleanChatChars,
            savedNoiseChars,
            savedNoisePercent,
            totalChars: fullCombined.length,
            estimatedTokens,
        },
    };
}
