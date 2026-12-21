/**
 * AI Actor & Novel Theater (AI角色玩家·轻小说剧场 v1.0.0) - 入口与酒馆事件总线编排器
 */

import {
    runtime,
    getChatState,
    attachSnapshotToLastMessage,
    stampActorTurnOnMessage,
    reconcileChatStateAfterDeletion,
    saveChatStateImmediate,
    flushPendingChatStateSave,
    cancelPendingChatStateSave,
} from './src/state.js';
import { syncExtensionPromptInjection } from './src/context.js';
import {
    mountTheaterStage,
    applyTheaterBodyClass,
    renderTheaterTranscript,
    scheduleStreamingLastBeatUpdate,
} from './src/theater.js';
import {
    mountSettingsPanel,
    refreshConnectionSourceUi,
    mountFloatingHud,
    registerSlashCommands,
    renderQueueList,
    renderImpressionNotesDrawer,
    openPromptInspectorModal,
    executeDirectorStep,
    startAutoLoop,
    updateHudView,
    stopAutoLoop,
    onMainGenerationEnded,
} from './src/ui.js';

globalThis.stPlotDirectorInterceptor = async function (_chat, _contextSize, _abort, type) {
    if (type === 'quiet') return;
    syncExtensionPromptInjection();
};

if (typeof globalThis.jQuery === 'function' && typeof globalThis.SillyTavern !== 'undefined') {
    globalThis.jQuery(async () => {
        const context = SillyTavern.getContext();
        const { eventSource, event_types } = context;

        const theaterCallbacks = {
            onInspect: () => openPromptInspectorModal(),
            onRunDraft: () => executeDirectorStep(0, { forceDraftOverride: true }),
            onRunStep: () => executeDirectorStep(0, { forceDraftOverride: false }),
            onStartAuto: () => startAutoLoop(),
            onStop: () => stopAutoLoop('已手动停止'),
            renderNotes: () => renderImpressionNotesDrawer(),
            renderQueue: () => renderQueueList(),
            onStateChanged: (label) => updateHudView('idle', label || '待命'),
        };

        await mountSettingsPanel();
        mountFloatingHud();
        mountTheaterStage(theaterCallbacks);
        registerSlashCommands();
        syncExtensionPromptInjection();
        applyTheaterBodyClass();

        if (event_types.SETTINGS_LOADED) {
            eventSource.on(event_types.SETTINGS_LOADED, () => {
                refreshConnectionSourceUi();
                applyTheaterBodyClass();
            });
        }

        globalThis.addEventListener('beforeunload', () => {
            flushPendingChatStateSave();
        });

        eventSource.on(event_types.CHAT_CHANGED, () => {
            cancelPendingChatStateSave();
            runtime.pendingSnapshot = false;
            runtime.pendingActorTurnMeta = null;
            stopAutoLoop('待命');
            syncExtensionPromptInjection();
            renderImpressionNotesDrawer();
            renderQueueList();
            renderTheaterTranscript(theaterCallbacks, true);
            updateHudView('idle', '待命');
        });

        // 玩家或插件角色新消息入列：绑定内心独白元数据并立即刷新剧场书页
        if (event_types.MESSAGE_SENT) {
            eventSource.on(event_types.MESSAGE_SENT, () => {
                const curChat = SillyTavern.getContext().chat;
                if (runtime.pendingActorTurnMeta) {
                    stampActorTurnOnMessage(curChat, runtime.pendingActorTurnMeta);
                    runtime.pendingActorTurnMeta = null;
                }
                if (runtime.pendingSnapshot) {
                    attachSnapshotToLastMessage(curChat, getChatState());
                }
                renderTheaterTranscript(theaterCallbacks, true);
            });
        }

        if (event_types.USER_MESSAGE_RENDERED) {
            eventSource.on(event_types.USER_MESSAGE_RENDERED, () => {
                renderTheaterTranscript(theaterCallbacks, true);
            });
        }

        // 主角色卡流式吐字与渲染完毕同步到剧场书页
        if (event_types.STREAM_TOKEN_RECEIVED) {
            eventSource.on(event_types.STREAM_TOKEN_RECEIVED, () => {
                scheduleStreamingLastBeatUpdate();
            });
        }

        if (event_types.CHARACTER_MESSAGE_RENDERED) {
            eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
                renderTheaterTranscript(theaterCallbacks, true);
            });
        }

        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, () => {
                renderTheaterTranscript(theaterCallbacks, false);
            });
        }

        eventSource.on(event_types.GENERATION_ENDED, () => {
            renderTheaterTranscript(theaterCallbacks, true);
            onMainGenerationEnded();
        });

        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, () => {
                if (runtime.isAutoRunning || runtime.waitingForMainCharReply) {
                    stopAutoLoop('已随生成中断停止');
                }
                renderTheaterTranscript(theaterCallbacks, false);
            });
        }

        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, async () => {
                if (runtime.isAutoRunning || runtime.isStepBusy || runtime.waitingForMainCharReply) {
                    stopAutoLoop('因删楼已暂停');
                }
                const curCtx = SillyTavern.getContext();
                const chatState = getChatState();
                if (reconcileChatStateAfterDeletion(curCtx.chat, chatState)) {
                    syncExtensionPromptInjection();
                    await saveChatStateImmediate();
                    renderImpressionNotesDrawer();
                    renderQueueList();
                    updateHudView('idle', '角色情绪与印象已随删楼回退');
                }
                renderTheaterTranscript(theaterCallbacks, false);
            });
        }

        if (event_types.MESSAGE_SWIPED) {
            eventSource.on(event_types.MESSAGE_SWIPED, () => {
                if (runtime.isAutoRunning) {
                    stopAutoLoop('重刷分支已暂停自动游玩');
                }
                renderTheaterTranscript(theaterCallbacks, true);
            });
        }
    });
}
