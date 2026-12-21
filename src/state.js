/**
 * AI Actor & Plot Player v1.0.0 - 状态管理、角色主观印象笔记本、自由漫游/多幕队列双栖状态机与快照回滚
 */

import {
    MODULE_NAME,
    SNAPSHOT_EXTRA_KEY,
    ACTOR_TURN_EXTRA_KEY,
    defaultSettings,
    defaultChatState,
} from './constants.js';

export const runtime = {
    isAutoRunning: false,
    isStepBusy: false,
    waitingForMainCharReply: false,
    chatLenBeforeSend: -1,
    pendingSnapshot: false,
    pendingActorTurnMeta: null,
    abortController: null,
    delayTimer: null,
    saveDebounceTimer: null,
    hasPendingMetadataSave: false,
    hudCollapsed: false,
    personaDrawerOpen: false,
    notesDrawerOpen: false,
    queueDrawerOpen: false,
    batchImportOpen: false,
    cachedWorldInfoModule: undefined,
};

function makeMilestoneId() {
    return `ms_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function resolveExtensionFolder(metaUrl = import.meta.url) {
    try {
        const url = new URL(metaUrl);
        const marker = '/scripts/extensions/';
        const idx = url.pathname.indexOf(marker);
        if (idx !== -1) {
            const subPath = url.pathname.slice(idx + marker.length);
            const parts = subPath.split('/');
            parts.pop();
            if (parts[parts.length - 1] === 'src') {
                parts.pop();
            }
            if (parts.length) {
                return decodeURIComponent(parts.join('/'));
            }
        }
    } catch (err) {
        console.warn('[AIActor] 解析扩展目录失败，回退默认路径:', err);
    }
    return 'third-party/st-plot-director';
}

export function createMilestoneItem(title = '', maxTurns = 0, completed = false, achievedSummary = '', canonFact = '') {
    return {
        id: makeMilestoneId(),
        title: String(title || '').trim(),
        maxTurns: Math.max(0, Number(maxTurns) || 0),
        completed: Boolean(completed),
        achievedSummary: String(achievedSummary || '').trim(),
        canonFact: String(canonFact || '').trim(),
    };
}

export function normalizeMilestoneState(chatState) {
    if (!chatState || typeof chatState !== 'object') return chatState;

    if (!Array.isArray(chatState.milestones)) {
        chatState.milestones = [];
    }
    if (!Array.isArray(chatState.impressionNotes)) {
        chatState.impressionNotes = [];
    }
    if (typeof chatState.currentMood !== 'string') {
        chatState.currentMood = '';
    }
    if (typeof chatState.innerMonologue !== 'string') {
        chatState.innerMonologue = chatState.lastThought || '';
    }
    if (typeof chatState.stagnantTurns !== 'number' || Number.isNaN(chatState.stagnantTurns)) {
        chatState.stagnantTurns = 0;
    }

    if (chatState.milestones.length === 0 && typeof chatState.objective === 'string' && chatState.objective.trim()) {
        chatState.milestones.push(
            createMilestoneItem(chatState.objective.trim(), 0, Boolean(chatState.goalReached), '', ''),
        );
        chatState.activeMilestoneIndex = 0;
    }

    // 清理所有空标题且唯一的残余空阶段，确保清空输入框时能顺滑退回「无目标自由漫游模式」
    if (chatState.milestones.length === 1 && !String(chatState.milestones[0]?.title || '').trim()) {
        chatState.milestones = [];
        chatState.activeMilestoneIndex = 0;
        chatState.objective = '';
        return chatState;
    }

    if (chatState.milestones.length === 0) {
        chatState.activeMilestoneIndex = 0;
        chatState.objective = '';
        return chatState;
    }

    let idx = Number(chatState.activeMilestoneIndex) || 0;
    if (idx < 0) idx = 0;
    if (idx >= chatState.milestones.length) idx = chatState.milestones.length - 1;
    chatState.activeMilestoneIndex = idx;

    const current = chatState.milestones[idx];
    chatState.objective = String(current?.title || '').trim();
    return chatState;
}

/**
 * 判断当前是否处于「无目标自由漫游（Free-Roam）」模式
 */
export function isFreeRoamMode(chatState) {
    normalizeMilestoneState(chatState);
    return !String(chatState?.objective || '').trim();
}

/**
 * 获取当前会话实际生效的扮演身份（'user' 托管主角 | 'companion' 独立同伴角色）与角色显示名
 */
export function resolveActiveActorIdentity(chatState, settings, stUserName = 'User') {
    const mode = (chatState?.chatActorIdentity === 'user' || chatState?.chatActorIdentity === 'companion')
        ? chatState.chatActorIdentity
        : (settings?.actorIdentity === 'companion' ? 'companion' : 'user');

    const companionName = String(
        chatState?.chatCompanionName?.trim()
        || settings?.companionName?.trim()
        || '同伴',
    );

    const actorName = mode === 'companion' ? companionName : (stUserName || 'User');
    return {
        identityMode: mode, // 'user' | 'companion'
        actorName,
        companionName,
    };
}

/**
 * [v0.7 新增] 追加或去重更新角色主观印象笔记本（滚动保留最新 maxNotes 条）
 */
export function appendImpressionNote(chatState, newNoteText, maxNotes = 10) {
    const clean = String(newNoteText || '').trim();
    if (!clean || !chatState) return false;

    if (!Array.isArray(chatState.impressionNotes)) {
        chatState.impressionNotes = [];
    }

    // 避免完全重复的笔记连续刷屏
    const existingIdx = chatState.impressionNotes.findIndex((n) => n === clean);
    if (existingIdx !== -1) {
        chatState.impressionNotes.splice(existingIdx, 1);
    }
    chatState.impressionNotes.push(clean);

    const cap = Math.max(3, Number(maxNotes) || 10);
    if (chatState.impressionNotes.length > cap) {
        chatState.impressionNotes = chatState.impressionNotes.slice(-cap);
    }
    return true;
}

export function parseMilestoneOutlineText(rawText) {
    const raw = String(rawText || '').trim();
    if (!raw) return [];

    const segments = raw.includes('\n') ? raw.split('\n') : raw.split('|');
    return segments
        .map((line) => line.trim().replace(/^(?:第[一二三四五六七八九十\d]+[幕章节步阶段][:：.\s-]*|\d+[.)、:：\s-]+)/, '').trim())
        .filter(Boolean)
        .map((title) => createMilestoneItem(title, 0, false, '', ''));
}

export function updateStagnationCounter(prevProgress, newProgress, prevStagnantTurns = 0, threshold = 5) {
    const prev = Number(prevProgress) || 0;
    const next = Number(newProgress) || 0;
    const delta = next - prev;
    const maxSilentDelta = Math.max(0, Number(threshold) ?? 5);
    if (delta <= maxSilentDelta) {
        return Math.max(0, Number(prevStagnantTurns) || 0) + 1;
    }
    return 0;
}

export function isStagnationTriggered(chatState, settings) {
    // 自由漫游模式下不计算任务停滞，让角色自由发挥
    if (isFreeRoamMode(chatState)) return false;
    if (!settings?.enableStagnationGuard || !chatState) return false;
    const triggerTurns = Math.max(1, Number(settings.stagnationTurnsTrigger) || 2);
    return (Number(chatState.stagnantTurns) || 0) >= triggerTurns;
}

export function collectCompletedCanonFacts(chatState, maxFacts = 8) {
    normalizeMilestoneState(chatState);
    if (!Array.isArray(chatState?.milestones)) return [];

    const facts = [];
    for (let i = 0; i < chatState.milestones.length; i++) {
        const m = chatState.milestones[i];
        if (!m || !m.completed || !m.title?.trim()) continue;
        const factText = String(m.canonFact || m.achievedSummary || `已完成心愿「${m.title.trim()}」`).trim();
        if (factText && !facts.includes(factText)) {
            facts.push(factText);
        }
    }
    return facts.slice(-Math.max(1, maxFacts));
}

export function advanceMilestoneQueueOnGoalReached(chatState, summaryText = '', canonFactText = '') {
    normalizeMilestoneState(chatState);
    const list = chatState.milestones;
    const idx = chatState.activeMilestoneIndex;

    const cleanSummary = String(summaryText || '').trim();
    const cleanCanon = String(canonFactText || cleanSummary || '').trim();

    if (!list.length || !list[idx]) {
        chatState.goalReached = true;
        chatState.progress = 100;
        chatState.stagnantTurns = 0;
        return {
            transitioned: false,
            allCompleted: true,
            completedTitle: chatState.objective || '',
            canonFact: cleanCanon,
            nextTitle: '',
            nextIndex: 0,
        };
    }

    const current = list[idx];
    current.completed = true;
    if (cleanSummary) {
        current.achievedSummary = cleanSummary;
    }
    current.canonFact = cleanCanon || `已达成：${current.title}`;

    let nextIdx = -1;
    for (let i = idx + 1; i < list.length; i++) {
        if (!list[i].completed && list[i].title.trim()) {
            nextIdx = i;
            break;
        }
    }

    if (nextIdx !== -1) {
        chatState.activeMilestoneIndex = nextIdx;
        chatState.objective = list[nextIdx].title.trim();
        chatState.progress = 0;
        chatState.stagnantTurns = 0;
        chatState.goalReached = false;
        chatState.turnsExecuted = 0;
        chatState.activeDirectorNote = '';
        return {
            transitioned: true,
            allCompleted: false,
            completedTitle: current.title,
            canonFact: current.canonFact,
            nextTitle: chatState.objective,
            nextIndex: nextIdx,
        };
    }

    chatState.progress = 100;
    chatState.stagnantTurns = 0;
    chatState.goalReached = true;
    chatState.activeDirectorNote = '';
    return {
        transitioned: false,
        allCompleted: true,
        completedTitle: current.title,
        canonFact: current.canonFact,
        nextTitle: '',
        nextIndex: idx,
    };
}

export function formatMilestoneArcForPrompt(chatState, globalMaxTurns = 5) {
    normalizeMilestoneState(chatState);
    if (isFreeRoamMode(chatState)) {
        return {
            isFreeRoam: true,
            stageMaxTurns: globalMaxTurns,
            promptBlock: '【当前游玩状态：无预设目标 · 自由漫游模式】\n你此刻没有必须完成的硬性任务，请完全顺着你的角色性格、好奇心、当下情绪与现场气氛自由互动、接话、吐槽或探索场景（progress 请填 0，goal_reached 请填 false）。',
        };
    }

    const list = chatState.milestones.filter((m) => m.title.trim());
    if (list.length <= 1) {
        const singleLimit = (list[0]?.maxTurns > 0 ? list[0].maxTurns : globalMaxTurns);
        return {
            isFreeRoam: false,
            stageMaxTurns: singleLimit,
            promptBlock: `【我心底的当前念头 / 阶段目标】${chatState.objective}\n（请将其作为角色内心的自主意图自然融入互动；当前阶段进度参考: ${chatState.progress}%）`,
        };
    }

    const idx = Math.min(chatState.activeMilestoneIndex, list.length - 1);
    const activeItem = list[idx];
    const stageMaxTurns = activeItem?.maxTurns > 0 ? activeItem.maxTurns : globalMaxTurns;

    const lines = [`【我的阶段心愿单（共 ${list.length} 步，当前第 ${idx + 1} 步）】`];

    const completedLines = [];
    for (let i = 0; i < list.length; i++) {
        if (i < idx || list[i].completed) {
            const fact = list[i].canonFact || list[i].achievedSummary;
            const sum = fact ? `（经历回顾: ${fact}）` : '';
            completedLines.push(`  ✓ 第 ${i + 1} 步 [已达成]: ${list[i].title}${sum}`);
        }
    }
    if (completedLines.length) {
        lines.push('已完成的经历：', ...completedLines);
    }

    lines.push(
        `▶ 【当前心底目标（第 ${idx + 1} / ${list.length} 步 — 本轮唯一达成判定标准）】：${activeItem.title}（上一轮进度: ${chatState.progress}%）`,
    );

    const upcoming = [];
    for (let i = idx + 1; i < list.length; i++) {
        if (!list[i].completed) {
            upcoming.push(`  ○ 第 ${i + 1} 步 [后续打算，暂勿提前越界]: ${list[i].title}`);
        }
    }
    if (upcoming.length) {
        lines.push('后续打算：', ...upcoming.slice(0, 3));
    }

    return {
        isFreeRoam: false,
        stageMaxTurns,
        promptBlock: lines.join('\n'),
    };
}

/**
 * 楼层快照（同时保存角色当轮情绪、内心 OS、主观印象笔记本与阶段队列，支持自由漫游和目标模式下的删楼心理回退）
 */
export function attachSnapshotToLastMessage(chatArray, chatState) {
    normalizeMilestoneState(chatState);
    if (!Array.isArray(chatArray) || !chatArray.length || !chatState) return false;
    const lastMsg = chatArray[chatArray.length - 1];
    if (!lastMsg || typeof lastMsg !== 'object') return false;
    if (!lastMsg.extra || typeof lastMsg.extra !== 'object') {
        lastMsg.extra = {};
    }
    lastMsg.extra[SNAPSHOT_EXTRA_KEY] = {
        activeMilestoneIndex: chatState.activeMilestoneIndex,
        milestoneStates: chatState.milestones.map((m) => ({
            id: m.id,
            title: m.title,
            completed: Boolean(m.completed),
            achievedSummary: m.achievedSummary || '',
            canonFact: m.canonFact || '',
        })),
        objective: chatState.objective,
        currentMood: chatState.currentMood || '',
        innerMonologue: chatState.innerMonologue || '',
        impressionNotes: [...(chatState.impressionNotes || [])],
        progress: chatState.progress,
        stagnantTurns: chatState.stagnantTurns || 0,
        goalReached: chatState.goalReached,
        lastThought: chatState.lastThought,
        activeDirectorNote: chatState.activeDirectorNote,
        turnsExecuted: chatState.turnsExecuted,
        ts: Date.now(),
    };
    return true;
}

export function reconcileChatStateAfterDeletion(chatArray, chatState) {
    normalizeMilestoneState(chatState);
    if (!chatState) return false;

    if (Array.isArray(chatArray)) {
        for (let i = chatArray.length - 1; i >= 0; i--) {
            const snap = chatArray[i]?.extra?.[SNAPSHOT_EXTRA_KEY];
            if (!snap) continue;

            if (Array.isArray(snap.milestoneStates) && chatState.milestones.length) {
                for (let k = 0; k < chatState.milestones.length; k++) {
                    const m = chatState.milestones[k];
                    const matched = snap.milestoneStates.find((s) => s.id === m.id || s.title === m.title);
                    if (matched) {
                        m.completed = Boolean(matched.completed);
                        m.achievedSummary = matched.achievedSummary || '';
                        m.canonFact = matched.canonFact || '';
                    } else if (k >= (snap.activeMilestoneIndex ?? 0)) {
                        m.completed = false;
                        m.achievedSummary = '';
                        m.canonFact = '';
                    }
                }
                chatState.activeMilestoneIndex = Math.min(
                    Math.max(0, Number(snap.activeMilestoneIndex) || 0),
                    chatState.milestones.length - 1,
                );
            }

            normalizeMilestoneState(chatState);
            chatState.currentMood = snap.currentMood ?? '';
            chatState.innerMonologue = snap.innerMonologue ?? snap.lastThought ?? '';
            if (Array.isArray(snap.impressionNotes)) {
                chatState.impressionNotes = [...snap.impressionNotes];
            }
            chatState.progress = snap.progress ?? 0;
            chatState.stagnantTurns = snap.stagnantTurns ?? 0;
            chatState.goalReached = Boolean(snap.goalReached);
            chatState.lastThought = snap.lastThought ?? '';
            chatState.activeDirectorNote = snap.activeDirectorNote ?? '';
            chatState.turnsExecuted = snap.turnsExecuted ?? 0;
            return true;
        }
    }

    for (const m of chatState.milestones) {
        m.completed = false;
        m.achievedSummary = '';
        m.canonFact = '';
    }
    chatState.activeMilestoneIndex = 0;
    normalizeMilestoneState(chatState);
    chatState.currentMood = '';
    chatState.innerMonologue = '';
    chatState.progress = 0;
    chatState.stagnantTurns = 0;
    chatState.goalReached = false;
    chatState.lastThought = '';
    chatState.activeDirectorNote = '';
    chatState.turnsExecuted = 0;
    return true;
}

export function validateMainCharReplyAdded(chatArray, chatLenBeforeSend) {
    if (!Array.isArray(chatArray) || chatArray.length === 0) return false;

    if (typeof chatLenBeforeSend === 'number' && chatLenBeforeSend >= 0) {
        if (chatArray.length < chatLenBeforeSend + 2) {
            return false;
        }
    }

    for (let i = chatArray.length - 1; i >= Math.max(0, chatLenBeforeSend); i--) {
        const msg = chatArray[i];
        if (!msg || msg.is_system) continue;
        if (msg.is_user) return false;
        return typeof msg.mes === 'string' && msg.mes.trim().length > 0;
    }
    return false;
}

export function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    for (const [key, val] of Object.entries(defaultSettings)) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], key)) {
            extensionSettings[MODULE_NAME][key] = val;
        }
    }
    return extensionSettings[MODULE_NAME];
}

export function getChatState() {
    const { chatMetadata } = SillyTavern.getContext();
    if (!chatMetadata) {
        return normalizeMilestoneState(structuredClone(defaultChatState));
    }
    if (!chatMetadata[MODULE_NAME]) {
        chatMetadata[MODULE_NAME] = structuredClone(defaultChatState);
    }
    for (const [key, val] of Object.entries(defaultChatState)) {
        if (!Object.hasOwn(chatMetadata[MODULE_NAME], key)) {
            chatMetadata[MODULE_NAME][key] = structuredClone(val);
        }
    }
    return normalizeMilestoneState(chatMetadata[MODULE_NAME]);
}

export async function saveChatStateImmediate(saveFnOverride = null) {
    if (runtime.saveDebounceTimer) {
        clearTimeout(runtime.saveDebounceTimer);
        runtime.saveDebounceTimer = null;
    }
    runtime.hasPendingMetadataSave = false;

    const saveFn = saveFnOverride || SillyTavern.getContext()?.saveMetadata;
    if (typeof saveFn === 'function') {
        await saveFn();
    }
}

export function saveChatStateDebounced(delayMs = 420, saveFnOverride = null) {
    runtime.hasPendingMetadataSave = true;
    if (runtime.saveDebounceTimer) {
        clearTimeout(runtime.saveDebounceTimer);
    }
    runtime.saveDebounceTimer = setTimeout(async () => {
        runtime.saveDebounceTimer = null;
        if (!runtime.hasPendingMetadataSave) return;
        runtime.hasPendingMetadataSave = false;
        const saveFn = saveFnOverride || (typeof globalThis.SillyTavern !== 'undefined' ? SillyTavern.getContext()?.saveMetadata : null);
        if (typeof saveFn === 'function') {
            await saveFn();
        }
    }, delayMs);
}

export async function flushPendingChatStateSave(saveFnOverride = null) {
    if (!runtime.hasPendingMetadataSave && !runtime.saveDebounceTimer) return false;
    await saveChatStateImmediate(saveFnOverride);
    return true;
}

export function cancelPendingChatStateSave() {
    if (runtime.saveDebounceTimer) {
        clearTimeout(runtime.saveDebounceTimer);
        runtime.saveDebounceTimer = null;
    }
    runtime.hasPendingMetadataSave = false;
}

export function getEffectiveStageMaxTurns(chatState, settings) {
    normalizeMilestoneState(chatState);
    const active = chatState.milestones[chatState.activeMilestoneIndex];
    if (active && Number(active.maxTurns) > 0) {
        return Math.max(1, Number(active.maxTurns));
    }
    return Math.max(1, Number(settings.maxAutoTurns) || 5);
}


/**
 * [v1.0 新增] 将插件 AI 角色当轮生成的专属情绪、第一人称内心独白与身份烙印到对应的聊天消息 extra 上
 * 用于在「沉浸轻小说剧场」右侧旁注栏永久展示台词与内心 OS 的优雅对照（绝不串到普通手动消息或 NPC 消息上）
 */
export function stampActorTurnOnMessage(chatArray, turnMeta) {
    if (!Array.isArray(chatArray) || !chatArray.length || !turnMeta) return false;

    // 优先向后查找最新一条玩家侧消息 (is_user === true)
    for (let i = chatArray.length - 1; i >= Math.max(0, chatArray.length - 3); i--) {
        const msg = chatArray[i];
        if (!msg || msg.is_system) continue;
        if (msg.is_user) {
            if (!msg.extra || typeof msg.extra !== 'object') {
                msg.extra = {};
            }
            msg.extra[ACTOR_TURN_EXTRA_KEY] = {
                actorName: String(turnMeta.actorName || msg.name || '主角'),
                identityMode: String(turnMeta.identityMode || 'user'),
                mood: String(turnMeta.mood || ''),
                innerMonologue: String(turnMeta.innerMonologue || ''),
                impressionAdded: String(turnMeta.impressionAdded || ''),
                ts: Date.now(),
            };
            return true;
        }
    }
    return false;
}

/**
 * [v1.0 新增] 计算「撤回上一轮」应当安全删除的消息条数（严格保护 index === 0 的角色卡开场白绝不被误删！）
 * - 若末尾是 [..., 玩家/同伴消息(>=1), NPC回复(>=2)] -> 返回 2（撤回完整一轮问答）
 * - 若末尾仅有一条消息（index >= 1） -> 返回 1
 * - 若当前仅剩 index === 0 的开场白（或空聊天） -> 返回 0
 */
export function computeUndoDeleteCount(chatArray) {
    if (!Array.isArray(chatArray) || chatArray.length <= 1) {
        return 0;
    }
    const lastIdx = chatArray.length - 1;
    const lastMsg = chatArray[lastIdx];
    const prevIdx = chatArray.length - 2;
    const prevMsg = chatArray[prevIdx];

    if (lastMsg && !lastMsg.is_user && prevIdx >= 1 && prevMsg && prevMsg.is_user) {
        return 2;
    }
    return 1;
}
