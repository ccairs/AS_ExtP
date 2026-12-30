// Agent 状态条系统（showStatus/hideStatus + 共享 statusState）
// 从 app/main.js 拆出：
//   - 本文件拥有 statusState 单例（main.js 通过 AEAgentApp.statusBar.state 取同一引用）
//   - showStatus/hideStatus/clearStatusTimers/syncDebugOnlySettingsVisibility
//     保留 window 挂载（main.js / settings.js 存在裸全局调用）
(function (global) {
    var stateFactory = global.AEAgentApp && global.AEAgentApp.state;
    var statusState = (stateFactory && typeof stateFactory.createStatusState === 'function')
        ? stateFactory.createStatusState()
        : {
            hideTimer: null,
            stickyTimeoutTimer: null,
            currentStickyRequestId: 0,
            debugMode: false
        };

    // 统一清理状态条相关定时器，避免提示串台或旧请求超时误触发。
    function clearStatusTimers() {
        if (statusState.hideTimer) {
            clearTimeout(statusState.hideTimer);
            statusState.hideTimer = null;
        }
        if (statusState.stickyTimeoutTimer) {
            clearTimeout(statusState.stickyTimeoutTimer);
            statusState.stickyTimeoutTimer = null;
        }
        if (statusState.stackTimers) {
            Object.keys(statusState.stackTimers).forEach((k) => {
                clearTimeout(statusState.stackTimers[k]);
            });
            statusState.stackTimers = {};
        }
        if (statusState.stickyTimeoutByRequest) {
            Object.keys(statusState.stickyTimeoutByRequest).forEach((k) => {
                clearTimeout(statusState.stickyTimeoutByRequest[k]);
            });
            statusState.stickyTimeoutByRequest = {};
        }
    }

    let panel = null;
    let toggle = null;
    let autoOpen = true;
    let manualOpen = null;
    let source = '';
    let reading = false;

    // 手动操作只对当前消息生效。同一任务的进度更新保留展开状态。
    function syncFold(newMessage = false) {
        if (!panel) return;
        const next = panel.classList.contains('has-notice') ? 'notice'
            : panel.classList.contains('is-hint') ? 'hint'
            : panel.classList.contains('is-generating') ? 'busy' : '';
        if (newMessage || next !== source) manualOpen = null;
        if (!next || (newMessage && !panel.classList.contains('is-generating'))) reading = false;
        source = next;
        const open = !!source && !reading && (manualOpen === null ? autoOpen : manualOpen);
        panel.classList.toggle('is-auto-open', autoOpen);
        panel.classList.toggle('is-folded', !open && (!!source || !autoOpen));
        toggle.disabled = !source;
        const message = autoOpen && open && (source === 'notice' ? noticeSlot() : document.getElementById('status'));
        toggle.title = (message && message.title) || toggle.getAttribute('aria-label') || '';
        toggle.setAttribute('aria-expanded', String(open));
        panel.querySelector('.ae-agent-status-bubble').setAttribute('aria-hidden', String(!open));
    }

    function setAutoOpen(enabled) {
        const next = enabled !== false;
        if (next === autoOpen) return;
        autoOpen = next;
        syncFold(true);
    }

    function setReading(value) {
        if (reading === value) return;
        if (value && (!source || panel.classList.contains('is-folded'))) return;
        reading = value;
        syncFold();
    }

    // 两侧各按 100 单位计长。短而细的亮线在前，渐宽的半透明线向后叠出光尾。
    function bindOutline(svg) {
        if (!svg) return;
        const span = 22;
        const layers = 24;
        svg.style.setProperty('--trace-span', span + 'px');
        const paths = Array.from({ length: layers }, (_, index) => {
            const t = (index + 1) / layers;
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            const rear = span * t;
            const front = span * .46 * t * t;
            path.setAttribute('pathLength', '200');
            path.setAttribute('stroke-dasharray', `0 ${span - rear} ${rear - front} 120`);
            path.setAttribute('stroke-width', .14 + 1.44 * t);
            path.setAttribute('stroke-opacity', .006 + .6 * (1 - t) ** 2);
            svg.appendChild(path);
            return path;
        });
        function measure() {
            const w = svg.clientWidth;
            const h = svg.clientHeight;
            const edge = .5;
            const r = Math.min(14, w / 2, h / 2) - edge;
            if (r <= 0) return;
            const mid = w / 2;
            const bottom = h - edge;
            function half(side, sweep) {
                const corner = sweep ? side + r : side - r;
                const arc = `A${r} ${r} 0 0 ${sweep}`;
                return `M${mid} ${bottom} H${corner} ${arc} ${side} ${bottom - r} V${edge + r} ${arc} ${corner} ${edge} H${mid}`;
            }
            const d = half(edge, 1) + ' ' + half(w - edge, 0);
            paths.forEach(path => path.setAttribute('d', d));
        }
        if (global.ResizeObserver) new global.ResizeObserver(measure).observe(svg);
        else global.addEventListener('resize', measure);
        measure();
    }

    function bindFloating() {
        if (panel) return;
        toggle = document.getElementById('aeAgentStatusToggle');
        if (!toggle) return;
        panel = _currentStatusPanel();
        if (!panel) return;
        panel.classList.toggle('is-low-perf', !!global.AE_ExtP_LowPerfMode);
        toggle.addEventListener('click', () => {
            if (toggle.disabled) return;
            manualOpen = panel.classList.contains('is-folded');
            reading = false;
            syncFold();
        });
        syncFold();
        bindOutline(panel.querySelector('.ae-agent-status-outline'));
    }

    // 通知使用独立槽位，超时回调不清除引擎写入的执行状态。
    function noticeSlot() {
        return document.getElementById('aeAgentInlineStatus') || document.getElementById('status');
    }

    function hideStatus() {
        clearStatusTimers();
        const panel = _currentStatusPanel();
        if (panel) panel.classList.remove('has-notice');
        syncFold();
        const status = noticeSlot();
        if (!status) {
            return;
        }
        status.textContent = '';
        status.title = '';
        status.style.display = 'none';
        status.style.visibility = 'hidden';
        status.className = 'ae-agent-inline-status status-inline';
    }

    // 状态条的宿主面板。团队模式的 lane 也写这条
    // 单例（`AEAgentTeam.lanes.domFor` 的三个状态键都指向它），所以团队模式下这里取到的就是
    // 单例本身——保留这段按 lane 取的理由：lane 忙态动画（is-generating / is-highlight）本就
    // 打在这条栏上，而「当前 lane 才允许写」的闸门在 view.js（sharedStatus + isCurrentLane），
    // 不在这里重复一遍判据（两处判据必然漂移）。单 Agent 路径与改动前逐字同款。
    function _currentStatusPanel() {
        var laneId = '';
        try {
            if (global.AEEngine && typeof global.AEEngine.getCurrentLaneId === 'function') {
                laneId = global.AEEngine.getCurrentLaneId() || '';
            }
        } catch (_) { laneId = ''; }
        if (laneId) {
            var lanes = global.AEAgentTeam && global.AEAgentTeam.lanes;
            var dom = (lanes && typeof lanes.domFor === 'function') ? lanes.domFor(laneId) : null;
            var lanePanel = (dom && dom.statusPanelId) ? document.getElementById(dom.statusPanelId) : null;
            if (lanePanel) return lanePanel;
        }
        return document.getElementById('aeAgentStatusPanel');
    }

    function pulseStatusPanel() {
        const panel = _currentStatusPanel();
        if (!panel) {
            return;
        }
        const repeat = panel.classList.contains('has-notice') || panel.classList.contains('is-generating');
        panel.classList.add('has-notice');
        syncFold(true);
        panel.classList.remove('is-highlight');
        requestAnimationFrame(() => {
            if (repeat && !panel.classList.contains('is-folded')) {
                const outline = panel.querySelector('.ae-agent-status-outline');
                if (outline && outline.getAnimations) {
                    outline.getAnimations({ subtree: true }).forEach(animation => { animation.currentTime = 0; });
                }
            }
            panel.classList.add('is-highlight');
            setTimeout(() => {
                panel.classList.remove('is-highlight');
            }, 560);
        });
    }

    function resolveStatusTone(message, type) {
        if (type === 'success') {
            return 'status-tone-safe';
        }
        if (type === 'error') {
            const fatalPattern = /(致命|fatal|崩溃|不可恢复|critical|host桥接不可用|csinterface未定义)/i;
            return fatalPattern.test(String(message || '')) ? 'status-tone-fatal' : 'status-tone-warn';
        }
        return 'status-tone-safe';
    }

    function syncDebugOnlySettingsVisibility() {
        const rows = document.querySelectorAll('.debug-only-settings');
        rows.forEach((row) => {
            row.style.display = statusState.debugMode ? 'grid' : 'none';
        });
    }

    // 状态条的常规通知合并为每秒一次。警告与错误由共享音效按优先级合并。
    var _beepLastAt = 0;
    var BEEP_GAP_MS = 1000;

    function beepForStatus(type, tone) {
        if (typeof global.aeBeep !== 'function') return;
        if (type !== 'success' && type !== 'error' && type !== 'warn' && type !== 'info') return;
        const now = Date.now();
        if ((type === 'info' || type === 'success') && now - _beepLastAt < BEEP_GAP_MS) return;
        _beepLastAt = now;
        global.aeBeep(tone === 'status-tone-fatal' ? 'danger' : type);
    }

    // 显示状态提示；支持 sticky 模式并可按 debug 策略过滤 info
    function showStatus(message, type, options = {}) {
        const status = noticeSlot();
        if (!status) {
            return;
        }

        if (!statusState.debugMode && type === 'info' && (!options.showAnyway)) {
            return;
        }

        const sticky = !!options.sticky;
        const autoHideMs = Number.isFinite(options.autoHideMs) ? options.autoHideMs : 3500;
        const rawMessage = String(message || '');
        if (!rawMessage.trim()) return hideStatus();

        // 每次展示新状态前先清理旧计时器，避免旧 hideTimer 抢先把新消息隐藏。
        if (statusState.hideTimer) {
            clearTimeout(statusState.hideTimer);
            statusState.hideTimer = null;
        }
        // sticky 超时句柄同样在覆盖前清理——连续两条
        // sticky 时新句柄直接覆盖旧句柄，旧定时器丢失无法取消，悬挂到原定到期才释放
        if (statusState.stickyTimeoutTimer) {
            clearTimeout(statusState.stickyTimeoutTimer);
            statusState.stickyTimeoutTimer = null;
        }

        status.textContent = rawMessage.replace(/\s+/g, ' ').trim();
        status.title = rawMessage;
        const tone = resolveStatusTone(message, type);
        status.className = `ae-agent-inline-status status-inline ${type} ${tone}`;
        status.style.display = 'flex';
        status.style.visibility = 'visible';
        pulseStatusPanel();

        // 音效反馈：对齐共享 toast 的按类型播报；致命错误（fatal tone）升级为更重的 danger 音效
        beepForStatus(type, tone);

        if (sticky) {
            const requestId = (statusState.currentStickyRequestId || 0) + 1;
            statusState.currentStickyRequestId = requestId;
            if (Number.isFinite(options.stickyTimeoutMs) && options.stickyTimeoutMs > 0) {
                statusState.stickyTimeoutTimer = setTimeout(() => {
                    if (statusState.currentStickyRequestId !== requestId) {
                        return;
                    }
                    showStatus(AEI18n.t('请求超时（>{secs}秒）', { secs: Math.round(options.stickyTimeoutMs / 1000) }), 'error', { autoHideMs: 5000 });
                }, options.stickyTimeoutMs);
            }
            return requestId;
        }

        statusState.hideTimer = setTimeout(() => {
            hideStatus();
        }, autoHideMs);
        return 0;
    }

    global.showStatus = showStatus;
    global.hideStatus = hideStatus;
    global.clearStatusTimers = clearStatusTimers;
    global.syncDebugOnlySettingsVisibility = syncDebugOnlySettingsVisibility;
    global.AEAgentApp = global.AEAgentApp || {};
    global.AEAgentApp.statusBar = {
        state: statusState,
        bindFloating,
        setAutoOpen,
        syncFold,
        setReading,
        showStatus,
        hideStatus,
        clearStatusTimers,
        syncDebugOnlySettingsVisibility
    };
})(window);
