import {
    applyTheaterBodyClass,
    renderTheaterTranscript,
    updateTheaterGhostPreview,
    updateTheaterChrome,
} from './theater.js';
import {
    parseSillyTavernPreset,
    readLiveSillyTavernPreset,
    listAvailableSillyTavernPresets,
} from './preset.js';
/**
 * AI Actor & Plot Player v1.0.0 - 角色沉浸游玩 UI（无目标自由漫游、双身份切换、三档篇幅、内心OS/情绪徽章与主观印象笔记本）
 */

import {
    DIRECTOR_STYLE_PRESETS,
    DEFAULT_SYSTEM_PROMPT,
    REPLY_LENGTH_TIERS,
} from './constants.js';
import {
    runtime,
    resolveExtensionFolder,
    createMilestoneItem,
    normalizeMilestoneState,
    isFreeRoamMode,
    resolveActiveActorIdentity,
    appendImpressionNote,
    parseMilestoneOutlineText,
    advanceMilestoneQueueOnGoalReached,
    updateStagnationCounter,
    isStagnationTriggered,
    attachSnapshotToLastMessage,
    stampActorTurnOnMessage,
    validateMainCharReplyAdded,
    getSettings,
    getChatState,
    saveChatStateImmediate,
    saveChatStateDebounced,
    flushPendingChatStateSave,
    getEffectiveStageMaxTurns,
} from './state.js';
import {
    extractRoleplayContext,
    syncExtensionPromptInjection,
    buildDirectorPromptPayload,
} from './context.js';
import {
    listStConnectionProfiles,
    isConnectionManagerAvailable,
    resolveTargetConnectionProfile,
    buildCompanionSendSlashCommand,
    requestExternalDirectorDecision,
    fetchGatewayModels,
    testGatewayConnection,
    syncStateToWebhook,
} from './api.js';

function fillDraftIntoChatInput(text, identityMode = 'user', companionName = '同伴') {
    const cleanText = String(text || '').trim();
    if (!cleanText) return;

    const draftValue = identityMode === 'companion'
        ? buildCompanionSendSlashCommand(companionName, cleanText, true)
        : cleanText;

    const settings = getSettings();
    const $thInput = $('#stpd_theater_input');
    if (settings.theaterMode && $thInput.length) {
        $thInput.val(draftValue).trigger('input').trigger('focus');
        return;
    }

    const $textarea = $('#send_textarea');
    if (!$textarea.length) {
        throw new Error('未找到酒馆聊天输入框 (#send_textarea)');
    }
    $textarea.val(draftValue).trigger('input').trigger('change').trigger('focus');
}

/**
 * 支持双身份发送：
 * - identityMode === 'user'：以玩家主角 {{user}} 身份发出并触发主角色卡回复
 * - identityMode === 'companion'：通过 /send name="同伴名" 以独立角色气泡发出并触发主角色卡回复
 */
async function sendActorReplyAndTriggerMainChar(text, identityMode = 'user', companionName = '同伴') {
    const cleanText = String(text || '').trim();
    if (!cleanText) return;

    const context = SillyTavern.getContext();

    if (identityMode === 'companion') {
        const slashCmd = buildCompanionSendSlashCommand(companionName, cleanText, true);
        if (typeof context.executeSlashCommandsWithOptions === 'function') {
            await context.executeSlashCommandsWithOptions(slashCmd);
            return;
        }
        if (context.chatInput && typeof context.chatInput.send === 'function') {
            await context.chatInput.send(slashCmd);
            return;
        }
    }

    if (context.chatInput && typeof context.chatInput.send === 'function') {
        await context.chatInput.send(cleanText);
        return;
    }

    if (typeof context.executeSlashCommandsWithOptions === 'function') {
        const escaped = cleanText.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
        await context.executeSlashCommandsWithOptions(`/send ${escaped} | /trigger`);
        return;
    }

    const $textarea = $('#send_textarea');
    const $sendBtn = $('#send_but');
    if ($textarea.length && $sendBtn.length) {
        $textarea.val(cleanText).trigger('input');
        $sendBtn.trigger('click');
    } else {
        throw new Error('未找到可用的酒馆消息发送接口');
    }
}

export function stopAutoLoop(reasonText = '待命', statusKey = 'idle') {
    runtime.isAutoRunning = false;
    runtime.waitingForMainCharReply = false;
    runtime.chatLenBeforeSend = -1;
    if (runtime.delayTimer) {
        clearTimeout(runtime.delayTimer);
        runtime.delayTimer = null;
    }
    if (runtime.abortController) {
        runtime.abortController.abort();
        runtime.abortController = null;
    }
    updateHudView(statusKey, reasonText);
}

export async function executeDirectorStep(stageHopDepth = 0, { forceDraftOverride = false } = {}) {
    if (stageHopDepth === 0 && (runtime.isStepBusy || runtime.waitingForMainCharReply)) return;

    await flushPendingChatStateSave();

    const settings = getSettings();
    const chatState = getChatState();
    const context = SillyTavern.getContext();

    if (!settings.enabled) {
        toastr.warning('请先在扩展设置中启用插件', 'AI 角色玩家');
        return;
    }

    const freeRoam = isFreeRoamMode(chatState);
    const identity = resolveActiveActorIdentity(chatState, settings, context.name1 || 'User');
    const wasStagnantBeforeCall = isStagnationTriggered(chatState, settings);
    const prevProgress = Number(chatState.progress) || 0;

    runtime.isStepBusy = true;
    runtime.abortController = new AbortController();
    updateHudView(
        'running',
        wasStagnantBeforeCall
            ? '⚡ 角色变招思考中...'
            : `「${identity.actorName}」酝酿反应中...`,
    );

    let shouldChainNextStageImmediately = false;

    try {
        const decision = await requestExternalDirectorDecision(
            runtime.abortController.signal,
            {
                onStreamChunkUi: ({ contentAcc, reasoningAcc }) => {
                    const totalChars = reasoningAcc.length + contentAcc.length;
                    $('#stpd_hud_status').attr('data-status', 'running').text(`「${identity.actorName}」思考中 (${totalChars} 字)...`);
                    const previewRaw = (contentAcc || reasoningAcc).replace(/\s+/g, ' ').slice(-150);
                    if (previewRaw) {
                        $('#stpd_hud_thought')
                            .text(`💭 实时思绪流: ...${previewRaw}`)
                            .removeClass('stpd-hidden');
                        updateTheaterGhostPreview(true, `「${identity.actorName}」正在构思反应 (${totalChars} 字)...`, previewRaw);
                    }
                },
                onRetryUi: ({ attempt, maxRetries, reason, waitMs }) => {
                    const waitSec = (waitMs / 1000).toFixed(1);
                    $('#stpd_hud_status')
                        .attr('data-status', 'draft')
                        .text(`重试 ${attempt}/${maxRetries} (${waitSec}s)...`);
                    $('#stpd_hud_thought')
                        .text(`🔄 ${reason}，等待 ${waitSec}s 后自动重试...`)
                        .removeClass('stpd-hidden');
                },
            },
        );

        // 更新角色情绪、内心 OS 与主观印象笔记
        if (decision.mood) {
            chatState.currentMood = decision.mood;
        }
        chatState.innerMonologue = decision.inner_monologue || decision.thought || '';
        chatState.lastThought = chatState.innerMonologue;
        chatState.activeDirectorNote = settings.enableBackstageNotes ? decision.director_note : '';

        if (decision.impression_update) {
            appendImpressionNote(chatState, decision.impression_update, settings.maxImpressionNotes);
            renderImpressionNotesDrawer();
        }

        // 仅在设置了阶段心愿/目标（非自由漫游模式）时才判定目标进度与达成切幕
        if (!freeRoam) {
            chatState.progress = decision.progress;
            chatState.goalReached = decision.goal_reached;

            if (decision.goal_reached) {
                const transition = advanceMilestoneQueueOnGoalReached(
                    chatState,
                    chatState.innerMonologue,
                    decision.canon_fact,
                );
                syncExtensionPromptInjection();
                attachSnapshotToLastMessage(context.chat, chatState);
                await saveChatStateImmediate();
                renderQueueList();

                if (transition.transitioned) {
                    await syncStateToWebhook('milestone_reached');
                    toastr.success(
                        `心愿阶段「${transition.completedTitle}」已达成！切入下一阶段：${transition.nextTitle}`,
                        'AI 角色玩家',
                    );

                    // 如果本轮同时产出了自然收尾台词，先不丢弃；若未产出台词且开启自动衔接，则立即推演下一幕首拍
                    if (!decision.reply && settings.autoAdvanceStage && stageHopDepth < 3) {
                        updateHudView('running', `切入第 ${transition.nextIndex + 1} 阶段继续扮演...`);
                        shouldChainNextStageImmediately = true;
                        return;
                    }
                    if (!decision.reply) {
                        stopAutoLoop(`已切入第 ${transition.nextIndex + 1} 幕`);
                        return;
                    }
                } else if (!decision.reply) {
                    stopAutoLoop('心愿已达成', 'done');
                    toastr.success(`角色心愿已全部达成！内心感慨：${chatState.innerMonologue}`, 'AI 角色玩家');
                    await syncStateToWebhook('all_milestones_completed');
                    return;
                }
            } else if (chatState.turnsExecuted > 0 || prevProgress > 0) {
                chatState.stagnantTurns = updateStagnationCounter(
                    prevProgress,
                    decision.progress,
                    chatState.stagnantTurns,
                    settings.stagnationDeltaThreshold,
                );
            }
        } else {
            chatState.progress = 0;
            chatState.goalReached = false;
            chatState.stagnantTurns = 0;
        }

        syncExtensionPromptInjection();
        chatState.turnsExecuted += 1;
        attachSnapshotToLastMessage(context.chat, chatState);
        runtime.pendingSnapshot = true;
        runtime.pendingActorTurnMeta = {
            actorName: identity.actorName,
            identityMode: identity.identityMode,
            mood: chatState.currentMood,
            innerMonologue: chatState.innerMonologue,
            impressionAdded: decision.impression_update || '',
        };
        await saveChatStateImmediate();
        await syncStateToWebhook('turn_advanced');

        const actorReply = decision.reply || decision.user_reply;

        const effectiveMode = forceDraftOverride ? 'draft_only' : settings.mode;
        if (effectiveMode === 'autopilot') {
            if (!actorReply) {
                throw new Error('外部模型未生成有效的角色台词 (reply)，已暂停');
            }
            runtime.chatLenBeforeSend = Array.isArray(context.chat) ? context.chat.length : 0;
            runtime.waitingForMainCharReply = true;
            updateHudView('running', `「${identity.actorName}」已发言，等对方接戏...`);
            await sendActorReplyAndTriggerMainChar(actorReply, identity.identityMode, identity.companionName);
            stampActorTurnOnMessage(context.chat, runtime.pendingActorTurnMeta);
            renderTheaterTranscript({}, true);
        } else if (effectiveMode === 'draft_only') {
            runtime.pendingActorTurnMeta = null;
            if (!actorReply) {
                throw new Error('外部模型未生成有效的角色台词草稿');
            }
            stopAutoLoop('台词草稿待确认', 'draft');
            fillDraftIntoChatInput(actorReply, identity.identityMode, identity.companionName);
            toastr.info(`已将「${identity.actorName}」的发言草稿填入输入框，回车即可发送`, 'AI 角色玩家');
        } else {
            stopAutoLoop('已更新角色内心OS', 'idle');
        }
    } catch (err) {
        if (err.name === 'AbortError') {
            updateHudView('idle', '已暂停');
        } else {
            console.error('[AIActor] 扮演请求异常:', err);
            stopAutoLoop('请求出错', 'error');
            toastr.error(err.message || '请求外部角色模型失败', 'AI 角色玩家');
        }
    } finally {
        updateTheaterGhostPreview(false);
        runtime.isStepBusy = false;
        runtime.abortController = null;
    }

    if (shouldChainNextStageImmediately) {
        await executeDirectorStep(stageHopDepth + 1);
    }
}

