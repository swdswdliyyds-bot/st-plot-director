/**
 * AI Actor & Novel Theater v1.0.0 - 沉浸轻小说剧场主舞台引擎
 *
 * 设计要点：
 * 1. 无损接管整个 #sheld 主聊天区（原版 #chat 与 #form_sheld 保留在 DOM 中仅视觉折叠，100% 兼容酒馆底层脚本与扩展）
 * 2. 弱化传统 IM 聊天气泡，采用轻小说书页排版：对白自动高亮着色、动作斜体雅致衬托，角色发言与右侧「内心独白旁注」双栏优雅对照
 * 3. 集成手动插话/AI起草微调一体式输入舱、Swipe 左右换版本、重生成、撤回上一轮（保护开场白）、以及一键呼出原生魔棒扩展菜单与会话菜单
 */

import { ACTOR_TURN_EXTRA_KEY, REPLY_LENGTH_TIERS } from './constants.js';
import {
    runtime,
    getSettings,
    getChatState,
    isFreeRoamMode,
    resolveActiveActorIdentity,
    computeUndoDeleteCount,
    reconcileChatStateAfterDeletion,
    saveChatStateImmediate,
    saveChatStateDebounced,
    flushPendingChatStateSave,
} from './state.js';
import { syncExtensionPromptInjection } from './context.js';

let streamRafId = null;

