(function (global) {
    'use strict';

    // 主题预设数据唯一源
    // main.js 和 agent/main.js 共同引用此对象，避免重复定义和色值不一致
    // 另含面板侧主题数据：可编辑核心色分组（THEME_VAR_GROUPS）与档位显示名（THEME_PRESET_LABELS）。
    // 派生键（rgb 三元组 / soft 变体）不存储：由 themeApplier.deriveThemeColors 从核心色计算，
    // 存量 customThemeColors 数据中的旧派生键优先级更高（applier 按 theme.X || 派生 兜底）。
    // 例外：borderRgb / dangerSoft 为存储键 —— 其值与对应核心色并非算法派生关系
    // （default 下 borderRgb=42,48,58 ≠ border #353a44 的 53,58,68；dangerSoft 源色 255,80,80 ≠ danger #ff8a8a）。
    var THEME_PRESETS = {
        default: {
            // --- 原有 15 个变量（色值不变）---
            appBg: '#1a1e24',
            surface1: '#1a1e24',
            surface2: 'rgba(24,30,36,0.7)',
            surface3: 'rgba(20,26,32,0.6)',
            border: '#353a44',
            textMain: '#f0f2f5',
            textMuted: '#7a8090',
            accent: '#fbbf24',
            inputBg: 'rgba(20,26,32,.6)',
            btnBg: '#2a3038',
            btnBorder: '#4a5058',
            btnText: '#c8ced8',
            btnHoverBg: '#353a44',

            // --- 主按钮（.btn.run：运行脚本/发送/生成/反馈）专用配色 ---
            // 暗金底 + 金描边 + 奶油字签名配色。
            // 之所以单列成键而不是写死在 CSS：custom 档要能跟着自定义 accent 走（不然白主题下
            // 还是金按钮），而「没改 accent」时又必须与默认档逐字一致。
            // 内置主题各自定义按钮配色，custom 改过 accent 时由 themeApplier.deriveRunColors 派生。
            runBg: '#6a4a20',
            runBorder: '#d4a844',
            runText: '#fef3c7',
            runHoverBg: '#7a5624',

            // --- 已存在于 :root CSS，现纳入主题切换 ---
            danger: '#ff8a8a',
            dangerSoft: 'rgba(255,80,80,.18)',
            signalGreen: '#4ade80',

            // --- 语义状态色扩展：各模块分散定义的同义色，
            //     danger/#ef4444/#f85149/#ff6b6b … 一共 35 个红、21 个橙、15 个绿。
            //     这里按「角色」归一：值取该族里出现最多的那支，多数站点换上去像素不变。
            //     各内置配色共用以下状态色。
            dangerVivid: '#ef4444',
            dangerDeep: '#991b1b',
            warningVivid: '#f0b429',
            link: '#58a6ff',
            reason: '#b388ff',
            drag: '#54a8b8',

            // --- 视觉代理高亮（亮蓝色，其它主题使用各自的强调色系）---
            visionProxy: '#3b82f6',

            // --- 全新变量 ---
            accent2: '#f97316',
            accentPurple: '#8f6dce',
            warning: '#fbbf24',

            // --- 管理面板/弹窗/Agent顶栏表面色（保持原硬编码值不变）---
            borderRgb: '42,48,58',
            surfacePanel: 'rgba(12,16,22,0.7)',
            surfaceBar: 'rgba(14,18,24,0.8)',
            surfaceTableWrap: 'rgba(10,14,20,0.6)',
            surfaceModal: 'rgba(20,24,32,0.96)',
            surfaceCard: '#0c1016',
            borderModal: 'rgba(255,255,255,0.08)',
            borderModalLight: 'rgba(255,255,255,0.06)',
            agentTopbarBg: 'linear-gradient(135deg, rgba(24,30,36,0.9), rgba(20,26,32,0.85))',
            agentTopbarHighlightBg: 'linear-gradient(135deg, rgba(28,34,42,0.9), rgba(22,28,36,0.85))',
            agentTopbarHighlightShadow: '0 0 0 1px rgba(84,168,184,0.5), 0 0 20px rgba(84,168,184,0.2)'
        },

        eva01: {
            appBg: '#101113', surface1: '#161719', surface2: '#1e2023', surface3: '#26282c',
            inputBg: '#131416', border: '#303236', borderRgb: '48,50,54',
            textMain: '#f3f4f6', textMuted: '#a3a7ae',
            btnBg: '#26282c', btnBorder: '#3b3e44', btnText: '#d4d7dd', btnHoverBg: '#36393f',
            runBg: '#e4e7ec', runBorder: '#eef1f5', runText: '#16171a', runHoverBg: '#ffffff',
            accent: '#c4cbd5', accent2: '#b2bccb', accentPurple: '#767e8d',
            danger: '#ea9191', dangerSoft: 'rgba(234,145,145,.15)',
            signalGreen: '#76c49a', warning: '#e2b780', visionProxy: '#8eb8e6',
            dangerVivid: '#ef4444', dangerDeep: '#991b1b', warningVivid: '#f0b429',
            link: '#58a6ff', reason: '#b388ff', drag: '#54a8b8',
            surfacePanel: 'rgba(30,32,35,0.7)', surfaceBar: 'rgba(22,23,25,0.8)',
            surfaceTableWrap: 'rgba(38,40,44,0.6)', surfaceModal: 'rgba(22,23,25,0.96)',
            surfaceCard: '#1a1c1f',
            borderModal: 'rgba(48,50,54,0.38)', borderModalLight: 'rgba(48,50,54,0.25)',
            agentTopbarBg: 'linear-gradient(135deg, rgba(22,23,25,0.9), rgba(30,32,35,0.85))',
            agentTopbarHighlightBg: 'linear-gradient(135deg, rgba(38,40,44,0.9), rgba(30,32,35,0.85))',
            agentTopbarHighlightShadow: '0 0 0 1px rgba(196,203,213,0.32), 0 0 12px rgba(196,203,213,0.09)'
        },

        eva02: {
            appBg: '#191817', surface1: '#24211f', surface2: '#292725', surface3: '#36312d',
            inputBg: '#151312', border: '#3b3733', borderRgb: '59,55,51',
            textMain: '#f6eee4', textMuted: '#bdb2a6',
            btnBg: '#201f1d', btnBorder: '#49433d', btnText: '#dbd3c8', btnHoverBg: '#39342f',
            runBg: '#ffa45f', runBorder: '#ffb476', runText: '#2a180c', runHoverBg: '#ffbb84',
            accent: '#f7ae76', accent2: '#e5c29b', accentPurple: '#a7724c',
            danger: '#ed958b', dangerSoft: 'rgba(237,149,139,.15)',
            signalGreen: '#9acb93', warning: '#f4bf72', visionProxy: '#80c6ce',
            dangerVivid: '#ef4444', dangerDeep: '#991b1b', warningVivid: '#f0b429',
            link: '#58a6ff', reason: '#b388ff', drag: '#54a8b8',
            surfacePanel: 'rgba(41,39,37,0.7)', surfaceBar: 'rgba(36,33,31,0.8)',
            surfaceTableWrap: 'rgba(54,49,45,0.6)', surfaceModal: 'rgba(36,33,31,0.96)',
            surfaceCard: '#252220',
            borderModal: 'rgba(59,55,51,0.38)', borderModalLight: 'rgba(59,55,51,0.25)',
            agentTopbarBg: 'linear-gradient(135deg, rgba(36,33,31,0.9), rgba(41,39,37,0.85))',
            agentTopbarHighlightBg: 'linear-gradient(135deg, rgba(54,49,45,0.9), rgba(41,39,37,0.85))',
            agentTopbarHighlightShadow: '0 0 0 1px rgba(247,174,118,0.32), 0 0 12px rgba(247,174,118,0.09)'
        },

        eva03: {
            appBg: '#191f29', surface1: '#141a24', surface2: '#222b39', surface3: '#2d3848',
            inputBg: '#111823', border: '#364254', borderRgb: '54,66,84',
            textMain: '#f1f5fc', textMuted: '#a9b8cc',
            btnBg: '#2c3747', btnBorder: '#405067', btnText: '#dce4f1', btnHoverBg: '#3b4a60',
            runBg: '#3d6ce3', runBorder: '#739bfb', runText: '#ffffff', runHoverBg: '#2f5ccc',
            accent: '#83b8ff', accent2: '#a0c8fb', accentPurple: '#5080c5',
            danger: '#ffa09f', dangerSoft: 'rgba(255,160,159,.15)',
            signalGreen: '#6ed7b9', warning: '#efc080', visionProxy: '#8cbaff',
            dangerVivid: '#ef4444', dangerDeep: '#991b1b', warningVivid: '#f0b429',
            link: '#58a6ff', reason: '#b388ff', drag: '#54a8b8',
            surfacePanel: 'rgba(34,43,57,0.7)', surfaceBar: 'rgba(20,26,36,0.8)',
            surfaceTableWrap: 'rgba(45,56,72,0.6)', surfaceModal: 'rgba(20,26,36,0.96)',
            surfaceCard: '#1f2733',
            borderModal: 'rgba(54,66,84,0.38)', borderModalLight: 'rgba(54,66,84,0.25)',
            agentTopbarBg: 'linear-gradient(135deg, rgba(20,26,36,0.9), rgba(34,43,57,0.85))',
            agentTopbarHighlightBg: 'linear-gradient(135deg, rgba(45,56,72,0.9), rgba(34,43,57,0.85))',
            agentTopbarHighlightShadow: '0 0 0 1px rgba(131,184,255,0.32), 0 0 12px rgba(131,184,255,0.09)'
        },

        eva04: {
            appBg: '#100f19', surface1: '#191827', surface2: '#211f32', surface3: '#2e2c41',
            inputBg: '#14131f', border: '#353147', borderRgb: '53,49,71',
            textMain: '#edeef8', textMuted: '#b3adc7',
            btnBg: '#2c2b3c', btnBorder: '#454259', btnText: '#d7d5e8', btnHoverBg: '#3d394f',
            runBg: '#74dbc2', runBorder: '#8ee7cf', runText: '#0b2824', runHoverBg: '#99ebd7',
            accent: '#81d8c5', accent2: '#b9adf6', accentPurple: '#8071bf',
            danger: '#f39baf', dangerSoft: 'rgba(243,155,175,.15)',
            signalGreen: '#7cdbb4', warning: '#f1c385', visionProxy: '#8fbdf5',
            dangerVivid: '#ef4444', dangerDeep: '#991b1b', warningVivid: '#f0b429',
            link: '#58a6ff', reason: '#b388ff', drag: '#54a8b8',
            surfacePanel: 'rgba(33,31,50,0.7)', surfaceBar: 'rgba(25,24,39,0.8)',
            surfaceTableWrap: 'rgba(46,44,65,0.6)', surfaceModal: 'rgba(25,24,39,0.96)',
            surfaceCard: '#1c1b2a',
            borderModal: 'rgba(53,49,71,0.38)', borderModalLight: 'rgba(53,49,71,0.25)',
            agentTopbarBg: 'linear-gradient(135deg, rgba(25,24,39,0.9), rgba(33,31,50,0.85))',
            agentTopbarHighlightBg: 'linear-gradient(135deg, rgba(46,44,65,0.9), rgba(33,31,50,0.85))',
            agentTopbarHighlightShadow: '0 0 0 1px rgba(129,216,197,0.32), 0 0 12px rgba(129,216,197,0.09)'
        }
    };

    // 档位显示名（与 index.html 的 #globalThemePreset 下拉文案一致，由测试跨文件钉住）。
    // custom 不是 THEME_PRESETS 的成员——它是「自定义」编辑档/下拉项的显示名。
    // 取值为 getter：本文件在模块装载期求值，直接调 AEI18n.t 会让无 AEI18n 的裸沙箱装载即抛。
    var THEME_PRESET_LABELS = {
        get default() { return AEI18n.t('默认'); },
        get eva01() { return AEI18n.t('石墨'); },
        get eva02() { return AEI18n.t('暗房'); },
        get eva03() { return AEI18n.t('蓝图'); },
        get eva04() { return AEI18n.t('极光'); },
        get custom() { return AEI18n.t('自定义'); }
    };

    // 自定义主题面板可编辑的核心色分组（26 项 = 20 核心 + 6 语义状态色）——**唯一清单**：
    // main.js 用它构建调色面板；Agent 主题工具（panel_theme，随 panelTheme 一并接入）取同一份做入参白名单。
    // 只暴露核心色：rgb 三元组 / soft 变体由 themeApplier.deriveThemeColors 派生；
    // 低频表面色（surfaceCard/Panel/Bar/TableWrap/Modal）、弹窗边框、Agent 顶栏项不进清单。
    // title/label 是 getter：本文件在模块装载期求值，直接调 AEI18n.t 会让无 AEI18n 的裸沙箱装载即抛。
    var THEME_VAR_GROUPS = [
        { get title() { return AEI18n.t('背景色'); }, vars: [
            { key: 'appBg', get label() { return AEI18n.t('应用背景'); } },
            { key: 'surface1', get label() { return AEI18n.t('弹窗菜单底'); } },
            { key: 'surface2', get label() { return AEI18n.t('卡片容器底'); } },
            { key: 'surface3', get label() { return AEI18n.t('悬停控件底'); } },
            { key: 'inputBg', get label() { return AEI18n.t('输入框背景'); } }
        ] },
        { get title() { return AEI18n.t('边框'); }, vars: [
            { key: 'border', get label() { return AEI18n.t('结构边框'); } },
            { key: 'btnBorder', get label() { return AEI18n.t('控件边框'); } }
        ] },
        { get title() { return AEI18n.t('文字'); }, vars: [
            { key: 'textMain', get label() { return AEI18n.t('主文字'); } },
            { key: 'textMuted', get label() { return AEI18n.t('次要文字'); } }
        ] },
        { get title() { return AEI18n.t('强调色'); }, vars: [
            { key: 'accent', get label() { return AEI18n.t('聚焦/激活'); } },
            { key: 'accent2', get label() { return AEI18n.t('标题/Tab'); } },
            { key: 'accentPurple', get label() { return AEI18n.t('紫色点缀'); } }
        ] },
        { get title() { return AEI18n.t('按钮'); }, vars: [
            { key: 'btnBg', get label() { return AEI18n.t('按钮背景'); } },
            { key: 'btnText', get label() { return AEI18n.t('按钮文字'); } },
            { key: 'btnHoverBg', get label() { return AEI18n.t('悬停背景'); } }
        ] },
        { get title() { return AEI18n.t('状态色'); }, vars: [
            { key: 'danger', get label() { return AEI18n.t('危险'); } },
            { key: 'dangerVivid', get label() { return AEI18n.t('强错误红'); } },
            { key: 'dangerDeep', get label() { return AEI18n.t('深错误底'); } },
            { key: 'dangerSoft', get label() { return AEI18n.t('危险底色'); } },
            { key: 'warning', get label() { return AEI18n.t('警告'); } },
            { key: 'warningVivid', get label() { return AEI18n.t('强警告橙'); } },
            { key: 'signalGreen', get label() { return AEI18n.t('信号绿'); } },
            { key: 'link', get label() { return AEI18n.t('链接/信息'); } },
            { key: 'reason', get label() { return AEI18n.t('推理紫'); } },
            { key: 'drag', get label() { return AEI18n.t('拖拽高亮'); } },
            { key: 'visionProxy', get label() { return AEI18n.t('视觉代理高亮'); } }
        ] }
    ];

    var THEME_EDITABLE_KEYS = (function () {
        var keys = [];
        for (var i = 0; i < THEME_VAR_GROUPS.length; i++) {
            var vars = THEME_VAR_GROUPS[i].vars;
            for (var j = 0; j < vars.length; j++) keys.push(vars[j].key);
        }
        return keys;
    })();

    global.AE_THEME_PRESETS = THEME_PRESETS;
    global.AE_THEME_PRESET_LABELS = THEME_PRESET_LABELS;
    global.AE_THEME_VAR_GROUPS = THEME_VAR_GROUPS;
    global.AE_THEME_EDITABLE_KEYS = THEME_EDITABLE_KEYS;
})(window);