export async function startAutoLoop() {
    await flushPendingChatStateSave();
    const settings = getSettings();
    const chatState = getChatState();

    if (settings.mode !== 'autopilot') {
        toastr.info('当前为「起草待审」模式，已为你起草本轮台词；想看连续自动飙戏请切换为「自动开玩」。', 'AI 角色玩家');
        await executeDirectorStep();
        return;
    }

    if (!isFreeRoamMode(chatState) && chatState.goalReached) {
        chatState.goalReached = false;
        chatState.progress = 0;
        chatState.stagnantTurns = 0;
        if (chatState.milestones[chatState.activeMilestoneIndex]) {
            chatState.milestones[chatState.activeMilestoneIndex].completed = false;
        }
    }

    chatState.turnsExecuted = 0;
    runtime.isAutoRunning = true;
    renderQueueList();
    updateHudView('running', isFreeRoamMode(chatState) ? '自由游玩飙戏中...' : '按心愿游玩中...');
    await executeDirectorStep();
}

export function onMainGenerationEnded() {
    const context = SillyTavern.getContext();

    if (!runtime.waitingForMainCharReply) {
        if (runtime.pendingSnapshot) {
            attachSnapshotToLastMessage(context.chat, getChatState());
            runtime.pendingSnapshot = false;
        }
        return;
    }

    const preSendLen = runtime.chatLenBeforeSend;
    runtime.waitingForMainCharReply = false;
    runtime.chatLenBeforeSend = -1;

    const charRepliedOk = validateMainCharReplyAdded(context.chat, preSendLen);
    if (!charRepliedOk) {
        runtime.pendingSnapshot = false;
        stopAutoLoop('对方模型未回复，已暂停', 'error');
        toastr.warning('检测到酒馆主模型未生成角色回复（可能接口报错或被中止），已自动暂停以防插件角色自言自语。', 'AI 角色玩家');
        return;
    }

    if (runtime.pendingSnapshot) {
        attachSnapshotToLastMessage(context.chat, getChatState());
        runtime.pendingSnapshot = false;
    }

    if (!runtime.isAutoRunning) {
        updateHudView('idle', '本轮互动完成');
        return;
    }

    const settings = getSettings();
    const chatState = getChatState();
    const freeRoam = isFreeRoamMode(chatState);
    const maxTurns = getEffectiveStageMaxTurns(chatState, settings);

    if (!freeRoam && chatState.goalReached) {
        stopAutoLoop('心愿已达成', 'done');
        return;
    }

    if (chatState.turnsExecuted >= maxTurns) {
        const pauseMsg = freeRoam
            ? `已连续自由游玩 ${maxTurns} 轮（点「自动开玩」可继续续跑）`
            : `本幕已跑满 ${maxTurns} 轮（点「自动开玩」可继续）`;
        stopAutoLoop(`已满 ${maxTurns} 轮暂停`, 'idle');
        toastr.info(pauseMsg, 'AI 角色玩家');
        return;
    }

    const delay = Math.max(500, Number(settings.turnDelayMs) || 1800);
    updateHudView('running', `阅读品味中 (${(delay / 1000).toFixed(1)}s 后接戏)...`);

    runtime.delayTimer = setTimeout(() => {
        runtime.delayTimer = null;
        if (runtime.isAutoRunning) {
            executeDirectorStep();
        }
    }, delay);
}

/**
 * 渲染角色主观印象小本本抽屉（允许查看、删除单条或手动补充角色的主观记忆）
 */
export function renderImpressionNotesDrawer() {
    const $list = $('#stpd_notes_list');
    if (!$list.length) return;

    const chatState = getChatState();
    $list.empty();

    const notes = Array.isArray(chatState.impressionNotes) ? chatState.impressionNotes : [];
    if (!notes.length) {
        $list.append('<small style="opacity:0.74;padding:3px;">暂无主观印象笔记：随着对话推进，角色会自动把对眼前 NPC 的观察判断与小算盘记在这里，你也可以手动给它塞一条主观记忆。</small>');
        return;
    }

    notes.forEach((noteText, idx) => {
        const $item = $('<div class="stpd-queue-item"></div>');
        const $num = $(`<span style="font-size:0.78em;opacity:0.75;min-width:22px;">#${idx + 1}</span>`);
        const $inp = $('<input type="text" class="text_pole stpd-queue-title-input" />').val(noteText);
        $inp.on('input', function () {
            chatState.impressionNotes[idx] = String($(this).val() || '');
            saveChatStateDebounced();
        });
        $inp.on('blur', () => flushPendingChatStateSave());

        const $del = $('<button type="button" class="stpd-btn" title="删除这条印象"><i class="fa-solid fa-xmark"></i></button>');
        $del.on('click', async () => {
            chatState.impressionNotes.splice(idx, 1);
            await saveChatStateImmediate();
            renderImpressionNotesDrawer();
            updateHudView('idle', $('#stpd_hud_status').text() || '待命');
        });

        $item.append($num, $inp, $del);
        $list.append($item);
    });
}