function escapeHtmlBasic(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * [纯函数导出：便于单测] 轻小说文本格式化（当酒馆原生 messageFormatting 不可用或离线单测时的优雅排版回退，并为中英文对白引号包裹轻小说高亮标签）
 */
export function formatNovelBeatHtml(rawMes, { stripDetailsNoise = false } = {}) {
    let text = String(rawMes || '');
    if (!text.trim()) return '<span class="stpd-empty-mes">（无正文）</span>';

    // 剥离底层未渲染的 <think> 块避免污染小说版面
    text = text.replace(/<(?:think|thinking)(?:\s[^>]*)?>[\s\S]*?<\/(?:think|thinking)>/gi, '').trim();
    if (stripDetailsNoise) {
        text = text.replace(/<details(?:\s[^>]*)?>[\s\S]*?<\/details>/gi, '').trim();
    }

    // 若运行在真实酒馆环境且存在原生 messageFormatting，则优先复用酒馆管线（支持完整 Markdown、正则美化与 DOMPurify）
    if (typeof globalThis.SillyTavern !== 'undefined') {
        const ctx = SillyTavern.getContext?.();
        if (typeof ctx?.messageFormatting === 'function') {
            try {
                const formatted = ctx.messageFormatting(text, '', false, false, -1);
                if (formatted) return enhanceDialogueQuotesInHtml(formatted);
            } catch (_err) {
                // 回退轻量内置排版器
            }
        }
    }

    // 内置轻量安全轻小说排版器：转义 HTML -> 处理 *动作斜体* -> 处理段落换行 -> 高亮对白引号
    const escaped = escapeHtmlBasic(text)
        .replace(/\*([^*]+)\*/g, '<em class="stpd-novel-action">$1</em>');

    const paragraphs = escaped
        .split(/\n{2,}/)
        .map((p) => `<p>${p.replace(/\n/g, '<br/>')}</p>`)
        .join('');

    return enhanceDialogueQuotesInHtml(paragraphs);
}

/**
 * 在不破坏 HTML 标签属性的前提下，仅对文本节点中的中文引号 “...” 与「...」添加轻小说对白着色类
 */
export function enhanceDialogueQuotesInHtml(htmlString) {
    return String(htmlString || '').replace(/(<[^>]+>)|(“[^”]+”|「[^」]+」|『[^』]+』)/g, (match, tag, quote) => {
        if (tag) return tag;
        return `<span class="stpd-novel-quote">${quote}</span>`;
    });
}

/**
 * 切换剧场模式开关（无损控制 body.stpd-theater-active 类名）
 */
export function applyTheaterBodyClass() {
    if (typeof document === 'undefined') return;
    const settings = getSettings();
    const active = Boolean(settings.enabled && settings.theaterMode);

    document.body.classList.toggle('stpd-theater-active', active);
    $('#stpd-theater-stage').toggleClass('stpd-hidden', !active);
    $('#stpd-theater-restore-pill').toggleClass('stpd-hidden', !settings.enabled || active);

    // 启用全舞台剧场时隐藏旧版悬浮栏，避免双重渲染；退回原版视图时自动恢复旧版悬浮栏
    if (active) {
        $('#st-plot-director-hud').addClass('stpd-hidden');
        $('#stpd-theater-stage').attr('data-font', settings.theaterFontStyle || 'serif');
    } else if (settings.enabled && settings.showFloatingHud) {
        $('#st-plot-director-hud').removeClass('stpd-hidden');
    }
}

/**
 * 获取单条消息用于剧场展示的 HTML（优先尝试复用原版 #chat 已渲染好的 .mes_text 以保留酒馆正则脚本效果，回退 formatNovelBeatHtml）
 */
function resolveRenderedMessageHtml(msg, mesId) {
    if (typeof globalThis.jQuery === 'function') {
        const $nativeMesText = $(`#chat .mes[mesid="${mesId}"] .mes_text`);
        if ($nativeMesText.length) {
            const rawHtml = $nativeMesText.html();
            if (rawHtml && rawHtml.trim()) {
                return enhanceDialogueQuotesInHtml(rawHtml);
            }
        }
    }
    return formatNovelBeatHtml(msg?.mes || '');
}

/**
 * 构建单个轻小说剧场段落节点 (Novel Beat)
 */
function buildSingleBeatElement(msg, mesId, totalChatLen, callbacks) {
    const settings = getSettings();
    const context = SillyTavern.getContext();
    const isLast = mesId === totalChatLen - 1;
    const isUserSide = Boolean(msg.is_user);
    const actorMeta = msg?.extra?.[ACTOR_TURN_EXTRA_KEY] || null;

    const speakerName = msg.name
        || (isUserSide ? (context.name1 || '主角') : (context.name2 || '角色'));

    const isCompanionTurn = actorMeta?.identityMode === 'companion'
        || (isUserSide && msg.name && msg.name !== context.name1);

    const roleKind = !isUserSide ? 'npc' : (isCompanionTurn ? 'companion' : 'protagonist');
    const ornament = roleKind === 'npc' ? '◆' : (roleKind === 'companion' ? '✦' : '◇');
    const roleTag = roleKind === 'companion'
        ? '<span class="stpd-beat-tag is-companion">同伴</span>'
        : (actorMeta ? '<span class="stpd-beat-tag is-actor">AI扮演</span>' : '');

    // Swipe 多分支计数识别
    const swipesArr = Array.isArray(msg.swipes) ? msg.swipes : [];
    const swipeId = Number(msg.swipe_id) || 0;
    const showSwipeControls = isLast && !isUserSide && !msg.is_system;
    const swipeLabel = swipesArr.length > 1 ? `${swipeId + 1} / ${swipesArr.length}` : '换一版';

    const hasAside = Boolean(
        settings.showInlineMonologue
        && actorMeta
        && (actorMeta.innerMonologue || actorMeta.mood || actorMeta.impressionAdded),
    );

    const $beat = $(`<article class="stpd-beat is-${roleKind} ${hasAside ? 'has-aside' : ''}" data-mesid="${mesId}"></article>`);

    // 段落顶部名牌与悬浮操作栏
    const $head = $(`
        <header class="stpd-beat-header">
            <div class="stpd-beat-speaker">
                <span class="stpd-beat-ornament">${ornament}</span>
                <span class="stpd-beat-name">${escapeHtmlBasic(speakerName)}</span>
                ${roleTag}
                <span class="stpd-beat-floor">#${mesId}</span>
            </div>
            <div class="stpd-beat-tools"></div>
        </header>
    `);

    const $tools = $head.find('.stpd-beat-tools');

    if (showSwipeControls) {
        const $swipeLeft = $('<button type="button" class="stpd-icon-btn" title="上一版回复 (Swipe Left)"><i class="fa-solid fa-chevron-left"></i></button>');
        const $swipeInfo = $(`<span class="stpd-swipe-count">${escapeHtmlBasic(swipeLabel)}</span>`);
        const $swipeRight = $('<button type="button" class="stpd-icon-btn" title="重刷换一版回复 (Swipe Right)"><i class="fa-solid fa-chevron-right"></i></button>');

        $swipeLeft.on('click', () => triggerNativeSwipe('left'));
        $swipeRight.on('click', () => triggerNativeSwipe('right'));
        $tools.append($swipeLeft, $swipeInfo, $swipeRight);
    }

    const $editBtn = $('<button type="button" class="stpd-icon-btn" title="编辑此段正文"><i class="fa-solid fa-pen"></i></button>');
    $editBtn.on('click', () => openInlineBeatEditor($beat, msg, mesId));
    $tools.append($editBtn);

    if (mesId > 0) {
        const $delBtn = $('<button type="button" class="stpd-icon-btn" title="删除此楼"><i class="fa-solid fa-trash-can"></i></button>');
        $delBtn.on('click', () => deleteSpecificMessage(mesId, callbacks));
        $tools.append($delBtn);
    }

    // 主体双栏容器（左侧轻小说正文 + 右侧可选角色内心独白对照栏）
    const $grid = $('<div class="stpd-beat-grid"></div>');
    const $prose = $('<div class="stpd-beat-prose"></div>').html(resolveRenderedMessageHtml(msg, mesId));
    $grid.append($prose);

    if (hasAside) {
        const moodHtml = actorMeta.mood
            ? `<span class="stpd-aside-mood">💭 ${escapeHtmlBasic(actorMeta.mood)}</span>`
            : '<span class="stpd-aside-mood">💭 内心独白</span>';
        const monoHtml = actorMeta.innerMonologue
            ? `<p class="stpd-aside-mono">“${escapeHtmlBasic(actorMeta.innerMonologue)}”</p>`
            : '';
        const impHtml = actorMeta.impressionAdded
            ? `<div class="stpd-aside-imp"><i class="fa-solid fa-feather-pointed"></i> 记下印象：${escapeHtmlBasic(actorMeta.impressionAdded)}</div>`
            : '';

        const $aside = $(`
            <aside class="stpd-monologue-aside">
                ${moodHtml}
                ${monoHtml}
                ${impHtml}
            </aside>
        `);
        $grid.append($aside);
    }

    $beat.append($head, $grid);
    return $beat;
}

/**
 * 段落原地编辑器
 */
function openInlineBeatEditor($beat, msg, mesId) {
    const $prose = $beat.find('.stpd-beat-prose');
    if ($prose.find('.stpd-inline-editor').length) return;

    const originalText = String(msg.mes || '');
    const $editorWrap = $(`
        <div class="stpd-inline-editor">
            <textarea class="text_pole" rows="5"></textarea>
            <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px;">
                <button type="button" class="stpd-btn stpd-edit-cancel">取消</button>
                <button type="button" class="stpd-btn stpd-btn-primary stpd-edit-save">保存修改</button>
            </div>
        </div>
    `);
    $editorWrap.find('textarea').val(originalText);
    $prose.empty().append($editorWrap);

    $editorWrap.find('.stpd-edit-cancel').on('click', () => {
        $prose.html(resolveRenderedMessageHtml(msg, mesId));
    });

    $editorWrap.find('.stpd-edit-save').on('click', async () => {
        const newVal = String($editorWrap.find('textarea').val() || '');
        msg.mes = newVal;
        if (Array.isArray(msg.swipes) && typeof msg.swipe_id === 'number' && msg.swipes[msg.swipe_id] !== undefined) {
            msg.swipes[msg.swipe_id] = newVal;
        }
        const ctx = SillyTavern.getContext();
        if (typeof ctx.updateMessageBlock === 'function') {
            ctx.updateMessageBlock(mesId, msg);
        }
        if (typeof ctx.saveChat === 'function') {
            await ctx.saveChat();
        }
        if (ctx.eventSource && ctx.event_types?.MESSAGE_EDITED) {
            await ctx.eventSource.emit(ctx.event_types.MESSAGE_EDITED, mesId);
        }
        $prose.html(resolveRenderedMessageHtml(msg, mesId));
    });
}

/**
 * 触发酒馆原生左右 Swipe 换回复
 */
export async function triggerNativeSwipe(direction = 'right') {
    const selector = direction === 'left'
        ? '#chat .mes.last_mes .swipe_left'
        : '#chat .mes.last_mes .swipe_right';
    const $btn = $(selector);
    if ($btn.length) {
        $btn.trigger('click');
        return;
    }
    const ctx = SillyTavern.getContext();
    if (direction === 'right' && typeof ctx.executeSlashCommandsWithOptions === 'function') {
        await ctx.executeSlashCommandsWithOptions('/swipe');
    }
}

/**
 * 触发酒馆原生重生成 (Regenerate)
 */
export async function triggerNativeRegenerate() {
    const $regenOpt = $('#option_regenerate');
    if ($regenOpt.length) {
        $regenOpt.trigger('click');
        return;
    }
    const ctx = SillyTavern.getContext();
    if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
        await ctx.executeSlashCommandsWithOptions('/regenerate');
    }
}

