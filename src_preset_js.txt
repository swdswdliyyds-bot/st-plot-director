/**
 * AI Actor & Plot Player v1.0.0 - 酒馆 Chat Completion 预设解析器、条目筛选与 {{char}}↔扮演角色 视角镜像反转引擎
 */

// 酒馆预设中仅充当结构槽位（无实质文风指令、或会破坏纯主观防剧透视野）的内置标识符
const STRUCTURAL_MARKER_IDS = new Set([
    'chatHistory',
    'worldInfoBefore',
    'worldInfoAfter',
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'dialogueExamples',
    'jailbreak', // 仅跳过空占位，非空自定义条目按内容判定；下方按 marker === true 为主判据
]);

// 检测条目是否强行要求输出 <details> 状态栏、XML 状态面板或代码块（默认取消勾选以防与角色 JSON 契约冲突，用户仍可手动勾选）
const FORMAT_CONFLICT_REGEX = /<details[\s>]|<summary[\s>]|状态栏|status\s*bar|```(?:status|json|xml)|输出格式[:：]/i;

function clampNum(val, fallback, min, max) {
    const n = Number(val);
    if (Number.isNaN(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * [纯函数导出] 解析酒馆 Chat Completion 预设对象（兼容本地 .json 预设文件与 SillyTavern.getContext().chatCompletionSettings）
 * - 自动优先采用 prompt_order 中 character_id === 100001（酒馆全局激活顺序表），回退 100000 或最长序列
 * - 自动提取 temperature/temp、top_p、frequency_penalty/freq_pen、presence_penalty/pres_pen、openai_max_tokens/max_tokens
 * - 自动识别并默认跳过空的 marker 结构占位块与状态栏格式冲突块
 */
export function parseSillyTavernPreset(rawPreset, presetName = '未命名酒馆预设') {
    if (!rawPreset || typeof rawPreset !== 'object') {
        throw new Error('无效的酒馆预设 JSON 结构');
    }

    const sampling = {
        temperature: clampNum(rawPreset.temperature ?? rawPreset.temp, 0.78, 0, 2),
        top_p: clampNum(rawPreset.top_p, 1, 0, 1),
        frequency_penalty: clampNum(rawPreset.frequency_penalty ?? rawPreset.freq_pen, 0, -2, 2),
        presence_penalty: clampNum(rawPreset.presence_penalty ?? rawPreset.pres_pen, 0, -2, 2),
        max_tokens: Math.max(0, Math.round(Number(rawPreset.openai_max_tokens ?? rawPreset.max_tokens) || 0)),
    };

    const promptsArr = Array.isArray(rawPreset.prompts) ? rawPreset.prompts : [];
    const promptMap = new Map();
    for (const p of promptsArr) {
        if (p && typeof p === 'object' && p.identifier) {
            promptMap.set(String(p.identifier), p);
        }
    }

    // 解析 prompt_order：酒馆约定 character_id 100001 为用户实际编辑生效的排序表，100000 为初始只读回退表
    let selectedOrder = null;
    if (Array.isArray(rawPreset.prompt_order) && rawPreset.prompt_order.length > 0) {
        const activeEntry = rawPreset.prompt_order.find((o) => Number(o?.character_id) === 100001)
            || rawPreset.prompt_order.find((o) => Number(o?.character_id) === 100000)
            || [...rawPreset.prompt_order].sort((a, b) => (b?.order?.length || 0) - (a?.order?.length || 0))[0];

        if (Array.isArray(activeEntry?.order)) {
            selectedOrder = activeEntry.order;
        }
    }

    const orderedRecords = [];
    const visitedIds = new Set();

    const pushPromptRecord = (pObj, orderEnabled) => {
        if (!pObj || typeof pObj !== 'object') return;
        const id = String(pObj.identifier || `entry_${orderedRecords.length}`);
        if (visitedIds.has(id)) return;
        visitedIds.add(id);

        // 跳过纯结构占位符 (marker: true) 或已知无文本结构槽位
        if (pObj.marker === true) return;
        if (STRUCTURAL_MARKER_IDS.has(id) && id !== 'jailbreak') return;

        const content = String(pObj.content || '').trim();
        if (!content) return;

        const name = String(pObj.name || id).trim();
        const role = String(pObj.role || 'system').toLowerCase();
        const rawEnabled = orderEnabled !== undefined
            ? Boolean(orderEnabled)
            : (pObj.enabled !== undefined ? Boolean(pObj.enabled) : true);

        const hasFormatConflict = FORMAT_CONFLICT_REGEX.test(name) || FORMAT_CONFLICT_REGEX.test(content);

        orderedRecords.push({
            id,
            name,
            role,
            content,
            // 若原预设开启了该条目，但检测到包含 <details> 状态栏等强格式块，则默认置为未勾选以防与角色内心OS JSON 冲突（界面给提示，用户可随时手动勾回）
            enabled: rawEnabled && !hasFormatConflict,
            originalEnabled: rawEnabled,
            hasFormatConflict,
        });
    };

    if (selectedOrder) {
        for (const ord of selectedOrder) {
            if (!ord || !ord.identifier) continue;
            const pObj = promptMap.get(String(ord.identifier));
            if (pObj) {
                pushPromptRecord(pObj, ord.enabled);
            }
        }
        // 把存在于 prompts[] 但未出现在 order 表里的自定义游离条目附在末尾（默认不勾选）
        for (const pObj of promptsArr) {
            pushPromptRecord(pObj, false);
        }
    } else {
        for (const pObj of promptsArr) {
            pushPromptRecord(pObj, pObj?.enabled);
        }
    }

    return {
        name: String(presetName || '未命名酒馆预设').trim(),
        importedAt: new Date().toISOString(),
        sampling,
        entries: orderedRecords,
    };
}

/**
 * [纯函数导出] 将面向 NPC ({{char}}) 编写的酒馆预设指令进行「双占位符无碰撞镜像反转」，使其适配扮演主角/同伴 ({{actor_name}}) 的视角
 *
 * 反转逻辑：
 * 1. 原预设中“你扮演的主体” {{char}} / <char>  ==> 替换为插件当前扮演的角色名 actorName
 * 2. 原预设中“禁止代写的互动对象” {{user}} / <user> ==> 替换为对面酒馆主角色卡名 opponentName
 * 3. 原预设中硬编码的中文/英文“禁止替玩家/用户说话” ==> 自动镜像修正为“禁止替对手角色（opponentName）说话”
 */
export function invertPresetRolePerspective(rawText, {
    actorName = '玩家角色',
    opponentName = '对方角色',
    enableInversion = true,
} = {}) {
    let text = String(rawText || '');
    if (!text.trim()) return '';

    if (!enableInversion) {
        return text
            .replace(/\{\{char\}\}|<char>/gi, opponentName)
            .replace(/\{\{user\}\}|<user>/gi, actorName);
    }

    const SENTINEL_ACTOR = '\u0000__STPD_ACTOR__\u0000';
    const SENTINEL_OPPONENT = '\u0000__STPD_OPPONENT__\u0000';

    // 第一步：将宏与硬编码防越权短语先替换为互不干扰的哨兵 Token（防止 actorName 本身含有 "user" 等字符引发二次误替换）
    text = text
        .replace(/\{\{char\}\}|<char>/gi, SENTINEL_ACTOR)
        .replace(/\{\{user\}\}|<user>/gi, SENTINEL_OPPONENT)
        .replace(
            /(禁止|不得|不要|切勿|严禁|不可|避免)(替|代|代替|描写|扮演|控制|决定|揣测|编造)(玩家|用户)(的)?/g,
            `$1$2${SENTINEL_OPPONENT}$4`,
        )
        .replace(
            /\b(never|do\s+not|don't|avoid)\s+(speak|act|write|decide|think|respond|roleplay)\s+(for|as)\s+(the\s+)?user\b/gi,
            `$1 $2 $3 ${SENTINEL_OPPONENT}`,
        );

    // 第二步：将哨兵 Token 还原为真实角色名
    return text
        .replaceAll(SENTINEL_ACTOR, actorName)
        .replaceAll(SENTINEL_OPPONENT, opponentName);
}

/**
 * [纯函数导出] 将当前已勾选的酒馆预设条目合成为演员视角文风与叙事规范块
 */
export function buildActivePresetPromptBlock(presetData, {
    actorName = '玩家角色',
    opponentName = '对方角色',
    invertPerspective = true,
} = {}) {
    if (!presetData || !Array.isArray(presetData.entries)) return '';

    const activeEntries = presetData.entries.filter((e) => e && e.enabled && String(e.content || '').trim());
    if (!activeEntries.length) return '';

    const blocks = activeEntries.map((entry) => {
        const adapted = invertPresetRolePerspective(entry.content, {
            actorName,
            opponentName,
            enableInversion: invertPerspective,
        }).trim();
        return `### [${entry.name}]\n${adapted}`;
    });

    return [
        `【已加载的酒馆预设文风与叙事规范（源自预设「${presetData.name}」${invertPerspective ? ' · 已自动完成第一主角视角镜像适配' : ''}）】`,
        '请在撰写 JSON 中的 `reply` 角色行动与台词时融合以下文风、质感与描写准则（注：最终返回格式仍须严格保持下方规定的唯一 JSON 对象，不要在 JSON 外输出额外标签）：',
        ...blocks,
    ].join('\n\n');
}