export async function openPromptInspectorModal() {
    await flushPendingChatStateSave();

    let payload;
    try {
        payload = await buildDirectorPromptPayload();
    } catch (err) {
        toastr.error(`构建预览载荷失败: ${err.message}`, 'AI 角色玩家');
        return;
    }

    let $dialog = $('#stpd-inspector-dialog');
    if (!$dialog.length) {
        const modalHtml = `
            <dialog id="stpd-inspector-dialog" class="stpd-modal">
                <div class="stpd-modal-card">
                    <div class="stpd-modal-header">
                        <div class="stpd-modal-title">
                            <i class="fa-solid fa-magnifying-glass-chart"></i>
                            <span>角色主观视野载荷预览 (Actor Prompt Inspector)</span>
                        </div>
                        <button type="button" class="stpd-btn" id="stpd_modal_close"><i class="fa-solid fa-xmark"></i> 关闭</button>
                    </div>
                    <div class="stpd-modal-metrics" id="stpd_modal_metrics"></div>
                    <div class="stpd-modal-tabs">
                        <button type="button" class="stpd-btn stpd-btn-active" data-tab="user">角色主观视野输入 (人设/印象笔记/现场对话)</button>
                        <button type="button" class="stpd-btn" data-tab="system">System 演员系统提示词</button>
                        <button type="button" class="stpd-btn" data-tab="json">完整 OpenAI 请求体 JSON</button>
                    </div>
                    <pre class="stpd-modal-pre" id="stpd_modal_code"></pre>
                    <div class="stpd-modal-footer">
                        <button type="button" class="stpd-btn" id="stpd_modal_refresh"><i class="fa-solid fa-rotate"></i> 重新采样刷新</button>
                        <button type="button" class="stpd-btn stpd-btn-primary" id="stpd_modal_copy"><i class="fa-solid fa-copy"></i> 复制当前视图内容</button>
                    </div>
                </div>
            </dialog>
        `;
        $('body').append(modalHtml);
        $dialog = $('#stpd-inspector-dialog');

        $('#stpd_modal_close').on('click', () => $dialog[0].close());
        $dialog.on('click', (e) => {
            if (e.target === $dialog[0]) $dialog[0].close();
        });

        $dialog.on('click', '.stpd-modal-tabs .stpd-btn', function () {
            const tab = $(this).attr('data-tab');
            $dialog.find('.stpd-modal-tabs .stpd-btn').removeClass('stpd-btn-active');
            $(this).addClass('stpd-btn-active');
            const cached = $dialog.data('payload');
            if (!cached) return;
            renderInspectorTabContent(tab, cached);
        });

        $('#stpd_modal_refresh').on('click', async () => {
            const refreshed = await buildDirectorPromptPayload();
            $dialog.data('payload', refreshed);
            renderInspectorMetrics(refreshed.diagnostics);
            const activeTab = $dialog.find('.stpd-modal-tabs .stpd-btn.stpd-btn-active').attr('data-tab') || 'user';
            renderInspectorTabContent(activeTab, refreshed);
            toastr.info('已刷新最新角色视野载荷', 'AI 角色玩家');
        });

        $('#stpd_modal_copy').on('click', async () => {
            const textToCopy = $('#stpd_modal_code').text();
            try {
                await navigator.clipboard.writeText(textToCopy);
                toastr.success('已复制到剪贴板', 'AI 角色玩家');
            } catch (_err) {
                toastr.warning('浏览器剪贴板受限，请直接手动全选复制', 'AI 角色玩家');
            }
        });
    }

    $dialog.data('payload', payload);
    renderInspectorMetrics(payload.diagnostics);
    $dialog.find('.stpd-modal-tabs .stpd-btn').removeClass('stpd-btn-active');
    $dialog.find('.stpd-modal-tabs .stpd-btn[data-tab="user"]').addClass('stpd-btn-active');
    renderInspectorTabContent('user', payload);

    if (typeof $dialog[0].showModal === 'function' && !$dialog[0].open) {
        $dialog[0].showModal();
    }
}

function renderInspectorMetrics(d) {
    const idLabel = d.identityMode === 'companion' ? `独立同伴「${d.actorName}」` : `托管主角「${d.actorName}」`;
    const visionLabel = d.isPureSubjectiveVision ? '🔒纯主观防剧透视野' : '👁️部分后台设定可见';
    const playStyle = d.isFreeRoam ? '🌿自由漫游' : '🎯心愿牵引';
    const presetChip = d.presetActiveName
        ? `<span class="stpd-metric-chip">酒馆预设: <strong>${$('<div>').text(d.presetActiveName).html()}</strong> (文风条目×${d.activePresetEntriesCount}${d.presetSamplingActive ? ' · 采样参数✓' : ''})</span>`
        : '<span class="stpd-metric-chip">酒馆预设: 未启用</span>';

    const html = `
        <span class="stpd-metric-chip">通道: <strong>${$('<div>').text(d.connectionLabel || d.model).html()}</strong></span>
        <span class="stpd-metric-chip">身份: <strong>${$('<div>').text(idLabel).html()}</strong> (${playStyle} · ${d.replyLengthLabel})</span>
        ${presetChip}
        <span class="stpd-metric-chip">${visionLabel} · 印象笔记 <strong>${d.impressionNotesCount}</strong> 条</span>
        <span class="stpd-metric-chip">总开销: <strong>${d.totalChars}</strong> 字 (~<strong>${d.estimatedTokens}</strong> Tokens) · 清洗省 <strong>-${d.savedNoisePercent}%</strong></span>
    `;
    $('#stpd_modal_metrics').html(html);
}

function renderInspectorTabContent(tab, payload) {
    let content = '';
    if (tab === 'system') {
        content = payload.systemContent;
    } else if (tab === 'json') {
        content = JSON.stringify(payload.requestBody, null, 2);
    } else {
        content = payload.userContent;
    }
    $('#stpd_modal_code').text(content);
}

export function renderQueueList() {
    const $list = $('#stpd_queue_list');
    if (!$list.length) return;

    const settings = getSettings();
    const chatState = getChatState();
    $list.empty();

    if (!chatState.milestones.length) {
        $list.append('<small style="opacity:0.72;padding:4px;">当前未设特定心愿队列，处于「无目标自由漫游模式」；你也可在此添加多步心愿单牵引角色行动。</small>');
        return;
    }

    chatState.milestones.forEach((item, idx) => {
        const isActive = idx === chatState.activeMilestoneIndex;
        const statusIcon = item.completed ? '✓' : (isActive ? '▶' : '○');
        const rowCls = [
            'stpd-queue-item',
            isActive ? 'is-active' : '',
            item.completed ? 'is-done' : '',
        ].filter(Boolean).join(' ');

        const $row = $(`<div class="${rowCls}" data-idx="${idx}"></div>`);

        const $idxBadge = $(`<span class="stpd-queue-idx" title="点击切换激活第 ${idx + 1} 步心愿">${statusIcon} 第${idx + 1}步</span>`);
        $idxBadge.on('click', async () => {
            chatState.activeMilestoneIndex = idx;
            chatState.goalReached = Boolean(item.completed);
            chatState.progress = item.completed ? 100 : 0;
            chatState.stagnantTurns = 0;
            chatState.turnsExecuted = 0;
            normalizeMilestoneState(chatState);
            syncExtensionPromptInjection();
            await saveChatStateImmediate();
            renderQueueList();
            updateHudView(item.completed ? 'done' : 'idle', `已切至第 ${idx + 1} 步心愿`);
        });

        const $titleInput = $('<input type="text" class="text_pole stpd-queue-title-input" placeholder="输入阶段心愿/念头..." />')
            .val(item.title);

        $titleInput.on('input', function () {
            item.title = String($(this).val() || '');
            normalizeMilestoneState(chatState);
            syncExtensionPromptInjection();
            saveChatStateDebounced();
            $('#stpd_hud_goal').val(chatState.objective || '');
            refreshStagePillOnly();
        });
        $titleInput.on('blur', () => flushPendingChatStateSave());

        const $turnsInput = $('<input type="number" min="0" max="50" class="text_pole stpd-queue-turns-input" />')
            .val(item.maxTurns > 0 ? item.maxTurns : '')
            .attr('placeholder', `${settings.maxAutoTurns}轮`)
            .attr('title', '本步轮数上限（留空继承默认轮数）');

        $turnsInput.on('input change', function () {
            item.maxTurns = Math.max(0, Number($(this).val()) || 0);
            saveChatStateDebounced();
            updateHudView(runtime.isAutoRunning ? 'running' : 'idle', $('#stpd_hud_status').text() || '待命');
        });
        $turnsInput.on('blur', () => flushPendingChatStateSave());

        const $toggleDoneBtn = $(`<button type="button" class="stpd-btn" title="${item.completed ? '标为未完成' : '标为已达成'}"><i class="fa-solid ${item.completed ? 'fa-rotate-left' : 'fa-check'}"></i></button>`);
        $toggleDoneBtn.on('click', async () => {
            item.completed = !item.completed;
            if (!item.completed && idx === chatState.activeMilestoneIndex) {
                chatState.goalReached = false;
                chatState.progress = 0;
            }
            syncExtensionPromptInjection();
            await saveChatStateImmediate();
            renderQueueList();
            updateHudView('idle', item.completed ? '已标为完成' : '已重置');
        });

        const $delBtn = $('<button type="button" class="stpd-btn" title="移除该心愿（全部移除即回到自由漫游）"><i class="fa-solid fa-trash-can"></i></button>');
        $delBtn.on('click', async () => {
            chatState.milestones.splice(idx, 1);
            if (chatState.activeMilestoneIndex >= chatState.milestones.length) {
                chatState.activeMilestoneIndex = Math.max(0, chatState.milestones.length - 1);
            }
            normalizeMilestoneState(chatState);
            if (!chatState.milestones.length) {
                chatState.progress = 0;
                chatState.stagnantTurns = 0;
                chatState.turnsExecuted = 0;
                chatState.goalReached = false;
            }
            syncExtensionPromptInjection();
            await saveChatStateImmediate();
            renderQueueList();
            updateHudView('idle', chatState.milestones.length ? '阶段已移除' : '已回到自由漫游');
        });

        $row.append($idxBadge, $titleInput, $turnsInput, $toggleDoneBtn, $delBtn);
        $list.append($row);
    });
}

function refreshStagePillOnly() {
    const chatState = getChatState();
    if (isFreeRoamMode(chatState)) {
        $('#stpd_hud_stage_pill').text('🌿 自由漫游');
        $('#stpd_btn_next_stage').addClass('stpd-hidden');
        $('#stpd_hud_progress_track').addClass('stpd-hidden');
        return;
    }

    $('#stpd_hud_progress_track').removeClass('stpd-hidden');
    const total = chatState.milestones.length;
    const idx = chatState.activeMilestoneIndex;
    if (total > 1) {
        const doneCount = chatState.milestones.filter((m) => m.completed).length;
        $('#stpd_hud_stage_pill').text(`🎯 心愿 ${idx + 1}/${total} (已成${doneCount})`);
        $('#stpd_btn_next_stage').toggleClass('stpd-hidden', idx >= total - 1);
    } else {
        $('#stpd_hud_stage_pill').text('🎯 心愿牵引');
        $('#stpd_btn_next_stage').addClass('stpd-hidden');
    }
}