/**
 * 删除单条指定消息或撤回上一轮问答（保护 #0 开场白）
 */
async function deleteSpecificMessage(mesId, callbacks) {
    if (mesId <= 0) return;
    const ctx = SillyTavern.getContext();
    if (typeof ctx.deleteMessage === 'function') {
        await ctx.deleteMessage(mesId);
    } else if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
        await ctx.executeSlashCommandsWithOptions(`/delmode ${mesId}`);
    }
    renderTheaterTranscript(callbacks, false);
}

export async function undoLastExchange(callbacks) {
    const ctx = SillyTavern.getContext();
    const count = computeUndoDeleteCount(ctx.chat);
    if (count <= 0) {
        toastr.info('当前仅剩角色开场白，无法继续撤回', 'AI 角色剧场');
        return;
    }

    if (typeof ctx.deleteLastMessage === 'function') {
        for (let i = 0; i < count; i++) {
            await ctx.deleteLastMessage();
        }
    } else if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
        await ctx.executeSlashCommandsWithOptions(`/del ${count}`);
    }

    const chatState = getChatState();
    reconcileChatStateAfterDeletion(ctx.chat, chatState);
    syncExtensionPromptInjection();
    await saveChatStateImmediate();
    renderTheaterTranscript(callbacks, true);
    if (typeof callbacks?.onStateChanged === 'function') {
        callbacks.onStateChanged('已撤回上一轮');
    }
    toastr.info(`已撤回最近 ${count} 条消息并回退角色心理状态`, 'AI 角色剧场');
}

