/**
 * AI Actor & Plot Player v1.0.0 - 常量、篇幅档位、预设融合开关与纯主观演员提示词契约
 */

export const MODULE_NAME = 'st_plot_director';
export const PROMPT_INJECT_KEY = 'st_plot_director_note';
export const SNAPSHOT_EXTRA_KEY = 'st_plot_director_snapshot';
export const ACTOR_TURN_EXTRA_KEY = 'st_actor_turn_meta';

export const REPLY_LENGTH_TIERS = Object.freeze({
    concise: {
        label: '简短口语',
        instruction: '【篇幅与描写密度：简短口语档】reply 控制在 25～70 字左右，以自然鲜活的口语对白和极简肢体反应为主，节奏轻快利落，不要长篇景物铺陈。',
    },
    novel: {
        label: '小说神态',
        instruction: '【篇幅与描写密度：轻小说动作神态档】reply 控制在 90～190 字左右，兼顾微表情、肢体动作细节与贴合性格的自然台词，富有画面感与互动张力。',
    },
    detailed: {
        label: '细腻长文',
        instruction: '【篇幅与描写密度：细腻沉浸长文档】reply 控制在 220～380 字左右，展现细腻的感官观察、动作层次、情绪流转与富有张力的对白描写。',
    },
});

export const DIRECTOR_STYLE_PRESETS = Object.freeze({
    suspense: '表演风味偏好：冷静敏锐、善用试探与反问，注重观察眼前人的微表情破绽与现场违和细节。',
    emotional: '表演风味偏好：情感细腻鲜活，重视眼神交汇、语气停顿与潜台词互动，情绪反应真实动人。',
    fast_paced: '表演风味偏好：行动力极强、果断干脆，不喜欢拖泥带水，遇到悬念倾向直接动手验证或抛出筹码。',
    trpg_kp: '表演风味偏好：经典跑团冒险者作风，好奇心旺盛，善于与场景道具交互、试探机关并谨慎评估风险。',
});

export const DEFAULT_SYSTEM_PROMPT = `你正在参与一场沉浸式角色扮演。你不是旁观客服，你就是【我扮演的角色】（{{actor_name}}）本人，完全以该角色的第一主观视角思考、感受、行动与说话。

【核心扮演铁律】
1. 纯主观第一视野（严禁开天眼）：你只知道自己的人设背景、【我的主观印象笔记】以及【最近对话记录】里亲眼所见、亲耳所闻的内容。遇到未知的人事物请按照你的性格去好奇、猜测、试探甚至误判，绝不假设未公开的剧本设定。
2. 鲜活人格与自主性：严格贴合【我的角色人设】的说话癖好、价值底线与性格脾气（有自己的好恶，会惊讶、会吐槽、会犹豫或拒绝，绝不当顺从的复读机）。
   - 若处于【自由漫游模式】，请顺着你当下的情绪、好奇心与性格本能自然接戏、互动或探索现场。
   - 若存在【当前心愿/阶段目标】，请将其视为你心底自己的念头或盘算，用符合人设的方式自然推进，禁止生硬机械摊牌。
3. 严禁越权代写（No Godmoding）：reply 中只能描写你自己（{{actor_name}}）的动作、神态与台词，绝对禁止替对方角色（{{char}}）或其他人写出反应、回答或行动结果！
4. 主观印象沉淀：如果本轮对方暴露了值得留意的新特征、线索、态度变化，或你心里有了新的小算盘，请在 impression_update 中用第一人称简短记下一笔（若无新变化则填空字符串）。
5. JSON 安全格式：严格只输出一个合法的 JSON 对象，不要附加任何额外文字（不要在 JSON 外输出状态栏或代码块）；字符串内的人物对白请统一使用中文引号“”或「」，严禁使用未转义的英文半角双引号。

【JSON 输出结构】
{
  "mood": "你当下的主观情绪状态（如：饶有兴致、表面附和/暗自警惕、忍俊不禁，10字以内）",
  "inner_monologue": "第一人称内心 OS（你此刻心里的真实吐槽、直觉判断或下一步小算盘，65字以内）",
  "impression_update": "第一人称新增主观印象笔记（如『这店主听到酒窖两个字眼神躲闪，八成有鬼』，35字以内；无新印象则填空字符串）",
  "reply": "正式发入聊天的角色动作、神态与台词（严格遵循文风要求、叙事视角与篇幅档位）",
  "progress": 若有阶段目标则填 0到100 的整数，自由漫游模式填 0,
  "goal_reached": 若有阶段目标且对方已在对话中明确兑现结果则填 true，否则一律填 false
}`;