function refreshPersonaBadgeOnly() {
    const settings = getSettings();
    const chatState = getChatState();
    const rpCtx = extractRoleplayContext();
    const idTag = rpCtx.identityMode === 'companion'
        ? `同伴「${rpCtx.actorName}」`
        : `主角「${rpCtx.actorName}」`;
    const tags = [idTag];
    if (rpCtx.isPureSubjectiveVision) tags.push('纯主观视野');
    if ((settings.enablePresetPrompts || settings.usePresetSampling) && settings.importedPresetData?.name) {
        tags.push(`预设:${settings.importedPresetData.name.slice(0, 10)}`);
    }
    const notesCount = chatState.impressionNotes?.length || 0;
    if (notesCount > 0) tags.push(`印象×${notesCount}`);
    if (chatState.currentMood) tags.push(`情绪:${chatState.currentMood}`);

    $('#stpd_hud_persona_badge').text(tags.join(' · '));
}

export function updateHudView(statusKey = 'idle', statusLabel = '待命') {
    updateTheaterChrome(statusKey, statusLabel);
    const settings = getSettings();
    const chatState = getChatState();
    const $hud = $('#st-plot-director-hud');
    if (!$hud.length) return;

    $hud.toggleClass('stpd-hidden', !settings.enabled || !settings.showFloatingHud);

    const freeRoam = isFreeRoamMode(chatState);
    const stageMaxTurns = getEffectiveStageMaxTurns(chatState, settings);

    $('#stpd_hud_mode').val(settings.mode || 'autopilot');
    $('#stpd_hud_length_tier').val(settings.replyLengthTier || 'novel');
    $('#stpd_hud_goal').val(chatState.objective || '');
    $('#stpd_hud_actor_identity').val(chatState.chatActorIdentity || '');
    $('#stpd_hud_companion_name').val(chatState.chatCompanionName || settings.companionName || '艾琳');
    $('#stpd_hud_custom_persona').val(chatState.chatCustomPersona || '');
    $('#stpd_hud_director_style').val(chatState.chatDirectorStyle || '');

    const effIdentity = resolveActiveActorIdentity(chatState, settings);
    $('#stpd_hud_companion_name_wrap').toggleClass('stpd-hidden', effIdentity.identityMode !== 'companion');

    $('#stpd_hud_status').attr('data-status', statusKey).text(statusLabel);
    const turnText = freeRoam
        ? `${chatState.turnsExecuted || 0} / ${stageMaxTurns} 轮`
        : `${chatState.turnsExecuted || 0} / ${stageMaxTurns} 轮 (${chatState.progress || 0}%)`;
    $('#stpd_hud_turn_counter').text(turnText);
    $('#stpd_hud_progress_fill').css('width', `${Math.max(0, Math.min(100, chatState.progress || 0))}%`);

    refreshStagePillOnly();
    refreshPersonaBadgeOnly();

    const isActive = runtime.isAutoRunning || runtime.isStepBusy;
    $('#stpd_btn_auto').toggleClass('stpd-hidden', isActive || settings.mode !== 'autopilot');
    $('#stpd_btn_stop').toggleClass('stpd-hidden', !isActive);

    const stepBtnHtml = settings.mode === 'draft_only'
        ? '<i class="fa-solid fa-pen-to-square"></i> 起草'
        : '<i class="fa-solid fa-comment-dots"></i> 演一轮';
    $('#stpd_btn_step').html(stepBtnHtml);

    // 实时展示角色情绪与第一人称内心 OS
    const monoLines = [];
    const monoText = chatState.innerMonologue || chatState.lastThought;
    if (monoText) {
        const moodPrefix = chatState.currentMood ? `【${chatState.currentMood}】` : '';
        monoLines.push(`💭 ${effIdentity.actorName}内心OS ${moodPrefix}: “${monoText}”`);
    }
    if (Array.isArray(chatState.impressionNotes) && chatState.impressionNotes.length > 0) {
        const latestNote = chatState.impressionNotes[chatState.impressionNotes.length - 1];
        monoLines.push(`📒 最新主观印象: ${latestNote}`);
    }

    const $thought = $('#stpd_hud_thought');
    if (monoLines.length) {
        $thought.text(monoLines.join('\n')).removeClass('stpd-hidden');
    } else if (!runtime.isStepBusy) {
        $thought.text('').addClass('stpd-hidden');
    }
}