/**
 * 呼出酒馆原生『魔棒扩展菜单』或『左下角会话菜单』，并确保浮层定位在剧场底栏正上方可见区域
 */
export function toggleNativePopupMenu(menuType = 'wand', anchorEl = null) {
    const isWand = menuType === 'wand';
    const btnSel = isWand ? '#extensionsMenuButton' : '#options_button';
    const menuSel = isWand ? '#extensionsMenu' : '#options';

    const $nativeBtn = $(btnSel);
    const $menu = $(menuSel);

    if ($nativeBtn.length) {
        $nativeBtn.trigger('click');
    } else if ($menu.length) {
        $menu.toggle();
    }

    // 修正 Popper 定位，使其紧贴剧场对应按钮上方清晰弹出
    setTimeout(() => {
        if (!$menu.length || !$menu.is(':visible')) return;
        const rect = anchorEl?.getBoundingClientRect?.();
        $menu.css({
            position: 'fixed',
            zIndex: 3600,
            bottom: rect ? `${Math.max(72, window.innerHeight - rect.top + 8)}px` : '92px',
            left: rect ? `${Math.max(12, Math.min(window.innerWidth - 260, rect.left))}px` : '24px',
            top: 'auto',
            transform: 'none',
        });
    }, 15);
}

/**
 * 全量渲染轻小说剧场书页流
 */
export function renderTheaterTranscript(callbacks = {}, scrollToBottom = true) {
    const $scroll = $('#stpd_theater_scroll');
    if (!$scroll.length) return;

    const ctx = SillyTavern.getContext();
    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];

    const prevScrollTop = $scroll[0].scrollTop;
    const wasNearBottom = ($scroll[0].scrollHeight - $scroll[0].scrollTop - $scroll[0].clientHeight) < 120;

    $scroll.empty();

    if (!chatArr.length) {
        $scroll.append(`
            <div class="stpd-theater-empty">
                <i class="fa-solid fa-book-open-reader"></i>
                <p>剧幕尚未开启 — 请在顶栏选择一张角色卡，或直接点击下方「🎭 演一轮」开场</p>
            </div>
        `);
        return;
    }

    const $container = $('<div class="stpd-novel-page"></div>');
    for (let i = 0; i < chatArr.length; i++) {
        const msg = chatArr[i];
        if (!msg || msg.is_system) continue;
        $container.append(buildSingleBeatElement(msg, i, chatArr.length, callbacks));
    }

    // 预留 AI 角色实时酝酿思绪的舞台幽灵预览位
    $container.append('<div id="stpd_theater_ghost" class="stpd-theater-ghost stpd-hidden"></div>');
    $scroll.append($container);

    if (scrollToBottom || wasNearBottom) {
        $scroll[0].scrollTop = $scroll[0].scrollHeight;
    } else {
        $scroll[0].scrollTop = prevScrollTop;
    }
}