/**
 * 从酒馆运行时直接读取当前正在使用的 Chat Completion 预设（或按名称读取已保存的预设）
 */
export function readLiveSillyTavernPreset(specificPresetName = '') {
    const context = SillyTavern.getContext();
    const pm = typeof context.getPresetManager === 'function'
        ? (context.getPresetManager('openai') || context.getPresetManager())
        : null;

    if (specificPresetName && pm && typeof pm.getCompletionPresetByName === 'function') {
        const namedObj = pm.getCompletionPresetByName(specificPresetName);
        if (namedObj && typeof namedObj === 'object') {
            return parseSillyTavernPreset(namedObj, specificPresetName);
        }
    }

    const activeName = (pm && typeof pm.getSelectedPresetName === 'function' && pm.getSelectedPresetName())
        || '酒馆当前激活预设';

    const liveSettings = context.chatCompletionSettings;
    if (liveSettings && typeof liveSettings === 'object' && Array.isArray(liveSettings.prompts)) {
        return parseSillyTavernPreset(liveSettings, activeName);
    }

    if (pm && typeof pm.getCompletionPresetByName === 'function' && activeName) {
        const fallbackObj = pm.getCompletionPresetByName(activeName);
        if (fallbackObj && typeof fallbackObj === 'object') {
            return parseSillyTavernPreset(fallbackObj, activeName);
        }
    }

    throw new Error('未检测到酒馆 Chat Completion 预设数据（请确认酒馆当前连接类型支持聊天补全预设，或直接导入本地 .json 预设文件）');
}

/**
 * 获取酒馆当前已安装的所有 Chat Completion 预设名称列表（若 API 可用）
 */
export function listAvailableSillyTavernPresets() {
    try {
        const context = SillyTavern.getContext();
        const pm = typeof context.getPresetManager === 'function'
            ? (context.getPresetManager('openai') || context.getPresetManager())
            : null;
        if (!pm) return [];

        if (typeof pm.getPresetList === 'function') {
            const res = pm.getPresetList();
            if (Array.isArray(res?.preset_names)) return res.preset_names;
            if (res?.preset_names && typeof res.preset_names === 'object') return Object.keys(res.preset_names);
            if (Array.isArray(res)) return res;
        }
    } catch (_err) {
        // 忽略不同酒馆版本差异
    }
    return [];
}