export function mountFloatingHud() {
    if ($('#st-plot-director-hud').length) return;

    const hudHtml = `
        <div id="st-plot-director-hud">
            <div class="stpd-hud-header">
                <div class="stpd-hud-title" id="stpd_hud_collapse_toggle" title="点击折叠/展开角色玩家面板">
                    <i class="fa-solid fa-Drama-Masks fa-masks-theater"></i>
                    <span>AI 角色玩家</span>
                    <span class="stpd-stage-pill" id="stpd_hud_stage_pill">🌿 自由漫游</span>
                    <span class="stpd-badge" id="stpd_hud_status" data-status="idle">待命</span>
                    <small id="stpd_hud_turn_counter">0 / 5 轮</small>
                    <span class="stpd-persona-tag" id="stpd_hud_persona_badge" title="当前进场身份、主观视野状态与情绪">主角 · 纯主观视野</span>
                </div>
                <div class="stpd-hud-actions">
                    <select id="stpd_hud_length_tier" class="text_pole stpd-hud-mode-select" title="切换角色发言篇幅与描写密度档位">
                        <option value="concise">简短口语</option>
                        <option value="novel">小说神态</option>
                        <option value="detailed">细腻长文</option>
                    </select>
                    <select id="stpd_hud_mode" class="text_pole stpd-hud-mode-select" title="切换自动发出或起草填入输入框">
                        <option value="autopilot">自动发出</option>
                        <option value="draft_only">起草待审</option>
                    </select>
                    <button type="button" class="stpd-btn" id="stpd_btn_persona_drawer" title="切换进场身份（托管主角 {{user}} / 独立同伴角色）并设置角色人设">
                        <i class="fa-solid fa-user-astronaut"></i> 身份/人设
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_btn_notes_drawer" title="查看或修改角色在游玩中自己记下的『主观印象与小算盘笔记』">
                        <i class="fa-solid fa-book-open"></i> 印象笔记
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_btn_queue_drawer" title="可选：编排多步心愿单牵引角色行动">
                        <i class="fa-solid fa-list-check"></i> 心愿单
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_btn_inspect_prompt" title="预览角色当前主观视野实际看到的完整 Prompt 载荷">
                        <i class="fa-solid fa-magnifying-glass"></i> 视野预览
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_btn_step" title="让插件 AI 角色演一轮">
                        <i class="fa-solid fa-comment-dots"></i> 演一轮
                    </button>
                    <button type="button" class="stpd-btn stpd-btn-primary" id="stpd_btn_auto" title="让插件 AI 角色连续沉浸游玩对戏（不填目标也可自由玩）">
                        <i class="fa-solid fa-play"></i> 自动开玩
                    </button>
                    <button type="button" class="stpd-btn stpd-btn-danger stpd-hidden" id="stpd_btn_stop" title="立即暂停游玩">
                        <i class="fa-solid fa-stop"></i> 停止
                    </button>
                </div>
            </div>

            <div class="stpd-hud-body" id="stpd_hud_body">
                <div class="stpd-goal-row">
                    <input id="stpd_hud_goal" class="text_pole stpd-goal-input" type="text" placeholder="🌿 留空即按角色性格自由漫游开玩；也可随时输入一个当下念头/小目标牵引它（如：找借口去二楼书房看看）..." />
                    <button type="button" class="stpd-btn stpd-hidden" id="stpd_btn_next_stage" title="切入下一步心愿">
                        下一步 <i class="fa-solid fa-angles-right"></i>
                    </button>
                </div>

                <div class="stpd-persona-drawer stpd-hidden" id="stpd_hud_persona_drawer">
                    <div class="stpd-persona-field">
                        <label for="stpd_hud_actor_identity">🎭 本会话进场身份（托管主角 {{user}} 或独立署名同伴下场）</label>
                        <div style="display:flex;gap:6px;">
                            <select id="stpd_hud_actor_identity" class="text_pole" style="margin:0;flex:1;">
                                <option value="">跟随全局设置</option>
                                <option value="user">托管主角 {{user}} 自己玩</option>
                                <option value="companion">作为独立署名同伴角色下场</option>
                            </select>
                            <div id="stpd_hud_companion_name_wrap" class="stpd-hidden" style="flex:1;">
                                <input id="stpd_hud_companion_name" class="text_pole" type="text" style="margin:0;" placeholder="同伴角色名（如：艾琳）" />
                            </div>
                        </div>
                        <textarea id="stpd_hud_custom_persona" class="text_pole" rows="2" style="margin-top:4px;" placeholder="角色专属人设覆盖（留空时：主角模式自动继承酒馆当前玩家 Persona；同伴模式可在此写同伴性格与说话癖好）..."></textarea>
                    </div>
                    <div class="stpd-persona-field">
                        <label for="stpd_hud_director_style">✨ 表演风味与性格小习惯（可选）</label>
                        <textarea id="stpd_hud_director_style" class="text_pole" rows="3" placeholder="例如：说话喜欢带点冷幽默吐槽，遇到可疑的人不会直接揭穿，而是顺着对方的话设套..."></textarea>
                    </div>
                </div>

                <div class="stpd-queue-drawer stpd-hidden" id="stpd_hud_notes_drawer">
                    <div class="stpd-queue-toolbar">
                        <span><strong>📒 角色的主观印象与小算盘笔记本</strong> <small style="opacity:0.75;">（仅记录角色自己主观观察到的印象，随对话自动积累）</small></span>
                        <div style="display:flex;gap:5px;">
                            <button type="button" class="stpd-btn" id="stpd_notes_add_btn"><i class="fa-solid fa-plus"></i> 手动塞入一条印象</button>
                            <button type="button" class="stpd-btn" id="stpd_notes_clear_btn"><i class="fa-solid fa-trash-can"></i> 清空笔记</button>
                        </div>
                    </div>
                    <div class="stpd-queue-list" id="stpd_notes_list"></div>
                </div>

                <div class="stpd-queue-drawer stpd-hidden" id="stpd_hud_queue_drawer">
                    <div class="stpd-queue-toolbar">
                        <span><strong>🎯 可选阶段心愿单</strong> <small style="opacity:0.75;">（清空全部条目即自动回归无拘束自由漫游）</small></span>
                        <div style="display:flex;gap:5px;align-items:center;">
                            <button type="button" class="stpd-btn" id="stpd_queue_add_btn"><i class="fa-solid fa-plus"></i> 新增心愿</button>
                            <button type="button" class="stpd-btn" id="stpd_queue_batch_toggle"><i class="fa-solid fa-file-import"></i> 批量粘贴</button>
                            <button type="button" class="stpd-btn" id="stpd_queue_clear_free" title="清空心愿队列，立即切回自由漫游模式"><i class="fa-solid fa-leaf"></i> 切回自由漫游</button>
                        </div>
                    </div>
                    <div class="stpd-queue-list" id="stpd_queue_list"></div>
                    <div class="stpd-batch-box stpd-hidden" id="stpd_queue_batch_box">
                        <textarea id="stpd_queue_batch_input" class="text_pole" rows="3" placeholder="每行写一个阶段心愿，角色会按顺序自然尝试达成..."></textarea>
                        <div style="display:flex;gap:6px;justify-content:flex-end;">
                            <button type="button" class="stpd-btn" id="stpd_queue_batch_append">追加</button>
                            <button type="button" class="stpd-btn stpd-btn-primary" id="stpd_queue_batch_replace">覆盖生成心愿单</button>
                        </div>
                    </div>
                </div>

                <div class="stpd-progress-track stpd-hidden" id="stpd_hud_progress_track" title="当前心愿完成度">
                    <div class="stpd-progress-fill" id="stpd_hud_progress_fill"></div>
                </div>
                <div class="stpd-thought-box stpd-hidden" id="stpd_hud_thought"></div>
            </div>
        </div>
    `;

    const $sendForm = $('#send_form');
    if ($sendForm.length) {
        $sendForm.prepend(hudHtml);
    } else {
        $('#sheld').append(hudHtml);
    }

    $('#stpd_hud_collapse_toggle').on('click', () => {
        runtime.hudCollapsed = !runtime.hudCollapsed;
        $('#stpd_hud_body').toggleClass('stpd-hidden', runtime.hudCollapsed);
    });

    $('#stpd_hud_length_tier').on('change', function () {
        const tier = String($(this).val() || 'novel');
        const settings = getSettings();
        settings.replyLengthTier = REPLY_LENGTH_TIERS[tier] ? tier : 'novel';
        $('#stpd_reply_length').val(settings.replyLengthTier);
        SillyTavern.getContext().saveSettingsDebounced();
    });

    $('#stpd_hud_mode').on('change', function () {
        const picked = String($(this).val() || 'autopilot');
        const settings = getSettings();
        settings.mode = picked;
        $('#stpd_mode').val(picked);
        SillyTavern.getContext().saveSettingsDebounced();
        if (picked !== 'autopilot' && runtime.isAutoRunning) {
            stopAutoLoop('已切至起草待审');
        } else {
            updateHudView('idle', $('#stpd_hud_status').text() || '待命');
        }
    });

    $('#stpd_btn_persona_drawer').on('click', () => {
        runtime.personaDrawerOpen = !runtime.personaDrawerOpen;
        if (runtime.personaDrawerOpen && runtime.hudCollapsed) {
            runtime.hudCollapsed = false;
            $('#stpd_hud_body').removeClass('stpd-hidden');
        }
        $('#stpd_hud_persona_drawer').toggleClass('stpd-hidden', !runtime.personaDrawerOpen);
        $('#stpd_btn_persona_drawer').toggleClass('stpd-btn-active', runtime.personaDrawerOpen);
    });

    $('#stpd_btn_notes_drawer').on('click', () => {
        runtime.notesDrawerOpen = !runtime.notesDrawerOpen;
        if (runtime.notesDrawerOpen && runtime.hudCollapsed) {
            runtime.hudCollapsed = false;
            $('#stpd_hud_body').removeClass('stpd-hidden');
        }
        $('#stpd_hud_notes_drawer').toggleClass('stpd-hidden', !runtime.notesDrawerOpen);
        $('#stpd_btn_notes_drawer').toggleClass('stpd-btn-active', runtime.notesDrawerOpen);
        if (runtime.notesDrawerOpen) {
            renderImpressionNotesDrawer();
        }
    });

    $('#stpd_btn_queue_drawer').on('click', () => {
        runtime.queueDrawerOpen = !runtime.queueDrawerOpen;
        if (runtime.queueDrawerOpen && runtime.hudCollapsed) {
            runtime.hudCollapsed = false;
            $('#stpd_hud_body').removeClass('stpd-hidden');
        }
        $('#stpd_hud_queue_drawer').toggleClass('stpd-hidden', !runtime.queueDrawerOpen);
        $('#stpd_btn_queue_drawer').toggleClass('stpd-btn-active', runtime.queueDrawerOpen);
        if (runtime.queueDrawerOpen) {
            renderQueueList();
        }
    });

    $('#stpd_btn_inspect_prompt').on('click', () => openPromptInspectorModal());

    // 进场身份与同伴名字
    $('#stpd_hud_actor_identity').on('change', async function () {
        const chatState = getChatState();
        chatState.chatActorIdentity = String($(this).val() || '');
        await saveChatStateImmediate();
        updateHudView('idle', $('#stpd_hud_status').text() || '待命');
    });

    $('#stpd_hud_companion_name').on('input', function () {
        const chatState = getChatState();
        chatState.chatCompanionName = String($(this).val() || '');
        saveChatStateDebounced();
        refreshPersonaBadgeOnly();
    });
    $('#stpd_hud_companion_name').on('blur', () => flushPendingChatStateSave());

    // 主目标/心愿框（清空即自动退回自由漫游！）
    $('#stpd_hud_goal').on('input', function () {
        const text = String($(this).val() || '');
        const chatState = getChatState();
        if (!text.trim()) {
            if (chatState.milestones.length <= 1) {
                chatState.milestones = [];
                chatState.activeMilestoneIndex = 0;
            } else if (chatState.milestones[chatState.activeMilestoneIndex]) {
                chatState.milestones[chatState.activeMilestoneIndex].title = '';
            }
        } else if (!chatState.milestones.length) {
            chatState.milestones.push(createMilestoneItem(text, 0, false, '', ''));
            chatState.activeMilestoneIndex = 0;
        } else if (chatState.milestones[chatState.activeMilestoneIndex]) {
            chatState.milestones[chatState.activeMilestoneIndex].title = text;
            chatState.milestones[chatState.activeMilestoneIndex].completed = false;
        }
        normalizeMilestoneState(chatState);
        chatState.goalReached = false;
        chatState.stagnantTurns = 0;
        syncExtensionPromptInjection();
        saveChatStateDebounced();
        if (runtime.queueDrawerOpen) {
            renderQueueList();
        }
        refreshStagePillOnly();
    });
    $('#stpd_hud_goal').on('blur', () => flushPendingChatStateSave());

    $('#stpd_notes_add_btn').on('click', async () => {
        const chatState = getChatState();
        if (!Array.isArray(chatState.impressionNotes)) chatState.impressionNotes = [];
        chatState.impressionNotes.push('');
        await saveChatStateImmediate();
        renderImpressionNotesDrawer();
        $('#stpd_notes_list .stpd-queue-title-input').last().trigger('focus');
    });

    $('#stpd_notes_clear_btn').on('click', async () => {
        const chatState = getChatState();
        chatState.impressionNotes = [];
        await saveChatStateImmediate();
        renderImpressionNotesDrawer();
        updateHudView('idle', '已清空主观印象笔记');
    });

    $('#stpd_btn_next_stage').on('click', async () => {
        const chatState = getChatState();
        const res = advanceMilestoneQueueOnGoalReached(chatState, '手动切换心愿', '');
        syncExtensionPromptInjection();
        await saveChatStateImmediate();
        renderQueueList();
        updateHudView(res.allCompleted ? 'done' : 'idle', res.transitioned ? `已切入第 ${res.nextIndex + 1} 步` : '已是最后一步');
    });

    $('#stpd_queue_add_btn').on('click', async () => {
        const chatState = getChatState();
        chatState.milestones.push(createMilestoneItem('新的阶段心愿', 0, false, '', ''));
        normalizeMilestoneState(chatState);
        await saveChatStateImmediate();
        renderQueueList();
        updateHudView('idle', '已新增心愿');
        $('#stpd_queue_list .stpd-queue-title-input').last().trigger('select');
    });

    $('#stpd_queue_clear_free').on('click', async () => {
        const chatState = getChatState();
        chatState.milestones = [];
        chatState.activeMilestoneIndex = 0;
        chatState.objective = '';
        chatState.progress = 0;
        chatState.goalReached = false;
        chatState.stagnantTurns = 0;
        syncExtensionPromptInjection();
        await saveChatStateImmediate();
        renderQueueList();
        updateHudView('idle', '🌿 自由漫游待命');
        toastr.info('已清空心愿约束，角色将完全按自身性格自由游玩', 'AI 角色玩家');
    });

    $('#stpd_queue_batch_toggle').on('click', () => {
        runtime.batchImportOpen = !runtime.batchImportOpen;
        $('#stpd_queue_batch_box').toggleClass('stpd-hidden', !runtime.batchImportOpen);
    });

    const handleBatchImport = async (replaceAll) => {
        const raw = String($('#stpd_queue_batch_input').val() || '');
        const items = parseMilestoneOutlineText(raw);
        if (!items.length) {
            toastr.warning('请先输入至少一行心愿内容', 'AI 角色玩家');
            return;
        }
        const chatState = getChatState();
        if (replaceAll) {
            chatState.milestones = items;
            chatState.activeMilestoneIndex = 0;
            chatState.progress = 0;
            chatState.stagnantTurns = 0;
            chatState.turnsExecuted = 0;
            chatState.goalReached = false;
        } else {
            chatState.milestones.push(...items);
        }
        normalizeMilestoneState(chatState);
        syncExtensionPromptInjection();
        await saveChatStateImmediate();
        $('#stpd_queue_batch_input').val('');
        runtime.batchImportOpen = false;
        $('#stpd_queue_batch_box').addClass('stpd-hidden');
        renderQueueList();
        updateHudView('idle', `已载入 ${items.length} 步心愿`);
    };

    $('#stpd_queue_batch_append').on('click', () => handleBatchImport(false));
    $('#stpd_queue_batch_replace').on('click', () => handleBatchImport(true));

    $('#stpd_hud_custom_persona').on('input', function () {
        const chatState = getChatState();
        chatState.chatCustomPersona = String($(this).val() || '');
        saveChatStateDebounced();
        refreshPersonaBadgeOnly();
    });
    $('#stpd_hud_custom_persona').on('blur', () => flushPendingChatStateSave());

    $('#stpd_hud_director_style').on('input', function () {
        const chatState = getChatState();
        chatState.chatDirectorStyle = String($(this).val() || '');
        syncExtensionPromptInjection();
        saveChatStateDebounced();
        refreshPersonaBadgeOnly();
    });
    $('#stpd_hud_director_style').on('blur', () => flushPendingChatStateSave());

    $('#stpd_btn_step').on('click', () => executeDirectorStep());
    $('#stpd_btn_auto').on('click', () => startAutoLoop());
    $('#stpd_btn_stop').on('click', () => stopAutoLoop('已手动暂停'));

    renderImpressionNotesDrawer();
    renderQueueList();
    updateHudView('idle', '待命');
}