/**
 * 主角色卡流式吐字时的高频增量刷新（60ms 节流仅更新最后一段正文，零闪烁）
 */
export function scheduleStreamingLastBeatUpdate() {
    if (streamRafId) return;
    streamRafId = setTimeout(() => {
        streamRafId = null;
        const $scroll = $('#stpd_theater_scroll');
        if (!$scroll.length) return;

        const ctx = SillyTavern.getContext();
        const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
        if (!chatArr.length) return;

        const lastIdx = chatArr.length - 1;
        const lastMsg = chatArr[lastIdx];
        if (!lastMsg || lastMsg.is_system) return;

        const wasNearBottom = ($scroll[0].scrollHeight - $scroll[0].scrollTop - $scroll[0].clientHeight) < 140;
        const $lastBeat = $scroll.find(`.stpd-beat[data-mesid="${lastIdx}"]`);
        if ($lastBeat.length) {
            $lastBeat.find('.stpd-beat-prose').html(resolveRenderedMessageHtml(lastMsg, lastIdx));
        } else {
            renderTheaterTranscript({}, true);
        }

        if (wasNearBottom) {
            $scroll[0].scrollTop = $scroll[0].scrollHeight;
        }
    }, 60);
}

/**
 * 在剧场底部实时展示插件 AI 角色正在酝酿的内心 OS 流
 */
export function updateTheaterGhostPreview(visible, titleText = '', thoughtStreamText = '') {
    const $ghost = $('#stpd_theater_ghost');
    if (!$ghost.length) return;

    if (!visible) {
        $ghost.empty().addClass('stpd-hidden');
        return;
    }

    $ghost.html(`
        <div class="stpd-ghost-title"><i class="fa-solid fa-feather-pointed fa-beat-fade"></i> ${escapeHtmlBasic(titleText)}</div>
        ${thoughtStreamText ? `<div class="stpd-ghost-stream">${escapeHtmlBasic(thoughtStreamText)}</div>` : ''}
    `).removeClass('stpd-hidden');

    const $scroll = $('#stpd_theater_scroll');
    if ($scroll.length) {
        $scroll[0].scrollTop = $scroll[0].scrollHeight;
    }
}

/**
 * 刷新剧场顶栏状态与底栏按钮显示
 */
export function updateTheaterChrome(statusKey = 'idle', statusLabel = '待命') {
    const $stage = $('#stpd-theater-stage');
    if (!$stage.length) return;

    const settings = getSettings();
    const chatState = getChatState();
    const ctx = SillyTavern.getContext();
    const charName = ctx.name2 || '未选择角色';
    const identity = resolveActiveActorIdentity(chatState, settings, ctx.name1 || 'User');
    const freeRoam = isFreeRoamMode(chatState);

    $stage.attr('data-font', settings.theaterFontStyle || 'serif');
    $('#stpd_th_scene_title').text(charName);

    const actorBadge = identity.identityMode === 'companion'
        ? `✦ 同伴·${identity.actorName}`
        : `◇ 主角·${identity.actorName}`;
    $('#stpd_th_actor_pill').text(actorBadge);

    if (chatState.currentMood) {
        $('#stpd_th_mood_pill').text(`💭 ${chatState.currentMood}`).removeClass('stpd-hidden');
    } else {
        $('#stpd_th_mood_pill').addClass('stpd-hidden');
    }

    const modeBadge = freeRoam
        ? '🌿 自由漫游'
        : (chatState.milestones.length > 1
            ? `🎯 心愿 ${chatState.activeMilestoneIndex + 1}/${chatState.milestones.length} (${chatState.progress}%)`
            : `🎯 心愿 (${chatState.progress}%)`);
    $('#stpd_th_stage_pill').text(modeBadge);

    $('#stpd_th_status_badge').attr('data-status', statusKey).text(statusLabel);
    $('#stpd_th_length_select').val(settings.replyLengthTier || 'novel');
    $('#stpd_th_goal_input').val(chatState.objective || '');
    $('#stpd_th_inline_mono_toggle').toggleClass('stpd-btn-active', Boolean(settings.showInlineMonologue));

    const isBusy = runtime.isAutoRunning || runtime.isStepBusy;
    $('#stpd_th_btn_auto').toggleClass('stpd-hidden', isBusy);
    $('#stpd_th_btn_stop').toggleClass('stpd-hidden', !isBusy);
}

/**
 * 挂载完整轻小说剧场主舞台与恢复胶囊按钮
 */
