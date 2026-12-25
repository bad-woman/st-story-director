export const EXT_KEY = 'st_story_director';
export const EXT_PROMPT_KEY = 'st_story_director_brief';
export const EXT_DISPLAY_NAME = 'Story Director';

export const ALLOWED_INTERCEPT_TYPES = new Set([
    '',
    'normal',
    'regenerate',
    'swipe',
    'group_chat',
]);

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    directorProfile: 'inherit',
    npcSandboxProfile: 'inherit',
    bookkeeperProfile: 'inherit',
    enableRole1Director: true,
    enableRole2Override: false,
    role2ModelOverride: '',
    role2RotateEvery: 0,
    role2ReasoningEffort: '',
    enableContextDetox: true,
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
    directorThinkingEffort: 'low',
    npcThinkingEffort: 'minimal',
    maxBriefChars: 2800,
    autoYieldSteppedThinking: true,
    autoYieldAmily2Detox: true,
    enableAsyncBookkeeper: true,
    bookkeeperBatchSize: 4,
    customFramingNote: '',
});

export const POSTURE_GUIDANCE = Object.freeze({
    conservative:
        '【派单策略·保守】优先选择 action="write_now"（0 个盲视角 NPC），让主笔一气呵成。仅当出现明显多方信息差、重大伏笔回收、或场外角色即将打破僵局时，才提名 1 个最关键的盲视角 NPC。',
    balanced:
        '【派单策略·均衡】日常抒情、亲密 1v1 或直觉已清晰的回合直接选 action="write_now"；当涉及多方对峙、暗线隐瞒、或需要未触发世界书/数据库因果联动时，按需提名 1-2 个掌握不同信息边界的盲视角 NPC。',
    active:
        '【派单策略·积极】凡是包含角色博弈、潜台词拉扯、群体互动或长线因果的实质场景，积极提名 1-3 个视角隔离的盲视角 NPC 贡献原始摩擦与意外反应；仅在极简过渡或纯抒情独白时选 action="write_now"。',
});