/**
 * [v0.8 新增] 渲染已加载酒馆预设的采样参数摘要与可勾选文风条目列表
 */
function renderPresetChecklistPanel() {
    const settings = getSettings();
    const { saveSettingsDebounced } = SillyTavern.getContext();
    const preset = settings.importedPresetData;

    const $summary = $('#stpd_preset_summary');
    const $list = $('#stpd_preset_entries_list');
    if (!$summary.length || !$list.length) return;

    $list.empty();

    if (!preset || !Array.isArray(preset.entries)) {
        $summary.text('尚未载入酒馆预设：可点击上方「读取酒馆当前预设」或「导入本地 .json 预设文件」。');
        $('#stpd_preset_entries_toolbar').addClass('stpd-hidden');
        return;
    }

    const s = preset.sampling || {};
    const enabledCount = preset.entries.filter((e) => e.enabled).length;
    $summary.html(
        `已载入预设：<strong>${$('<div>').text(preset.name).html()}</strong> ｜ `
        + `采样参数: <code>Temp ${s.temperature}</code> · <code>Top_P ${s.top_p}</code> · <code>Freq ${s.frequency_penalty}</code> · <code>Pres ${s.presence_penalty}</code> ｜ `
        + `已勾选 <strong>${enabledCount} / ${preset.entries.length}</strong> 条文风/叙事块`,
    );
    $('#stpd_preset_entries_toolbar').removeClass('stpd-hidden');

    if (!preset.entries.length) {
        $list.append('<small style="opacity:0.75;padding:4px;">该预设中未发现非空的自定义文风文本条目（仅含采样参数）。</small>');
        return;
    }

    preset.entries.forEach((entry, idx) => {
        const conflictBadge = entry.hasFormatConflict
            ? '<span class="stpd-conflict-tag" title="检测到包含状态栏/代码块要求，默认跳过以防破坏内心OS解析，可按需手动勾选">含状态栏/格式要求</span>'
            : '';
        const previewSnippet = String(entry.content || '').replace(/\s+/g, ' ').slice(0, 75);

        const $row = $('<div class="stpd-preset-entry-row"></div>');
        const $cb = $('<input type="checkbox" />').prop('checked', Boolean(entry.enabled));
        $cb.on('change', function () {
            entry.enabled = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
            renderPresetChecklistPanel();
            refreshPersonaBadgeOnly();
        });

        const $info = $(`
            <div class="stpd-preset-entry-info">
                <div class="stpd-preset-entry-head">
                    <strong>${$('<div>').text(entry.name).html()}</strong>
                    <small style="opacity:0.7;">[${$('<div>').text(entry.role).html()} · ${entry.content.length}字]</small>
                    ${conflictBadge}
                </div>
                <div class="stpd-preset-entry-snippet">${$('<div>').text(previewSnippet).html()}${entry.content.length > 75 ? '...' : ''}</div>
            </div>
        `);
        $info.on('click', () => {
            $cb.prop('checked', !$cb.prop('checked')).trigger('change');
        });

        $row.append($cb, $info);
        $list.append($row);
    });
}


/**
 * [v0.9 新增] 刷新连接通道面板显隐与酒馆内置 Connection Profiles 下拉列表
 */
export function refreshConnectionSourceUi() {
    const settings = getSettings();
    const { saveSettingsDebounced } = SillyTavern.getContext();
    const src = settings.connectionSource || 'custom_gateway';

    $('#stpd_conn_source').val(src);
    $('#stpd_conn_gateway_box').toggleClass('stpd-hidden', src !== 'custom_gateway');
    $('#stpd_conn_profile_box').toggleClass('stpd-hidden', src !== 'st_profile');
    $('#stpd_conn_main_hint').toggleClass('stpd-hidden', src !== 'st_main');
    $('#stpd_stream_wrap').toggleClass('stpd-hidden', src === 'st_main');

    if (src === 'st_profile') {
        const cmReady = isConnectionManagerAvailable();
        const profiles = listStConnectionProfiles();
        const $sel = $('#stpd_profile_select');
        const $warn = $('#stpd_profile_warn');

        if (!cmReady) {
            $warn.text('⚠️ 当前酒馆未检测到 ConnectionManagerRequestService（请确认酒馆版本 >= 1.12.14 且未禁用内置 Connection Profiles 扩展）。').removeClass('stpd-hidden');
        } else if (!profiles.length) {
            $warn.text('💡 你还没有在酒馆顶栏「API 连接（插头图标）-> 连接配置文件」里创建过配置档；创建保存后点右侧「刷新配置档」即可在此直接选用。').removeClass('stpd-hidden');
        } else {
            $warn.addClass('stpd-hidden');
        }

        $sel.empty().append('<option value="">-- 请选择酒馆内置 Connection Profile --</option>');
        for (const p of profiles) {
            const detail = [p.api, p.model].filter(Boolean).join(' · ');
            const label = detail ? `${p.name} (${detail})` : p.name;
            $sel.append($('<option></option>').val(p.id).attr('data-name', p.name).text(label));
        }

        const matched = resolveTargetConnectionProfile(
            settings.connectionProfileId,
            settings.connectionProfileName,
            profiles,
        );
        if (matched) {
            $sel.val(matched.id);
            if (settings.connectionProfileId !== matched.id || settings.connectionProfileName !== matched.name) {
                settings.connectionProfileId = matched.id;
                settings.connectionProfileName = matched.name;
                saveSettingsDebounced();
            }
        }
    }
}

