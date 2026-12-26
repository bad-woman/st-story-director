export const EXT_KEY = 'st_story_director_fast_signal';
export const EXT_PROMPT_KEY = 'st_story_director_fast_signal_brief';
export const EXT_DISPLAY_NAME = '剧情导演助手 · 分席盲演';

export const ALLOWED_INTERCEPT_TYPES = new Set([
    '',
    'normal',
    'regenerate',
    'swipe',
    'group_chat',
]);

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    customApis: Object.freeze([]),
    directorProfile: 'inherit',
    directorModel: '',
    directorMode: 'always',
    npcSandboxProfile: 'inherit',
    npcModel: '',
    npcMode: 'always',
    npcRosterHint: '',
    bookkeeperProfile: 'inherit',
    bookkeeperModel: '',
    enableRole1Director: true,
    enableRole2Override: false,
    role2ModelOverride: '',
    role2RotateEvery: 0,
    role2ReasoningEffort: '',
    // Fast Signal: one compact, non-literary signal pass before the heavy writer.
    fastSignalMode: 'stage',
    fastSignalMaxContextChars: 1800,
    stagePlacement: 'auto',
    fastSignalMaxChars: 1200,
    fastSignalHardTimeoutMs: 6000,
    enableContextDetox: false,
    detoxKeepRecent: 4,
    detoxBatchStep: 5,
    protectWorldInfoDepth: true,
    reuseQvinkSummaries: true,
    enableCadenceTelemetry: true,
    cadenceWindow: 4,
    enableNpcSandbox: true,
    maxNpcAgents: 2,
    maxConcurrency: 2,
    delegationPosture: 'balanced',
    scanUntriggeredWorldInfo: true,
    reviewBeforeWrite: false,
    directorThinkingEffort: '',
    npcThinkingEffort: '',
    bookkeeperThinkingEffort: '',
    maxBriefChars: 2800,
    autoYieldSteppedThinking: true,
    autoYieldAmily2Detox: true,
    enableAsyncBookkeeper: false,
    bookkeeperBatchSize: 4,
    directCoreChatInject: false,
    hideRecommendationTip: false,
    customFramingNote: '',
});

export const POSTURE_GUIDANCE = Object.freeze({
    conservative:
        '【介入风格·省流保守】优先选择 action="write_now"（不额外模拟配角），让正文直接一气呵成。仅当出现明显多方信息差、关键伏笔回收、或场外配角即将打破僵局时，才提名 1 名最关键的配角独立反应。',
    balanced:
        '【介入风格·均衡推荐】日常抒情、亲密互动或走向已清晰的回合直接选 action="write_now"；当涉及多方对峙、暗线隐瞒、或需要补充未触发的世界书/数据因果时，按需提名 1-2 名掌握不同信息边界的配角独立反应。',
    active:
        '【介入风格·积极参与】凡是包含人物博弈、潜台词拉扯、多人互动或长线因果的实质场景，积极提名 1-3 名视角独立的配角提供各自真实反应与摩擦；仅在极简过渡或纯独白时选 action="write_now"。',
});