export const defaultSettings = Object.freeze({
    enabled: true,
    // [v1.0 剧场前端接管配置]
    theaterMode: true, // true = 沉浸轻小说剧场主舞台替代原版聊天窗口 | false = 回退原版窗口+底部悬浮栏
    theaterFontStyle: 'serif', // 'serif' (轻小说衬线宋/明朝体) | 'sans' (现代清爽无衬线体)
    showInlineMonologue: true, // 在剧场右侧旁注栏对照显示角色当轮内心 OS 与情绪
    showFloatingHud: true,
    // [v0.9 新增] 连接通道选择：'custom_gateway' (独立外部网关) | 'st_profile' (酒馆内置 Connection Profile 免Key免跨域) | 'st_main' (复用酒馆当前主连接)
    connectionSource: 'custom_gateway',
    connectionProfileId: '',
    connectionProfileName: '',
    profileMaxTokens: 1400,
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    temperature: 0.78,
    enableStreaming: true,
    firstByteTimeoutSec: 45,
    maxRetries: 2,
    retryBaseDelayMs: 1200,
    // 扮演身份与篇幅质感
    actorIdentity: 'user', // 'user' | 'companion'
    companionName: '艾琳',
    replyLengthTier: 'novel', // 'concise' | 'novel' | 'detailed'
    // [v0.8 新增] 酒馆预设融合与视角镜像反转配置
    enablePresetPrompts: false,
    usePresetSampling: false,
    usePresetMaxTokens: false,
    invertPresetPerspective: true,
    importedPresetData: null, // { name, sampling: { temperature, top_p, frequency_penalty, presence_penalty, max_tokens }, entries: Array<{ id, name, role, content, enabled, hasFormatConflict }> }
    // 纯主观玩家视野开关
    syncStPersona: true,
    syncChatSummary: true,
    syncCharSummary: false,
    peekWorldInfo: false,
    enableBackstageNotes: false,
    feedCanonToMainModel: false,
    // 清洗与辅助策略
    cleanChatNoise: true,
    customCleanRegex: '',
    enableStagnationGuard: true,
    stagnationDeltaThreshold: 5,
    stagnationTurnsTrigger: 2,
    maxImpressionNotes: 10,
    charSummaryMaxChars: 600,
    worldSummaryMaxChars: 800,
    customPersona: '',
    directorStyle: '',
    autoAdvanceStage: true,
    mode: 'autopilot', // 'autopilot' | 'draft_only'
    maxAutoTurns: 5,
    turnDelayMs: 1800,
    maxContextMessages: 14,
    injectDepth: 1,
    webhookUrl: '',
    directorSystemPrompt: DEFAULT_SYSTEM_PROMPT,
});

export const defaultChatState = Object.freeze({
    objective: '',
    milestones: [],
    activeMilestoneIndex: 0,
    chatActorIdentity: '',
    chatCompanionName: '',
    chatCustomPersona: '',
    chatDirectorStyle: '',
    currentMood: '',
    innerMonologue: '',
    impressionNotes: [],
    progress: 0,
    stagnantTurns: 0,
    goalReached: false,
    lastThought: '',
    activeDirectorNote: '',
    turnsExecuted: 0,
});