export async function mountSettingsPanel() {
    const context = SillyTavern.getContext();
    const { saveSettingsDebounced, renderExtensionTemplateAsync } = context;
    const settings = getSettings();
    const folder = resolveExtensionFolder(import.meta.url);

    let html = '';
    try {
        if (typeof renderExtensionTemplateAsync === 'function') {
            html = await renderExtensionTemplateAsync(folder, 'settings', {});
        }
    } catch (err) {
        console.warn('[AIActor] renderExtensionTemplateAsync 回退至本地 fetch:', err);
    }

    if (!html) {
        const raw = await (await fetch(new URL('../settings.html', import.meta.url))).text();
        html = SillyTavern.libs?.DOMPurify ? SillyTavern.libs.DOMPurify.sanitize(raw) : raw;
    }

    $('#extensions_settings2').append(html);

    $('#stpd_enabled').prop('checked', settings.enabled);
    $('#stpd_theater_mode').prop('checked', settings.theaterMode);
    $('#stpd_theater_font').val(settings.theaterFontStyle || 'serif');
    $('#stpd_show_inline_mono').prop('checked', settings.showInlineMonologue);
    $('#stpd_show_hud').prop('checked', settings.showFloatingHud);

    $('#stpd_theater_mode').on('change', function () {
        settings.theaterMode = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        applyTheaterBodyClass();
        renderTheaterTranscript({}, true);
        updateTheaterChrome('idle', '待命');
    });
    $('#stpd_theater_font').on('change', function () {
        settings.theaterFontStyle = String($(this).val() || 'serif');
        saveSettingsDebounced();
        applyTheaterBodyClass();
    });
    $('#stpd_show_inline_mono').on('change', function () {
        settings.showInlineMonologue = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        renderTheaterTranscript({}, false);
    });
    $('#stpd_conn_source').val(settings.connectionSource || 'custom_gateway');
    $('#stpd_profile_max_tokens').val(settings.profileMaxTokens || 1400);
    $('#stpd_api_url').val(settings.apiBaseUrl);
    $('#stpd_api_key').val(settings.apiKey);
    $('#stpd_model').val(settings.model);
    $('#stpd_enable_stream').prop('checked', settings.enableStreaming);
    $('#stpd_timeout_sec').val(settings.firstByteTimeoutSec);
    $('#stpd_max_retries').val(settings.maxRetries);

    $('#stpd_actor_identity').val(settings.actorIdentity);
    $('#stpd_companion_name').val(settings.companionName);
    $('#stpd_reply_length').val(settings.replyLengthTier);

    $('#stpd_clean_noise').prop('checked', settings.cleanChatNoise);
    $('#stpd_custom_regex').val(settings.customCleanRegex);
    $('#stpd_sync_persona').prop('checked', settings.syncStPersona);
    $('#stpd_sync_chat_summary').prop('checked', settings.syncChatSummary);
    $('#stpd_sync_char').prop('checked', settings.syncCharSummary);
    $('#stpd_peek_world').prop('checked', settings.peekWorldInfo);
    $('#stpd_backstage_notes').prop('checked', settings.enableBackstageNotes);
    $('#stpd_feed_canon').prop('checked', settings.feedCanonToMainModel);
    $('#stpd_stagnation_guard').prop('checked', settings.enableStagnationGuard);
    $('#stpd_max_notes').val(settings.maxImpressionNotes);

    $('#stpd_custom_persona').val(settings.customPersona);
    $('#stpd_director_style').val(settings.directorStyle);
    $('#stpd_auto_advance_stage').prop('checked', settings.autoAdvanceStage);
    $('#stpd_mode').val(settings.mode);
    $('#stpd_max_turns').val(settings.maxAutoTurns);
    $('#stpd_turn_delay').val(settings.turnDelayMs);
    $('#stpd_context_msgs').val(settings.maxContextMessages);
    $('#stpd_temperature').val(settings.temperature);
    $('#stpd_system_prompt').val(settings.directorSystemPrompt);
    $('#stpd_webhook_url').val(settings.webhookUrl);

    const bindField = (selector, key, parser = (v) => v) => {
        $(selector).on('input change', function () {
            const raw = $(this).attr('type') === 'checkbox' ? $(this).prop('checked') : $(this).val();
            settings[key] = parser(raw);
            saveSettingsDebounced();
            syncExtensionPromptInjection();
            renderQueueList();
            updateHudView(runtime.isAutoRunning ? 'running' : 'idle', $('#stpd_hud_status').text() || '待命');
        });
    };

    $('#stpd_enabled').on('change', function () { settings.enabled = Boolean($(this).prop('checked')); saveSettingsDebounced(); applyTheaterBodyClass(); });
    bindField('#stpd_show_hud', 'showFloatingHud', Boolean);
    bindField('#stpd_api_url', 'apiBaseUrl', String);
    bindField('#stpd_api_key', 'apiKey', String);
    bindField('#stpd_model', 'model', String);
    bindField('#stpd_enable_stream', 'enableStreaming', Boolean);
    bindField('#stpd_timeout_sec', 'firstByteTimeoutSec', (v) => Math.max(5, Math.min(300, Number(v) || 45)));
    bindField('#stpd_max_retries', 'maxRetries', (v) => Math.max(0, Math.min(5, Number(v) ?? 2)));

    bindField('#stpd_actor_identity', 'actorIdentity', String);
    bindField('#stpd_companion_name', 'companionName', String);
    bindField('#stpd_reply_length', 'replyLengthTier', String);

    bindField('#stpd_clean_noise', 'cleanChatNoise', Boolean);
    bindField('#stpd_custom_regex', 'customCleanRegex', String);
    bindField('#stpd_sync_persona', 'syncStPersona', Boolean);
    bindField('#stpd_sync_chat_summary', 'syncChatSummary', Boolean);
    bindField('#stpd_sync_char', 'syncCharSummary', Boolean);
    bindField('#stpd_peek_world', 'peekWorldInfo', Boolean);
    bindField('#stpd_backstage_notes', 'enableBackstageNotes', Boolean);
    bindField('#stpd_feed_canon', 'feedCanonToMainModel', Boolean);
    bindField('#stpd_stagnation_guard', 'enableStagnationGuard', Boolean);
    bindField('#stpd_max_notes', 'maxImpressionNotes', (v) => Math.max(3, Math.min(30, Number(v) || 10)));

    bindField('#stpd_custom_persona', 'customPersona', String);
    bindField('#stpd_director_style', 'directorStyle', String);
    bindField('#stpd_auto_advance_stage', 'autoAdvanceStage', Boolean);
    bindField('#stpd_mode', 'mode', String);
    bindField('#stpd_max_turns', 'maxAutoTurns', (v) => Math.max(1, Number(v) || 5));
    bindField('#stpd_turn_delay', 'turnDelayMs', (v) => Math.max(500, Number(v) || 1800));
    bindField('#stpd_context_msgs', 'maxContextMessages', (v) => Math.max(2, Number(v) || 14));
    bindField('#stpd_temperature', 'temperature', (v) => Number(v) ?? 0.78);
    bindField('#stpd_system_prompt', 'directorSystemPrompt', String);
    bindField('#stpd_webhook_url', 'webhookUrl', String);

    $('#stpd_style_preset').on('change', function () {
        const key = String($(this).val() || '');
        if (key && DIRECTOR_STYLE_PRESETS[key]) {
            settings.directorStyle = DIRECTOR_STYLE_PRESETS[key];
            $('#stpd_director_style').val(settings.directorStyle);
            saveSettingsDebounced();
            refreshPersonaBadgeOnly();
            toastr.info('已填入表演风味模板，你可自由修改', 'AI 角色玩家');
        }
        $(this).val('');
    });

    $('#stpd_toggle_key').on('click', () => {
        const $input = $('#stpd_api_key');
        $input.attr('type', $input.attr('type') === 'password' ? 'text' : 'password');
    });

    $('#stpd_model_select').on('change', function () {
        const picked = String($(this).val() || '');
        if (picked) {
            settings.model = picked;
            $('#stpd_model').val(picked);
            saveSettingsDebounced();
        }
    });

    $('#stpd_fetch_models').on('click', async () => {
        try {
            const models = await fetchGatewayModels();
            if (!models.length) {
                toastr.warning('接口返回成功，但未解析到模型列表', 'AI 角色玩家');
                return;
            }
            const $select = $('#stpd_model_select');
            $select.empty().append('<option value="">-- 点击选择拉取到的模型 --</option>');
            for (const id of models) {
                $select.append($('<option></option>').val(id).text(id));
            }
            $select.removeClass('stpd-hidden');
            toastr.success(`成功拉取 ${models.length} 个模型`, 'AI 角色玩家');
        } catch (err) {
            toastr.error(`拉取模型失败: ${err.message}`, 'AI 角色玩家');
        }
    });

    $('#stpd_conn_source').on('change', function () {
        settings.connectionSource = String($(this).val() || 'custom_gateway');
        saveSettingsDebounced();
        refreshConnectionSourceUi();
        refreshPersonaBadgeOnly();
    });

    $('#stpd_profile_select').on('change', function () {
        const pickedId = String($(this).val() || '');
        const pickedName = String($(this).find('option:selected').attr('data-name') || '');
        settings.connectionProfileId = pickedId;
        settings.connectionProfileName = pickedName;
        saveSettingsDebounced();
        refreshPersonaBadgeOnly();
    });

    $('#stpd_refresh_profiles').on('click', () => {
        refreshConnectionSourceUi();
        const count = listStConnectionProfiles().length;
        toastr.info(`已刷新酒馆连接配置档列表（共发现 ${count} 个配置档）`, 'AI 角色玩家');
    });

    bindField('#stpd_profile_max_tokens', 'profileMaxTokens', (v) => Math.max(256, Math.min(16384, Number(v) || 1400)));

    const runUnifiedConnectionTest = async () => {
        try {
            const reply = await testGatewayConnection();
            toastr.success(`连接成功！模型响应: ${String(reply).slice(0, 45)}`, 'AI 角色玩家');
        } catch (err) {
            toastr.error(`连接测试失败: ${err.message}`, 'AI 角色玩家');
        }
    };

    $('#stpd_test_api').on('click', runUnifiedConnectionTest);
    $('#stpd_test_profile').on('click', runUnifiedConnectionTest);
    $('#stpd_test_main_conn').on('click', runUnifiedConnectionTest);

    refreshConnectionSourceUi();

    $('#stpd_sync_now').on('click', () => syncStateToWebhook('manual'));

    // [v0.8 新增] 酒馆预设融合开关与导入事件绑定
    $('#stpd_enable_preset_prompts').prop('checked', settings.enablePresetPrompts);
    $('#stpd_use_preset_sampling').prop('checked', settings.usePresetSampling);
    $('#stpd_use_preset_max_tokens').prop('checked', settings.usePresetMaxTokens);
    $('#stpd_invert_preset_perspective').prop('checked', settings.invertPresetPerspective);

    bindField('#stpd_enable_preset_prompts', 'enablePresetPrompts', Boolean);
    bindField('#stpd_use_preset_sampling', 'usePresetSampling', Boolean);
    bindField('#stpd_use_preset_max_tokens', 'usePresetMaxTokens', Boolean);
    bindField('#stpd_invert_preset_perspective', 'invertPresetPerspective', Boolean);

    // 填充酒馆已安装预设列表（若可用）
    const stPresets = listAvailableSillyTavernPresets();
    if (stPresets.length) {
        const $pSel = $('#stpd_st_preset_select');
        $pSel.empty().append('<option value="">-- 或直接选择酒馆已保存的其他预设 --</option>');
        for (const pName of stPresets) {
            $pSel.append($('<option></option>').val(pName).text(pName));
        }
        $pSel.removeClass('stpd-hidden');
        $pSel.on('change', function () {
            const chosen = String($(this).val() || '');
            if (!chosen) return;
            try {
                settings.importedPresetData = readLiveSillyTavernPreset(chosen);
                settings.enablePresetPrompts = true;
                settings.usePresetSampling = true;
                $('#stpd_enable_preset_prompts').prop('checked', true);
                $('#stpd_use_preset_sampling').prop('checked', true);
                saveSettingsDebounced();
                renderPresetChecklistPanel();
                refreshPersonaBadgeOnly();
                toastr.success(`已读取并启用酒馆预设「${chosen}」`, 'AI 角色玩家');
            } catch (err) {
                toastr.error(err.message, 'AI 角色玩家');
            }
            $(this).val('');
        });
    }

    $('#stpd_read_live_preset').on('click', () => {
        try {
            const parsed = readLiveSillyTavernPreset();
            settings.importedPresetData = parsed;
            settings.enablePresetPrompts = true;
            settings.usePresetSampling = true;
            $('#stpd_enable_preset_prompts').prop('checked', true);
            $('#stpd_use_preset_sampling').prop('checked', true);
            saveSettingsDebounced();
            renderPresetChecklistPanel();
            refreshPersonaBadgeOnly();
            toastr.success(`成功读取「${parsed.name}」（提取 ${parsed.entries.length} 条文风/叙事块，已自动开启视角镜像反转）`, 'AI 角色玩家');
        } catch (err) {
            toastr.error(err.message, 'AI 角色玩家');
        }
    });

    $('#stpd_import_preset_btn').on('click', () => {
        $('#stpd_preset_file_input').trigger('click');
    });

    $('#stpd_preset_file_input').on('change', async function (ev) {
        const file = ev.target?.files?.[0];
        if (!file) return;
        try {
            const rawText = await file.text();
            const rawJson = JSON.parse(rawText);
            const cleanName = file.name.replace(/\.json$/i, '');
            const parsed = parseSillyTavernPreset(rawJson, cleanName);
            settings.importedPresetData = parsed;
            settings.enablePresetPrompts = true;
            settings.usePresetSampling = true;
            $('#stpd_enable_preset_prompts').prop('checked', true);
            $('#stpd_use_preset_sampling').prop('checked', true);
            saveSettingsDebounced();
            renderPresetChecklistPanel();
            refreshPersonaBadgeOnly();
            toastr.success(`成功导入本地预设「${cleanName}」（共 ${parsed.entries.length} 条有效条目）`, 'AI 角色玩家');
        } catch (err) {
            toastr.error(`解析预设 JSON 失败: ${err.message}`, 'AI 角色玩家');
        } finally {
            $(this).val('');
        }
    });

    $('#stpd_preset_select_safe').on('click', () => {
        if (!settings.importedPresetData?.entries) return;
        for (const e of settings.importedPresetData.entries) {
            e.enabled = !e.hasFormatConflict;
        }
        saveSettingsDebounced();
        renderPresetChecklistPanel();
    });

    $('#stpd_preset_select_none').on('click', () => {
        if (!settings.importedPresetData?.entries) return;
        for (const e of settings.importedPresetData.entries) {
            e.enabled = false;
        }
        saveSettingsDebounced();
        renderPresetChecklistPanel();
    });

    $('#stpd_preset_clear_btn').on('click', () => {
        settings.importedPresetData = null;
        settings.enablePresetPrompts = false;
        settings.usePresetSampling = false;
        $('#stpd_enable_preset_prompts').prop('checked', false);
        $('#stpd_use_preset_sampling').prop('checked', false);
        saveSettingsDebounced();
        renderPresetChecklistPanel();
        refreshPersonaBadgeOnly();
        toastr.info('已移除载入的酒馆预设', 'AI 角色玩家');
    });

    renderPresetChecklistPanel();

    $('#stpd_reset_prompt').on('click', () => {
        settings.directorSystemPrompt = DEFAULT_SYSTEM_PROMPT;
        $('#stpd_system_prompt').val(DEFAULT_SYSTEM_PROMPT);
        saveSettingsDebounced();
        toastr.info('已加载最新版第一视角角色演员系统提示词', 'AI 角色玩家');
    });
}