export function mountTheaterStage(callbacks) {
    if ($('#stpd-theater-stage').length) return;

    const stageHtml = `
        <section id="stpd-theater-stage" data-font="serif">
            <!-- 1. 剧场顶部导航与心愿/状态栏 -->
            <header class="stpd-th-topbar">
                <div class="stpd-th-brand">
                    <i class="fa-solid fa-book-open"></i>
                    <strong id="stpd_th_scene_title">轻小说剧场</strong>
                    <span class="stpd-stage-pill" id="stpd_th_actor_pill">◇ 主角</span>
                    <span class="stpd-persona-tag stpd-hidden" id="stpd_th_mood_pill">💭 平静</span>
                    <span class="stpd-persona-tag" id="stpd_th_stage_pill">🌿 自由漫游</span>
                    <span class="stpd-badge" id="stpd_th_status_badge" data-status="idle">待命</span>
                </div>
                <div class="stpd-th-top-actions">
                    <select id="stpd_th_length_select" class="text_pole stpd-hud-mode-select" title="AI角色描写篇幅档位">
                        <option value="concise">简短口语</option>
                        <option value="novel">小说神态</option>
                        <option value="detailed">细腻长文</option>
                    </select>
                    <button type="button" class="stpd-btn stpd-btn-active" id="stpd_th_inline_mono_toggle" title="开关右侧『角色内心独白』对照旁注栏">
                        <i class="fa-solid fa-comment-Nodes fa-comments"></i> 内心对照
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_th_font_toggle" title="切换轻小说衬线宋体 / 现代无衬线体">
                        <i class="fa-solid fa-font"></i> 字体
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_th_drawer_toggle" title="展开身份人设、主观印象笔记与心愿单抽屉">
                        <i class="fa-solid fa-sliders"></i> 角色/印象/心愿
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_th_inspect_btn" title="预览角色当前主观视野看到的完整 Prompt">
                        <i class="fa-solid fa-magnifying-glass"></i> 视野
                    </button>
                    <button type="button" class="stpd-btn" id="stpd_th_exit_btn" title="一键无缝切回酒馆原版聊天界面">
                        <i class="fa-solid fa-arrow-right-arrow-left"></i> 原版视图
                    </button>
                </div>
            </header>

            <!-- 可折叠角色人设 / 印象笔记 / 心愿牵引抽屉挂载槽（与原抽屉数据共享） -->
            <div class="stpd-th-subbar stpd-hidden" id="stpd_th_subbar">
                <div class="stpd-goal-row">
                    <input id="stpd_th_goal_input" class="text_pole stpd-goal-input" type="text" placeholder="🌿 留空即按角色性格自由漫游开玩；输入念头（如：借机观察书架后的暗门）即可自然牵引走向..." />
                    <button type="button" class="stpd-btn" id="stpd_th_open_persona">身份/人设</button>
                    <button type="button" class="stpd-btn" id="stpd_th_open_notes">印象笔记</button>
                    <button type="button" class="stpd-btn" id="stpd_th_open_wishes">多步心愿单</button>
                </div>
                <div id="stpd_th_shared_drawers_host"></div>
            </div>

            <!-- 2. 中央轻小说书页阅读滚动舞台 -->
            <main class="stpd-th-scroll" id="stpd_theater_scroll"></main>

            <!-- 3. 底部一体式导演/手动插话/起草/原生菜单驾驶舱 -->
            <footer class="stpd-th-composer">
                <div class="stpd-th-quickbar">
                    <div class="stpd-th-quick-left">
                        <button type="button" class="stpd-btn" id="stpd_th_menu_options" title="呼出酒馆原生左下角会话菜单（新开聊天/管理存档/作者注释）">
                            <i class="fa-solid fa-bars"></i> 会话菜单
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_menu_wand" title="呼出酒馆原生魔棒扩展菜单（翻译/总结/其他扩展功能）">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> 魔棒菜单
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_swipe_prev" title="切换上一版角色回复 (Swipe Left)">
                            <i class="fa-solid fa-chevron-left"></i>
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_swipe_next" title="重刷换一版角色回复 (Swipe Right)">
                            重刷 <i class="fa-solid fa-chevron-right"></i>
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_regen" title="重新生成最后一条角色回复">
                            <i class="fa-solid fa-rotate-right"></i> 重生成
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_undo" title="撤回上一轮问答并同步回退角色情绪与印象笔记">
                            <i class="fa-solid fa-rotate-left"></i> 撤回上一轮
                        </button>
                    </div>
                    <div class="stpd-th-quick-right">
                        <button type="button" class="stpd-btn" id="stpd_th_btn_draft" title="让插件 AI 角色起草本轮台词填入下方输入框，供你微调后发送">
                            <i class="fa-solid fa-pen-nib"></i> AI起草
                        </button>
                        <button type="button" class="stpd-btn" id="stpd_th_btn_step" title="让插件 AI 角色直接演一轮并触发对方接戏">
                            <i class="fa-solid fa-masks-theater"></i> AI演一轮
                        </button>
                        <button type="button" class="stpd-btn stpd-btn-primary" id="stpd_th_btn_auto" title="让插件 AI 角色连续自动沉浸游玩飙戏">
                            <i class="fa-solid fa-play"></i> 自动开玩
                        </button>
                        <button type="button" class="stpd-btn stpd-btn-danger stpd-hidden" id="stpd_th_btn_stop" title="立即停止自动游玩与流式请求">
                            <i class="fa-solid fa-stop"></i> 停止
                        </button>
                    </div>
                </div>

                <div class="stpd-th-input-row">
                    <textarea id="stpd_theater_input" class="text_pole stpd-th-textarea" rows="2" placeholder="随时亲自打字插话，或点击上方『AI起草』让角色代笔后在此微调（Enter 发送，Shift+Enter 换行）..."></textarea>
                    <button type="button" class="stpd-btn stpd-btn-primary stpd-th-send-btn" id="stpd_th_btn_send" title="发送输入框中的内容">
                        <i class="fa-solid fa-paper-plane"></i> 发送
                    </button>
                </div>
            </footer>
        </section>

        <!-- 切回原版酒馆界面时的悬浮一键回剧场胶囊 -->
        <button type="button" id="stpd-theater-restore-pill" class="stpd-restore-pill stpd-hidden" title="切回沉浸轻小说剧场界面">
            <i class="fa-solid fa-book-open"></i> 进入轻小说剧场
        </button>
    `;

    const $sheld = $('#sheld');
    if ($sheld.length) {
        $sheld.prepend(stageHtml);
    } else {
        $('body').append(stageHtml);
    }

    // 绑定顶栏事件
    $('#stpd_th_length_select').on('change', function () {
        const tier = String($(this).val() || 'novel');
        const settings = getSettings();
        settings.replyLengthTier = REPLY_LENGTH_TIERS[tier] ? tier : 'novel';
        $('#stpd_reply_length, #stpd_hud_length_tier').val(settings.replyLengthTier);
        SillyTavern.getContext().saveSettingsDebounced();
    });

    $('#stpd_th_inline_mono_toggle').on('click', () => {
        const settings = getSettings();
        settings.showInlineMonologue = !settings.showInlineMonologue;
        $('#stpd_show_inline_mono').prop('checked', settings.showInlineMonologue);
        SillyTavern.getContext().saveSettingsDebounced();
        updateTheaterChrome('idle', $('#stpd_th_status_badge').text() || '待命');
        renderTheaterTranscript(callbacks, false);
    });

    $('#stpd_th_font_toggle').on('click', () => {
        const settings = getSettings();
        settings.theaterFontStyle = settings.theaterFontStyle === 'serif' ? 'sans' : 'serif';
        $('#stpd_theater_font').val(settings.theaterFontStyle);
        SillyTavern.getContext().saveSettingsDebounced();
        updateTheaterChrome('idle', $('#stpd_th_status_badge').text() || '待命');
        toastr.info(settings.theaterFontStyle === 'serif' ? '已切换为轻小说衬线书刻体' : '已切换为现代清爽无衬线体', 'AI 角色剧场');
    });

    $('#stpd_th_drawer_toggle').on('click', () => {
        const $sub = $('#stpd_th_subbar');
        const opening = $sub.hasClass('stpd-hidden');
        $sub.toggleClass('stpd-hidden', !opening);
        $('#stpd_th_drawer_toggle').toggleClass('stpd-btn-active', opening);
        if (opening) {
            // 将共享的人设/印象/心愿抽屉动态移入剧场副栏展示
            $('#stpd_th_shared_drawers_host').append(
                $('#stpd_hud_persona_drawer'),
                $('#stpd_hud_notes_drawer'),
                $('#stpd_hud_queue_drawer'),
            );
        }
    });

    const toggleSubDrawer = (targetSel) => {
        $('#stpd_th_subbar').removeClass('stpd-hidden');
        $('#stpd_th_shared_drawers_host').append(
            $('#stpd_hud_persona_drawer'),
            $('#stpd_hud_notes_drawer'),
            $('#stpd_hud_queue_drawer'),
        );
        const $t = $(targetSel);
        const willShow = $t.hasClass('stpd-hidden');
        $('#stpd_hud_persona_drawer, #stpd_hud_notes_drawer, #stpd_hud_queue_drawer').addClass('stpd-hidden');
        if (willShow) $t.removeClass('stpd-hidden');
    };

    $('#stpd_th_open_persona').on('click', () => toggleSubDrawer('#stpd_hud_persona_drawer'));
    $('#stpd_th_open_notes').on('click', () => {
        if (typeof callbacks?.renderNotes === 'function') callbacks.renderNotes();
        toggleSubDrawer('#stpd_hud_notes_drawer');
    });
    $('#stpd_th_open_wishes').on('click', () => {
        if (typeof callbacks?.renderQueue === 'function') callbacks.renderQueue();
        toggleSubDrawer('#stpd_hud_queue_drawer');
    });

    $('#stpd_th_goal_input').on('input', function () {
        const val = String($(this).val() || '');
        $('#stpd_hud_goal').val(val).trigger('input');
        updateTheaterChrome('idle', $('#stpd_th_status_badge').text() || '待命');
    });
    $('#stpd_th_goal_input').on('blur', () => flushPendingChatStateSave());

    $('#stpd_th_inspect_btn').on('click', () => callbacks?.onInspect?.());

    const setTheaterEnabled = (flag) => {
        const settings = getSettings();
        settings.theaterMode = flag;
        $('#stpd_theater_mode').prop('checked', flag);
        SillyTavern.getContext().saveSettingsDebounced();
        if (!flag) {
            // 归还共享抽屉给原版悬浮栏
            $('#stpd_hud_body .stpd-goal-row').after(
                $('#stpd_hud_persona_drawer'),
                $('#stpd_hud_notes_drawer'),
                $('#stpd_hud_queue_drawer'),
            );
        }
        applyTheaterBodyClass();
        if (flag) {
            renderTheaterTranscript(callbacks, true);
            updateTheaterChrome('idle', '待命');
        }
    };

    $('#stpd_th_exit_btn').on('click', () => setTheaterEnabled(false));
    $('#stpd-theater-restore-pill').on('click', () => setTheaterEnabled(true));

    // 底部快捷栏与原生菜单桥接
    $('#stpd_th_menu_options').on('click', function () {
        toggleNativePopupMenu('options', this);
    });
    $('#stpd_th_menu_wand').on('click', function () {
        toggleNativePopupMenu('wand', this);
    });

    $('#stpd_th_swipe_prev').on('click', () => triggerNativeSwipe('left'));
    $('#stpd_th_swipe_next').on('click', () => triggerNativeSwipe('right'));
    $('#stpd_th_regen').on('click', () => triggerNativeRegenerate());
    $('#stpd_th_undo').on('click', () => undoLastExchange(callbacks));

    // AI 起草 / AI 演一轮 / 自动开玩 / 停止
    $('#stpd_th_btn_draft').on('click', () => callbacks?.onRunDraft?.());
    $('#stpd_th_btn_step').on('click', () => callbacks?.onRunStep?.());
    $('#stpd_th_btn_auto').on('click', () => callbacks?.onStartAuto?.());
    $('#stpd_th_btn_stop').on('click', () => callbacks?.onStop?.());

    // 手动/起草微调发送框（与原版 #send_textarea 双向联动）
    const submitTheaterComposer = async () => {
        const $inp = $('#stpd_theater_input');
        const text = String($inp.val() || '').trim();
        if (!text) return;

        $inp.val('');
        const ctx = SillyTavern.getContext();
        if (text.startsWith('/') && typeof ctx.executeSlashCommandsWithOptions === 'function') {
            await ctx.executeSlashCommandsWithOptions(text);
        } else if (ctx.chatInput && typeof ctx.chatInput.send === 'function') {
            await ctx.chatInput.send(text);
        } else {
            $('#send_textarea').val(text).trigger('input');
            $('#send_but').trigger('click');
        }
    };

    $('#stpd_th_btn_send').on('click', () => submitTheaterComposer());
    $('#stpd_theater_input').on('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            submitTheaterComposer();
        }
    });

    applyTheaterBodyClass();
    renderTheaterTranscript(callbacks, true);
    updateTheaterChrome('idle', '待命');
}