export function registerSlashCommands() {
    const context = SillyTavern.getContext();
    const Parser = context.SlashCommandParser;
    const Cmd = context.SlashCommand;
    if (!Parser || !Cmd || typeof Parser.addCommandObject !== 'function') return;

    try {
        Parser.addCommandObject(Cmd.fromProps({
            name: 'actor-play',
            aliases: ['plot-step'],
            helpString: '让插件 AI 角色演一轮（无目标时自由漫游，有心愿时自然推进）',
            callback: async () => {
                await executeDirectorStep();
                return '';
            },
        }));

        Parser.addCommandObject(Cmd.fromProps({
            name: 'actor-as',
            helpString: '切换插件角色进场身份：/actor-as user（托管主角）或 /actor-as 艾琳（作为独立同伴角色下场）',
            callback: async (_namedArgs, unnamedArgs) => {
                const arg = String(unnamedArgs || '').trim();
                const chatState = getChatState();
                if (!arg || arg.toLowerCase() === 'user') {
                    chatState.chatActorIdentity = 'user';
                    await saveChatStateImmediate();
                    updateHudView('idle', '已切为托管主角');
                    return 'user';
                }
                chatState.chatActorIdentity = 'companion';
                chatState.chatCompanionName = arg;
                await saveChatStateImmediate();
                updateHudView('idle', `同伴「${arg}」已就位`);
                return arg;
            },
        }));

        Parser.addCommandObject(Cmd.fromProps({
            name: 'plot-goal',
            helpString: '给角色设置一个当下心愿（留空则切回无目标自由漫游）',
            callback: async (_namedArgs, unnamedArgs) => {
                const text = String(unnamedArgs || '').trim();
                const chatState = getChatState();
                if (!text) {
                    chatState.milestones = [];
                    chatState.objective = '';
                    chatState.progress = 0;
                    chatState.goalReached = false;
                } else if (!chatState.milestones.length) {
                    chatState.milestones.push(createMilestoneItem(text, 0, false, '', ''));
                    chatState.activeMilestoneIndex = 0;
                } else {
                    chatState.milestones[chatState.activeMilestoneIndex].title = text;
                    chatState.milestones[chatState.activeMilestoneIndex].completed = false;
                }
                normalizeMilestoneState(chatState);
                syncExtensionPromptInjection();
                await saveChatStateImmediate();
                renderQueueList();
                updateHudView('idle', text ? '心愿已设定' : '🌿 自由漫游');
                return chatState.objective || '';
            },
        }));

        Parser.addCommandObject(Cmd.fromProps({
            name: 'plot-inspect',
            helpString: '预览插件 AI 角色当前主观视野看到的完整 Prompt 载荷',
            callback: async () => {
                await openPromptInspectorModal();
                return '';
            },
        }));
    } catch (err) {
        console.warn('[AIActor] 注册斜杠命令跳过:', err);
    }
}
