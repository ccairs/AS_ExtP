(function (global) {
    // UI 效果门面：统一封装动画调用入口，
    // 避免业务层直接依赖全局动画函数实现细节。
    function createUiEffects() {
        return {
            // 触发面板入场动画。
            // 当全局 animatePanelsIn 不可用时静默降级，保证流程不中断。
            animatePanelsIn() {
                if (typeof global.animatePanelsIn === 'function') {
                    global.animatePanelsIn();
                }
            }
        };
    }

    // 导出 UI 效果工厂到 shared 命名空间。
    global.AEShared = global.AEShared || {};
    global.AEShared.createUiEffects = createUiEffects;

    // 光带中心跟随指针在四边的投影，独立的裁剪层保留宿主外沿的拖动区域。
    global.AEShared.bindEdgeGlow = function (host, isActive) {
        var layer = document.createElement('div');
        layer.className = 'ae-edge-glow';
        layer.setAttribute('aria-hidden', 'true');
        var edges = ['top', 'bottom', 'left', 'right'].map(function (side) {
            var strip = document.createElement('span');
            strip.className = 'ae-edge-glow-' + side;
            layer.appendChild(strip);
            return strip;
        });
        host.appendChild(layer);
        var frame = null;
        var clientX, clientY;
        var visible = false;

        function hide() {
            if (frame !== null) global.cancelAnimationFrame(frame);
            frame = null;
            if (!visible) return;
            edges.forEach(function (strip) { strip.style.opacity = '0'; });
            visible = false;
        }
        function drawEdge(strip, distance, offset, horizontal) {
            var intensity = Math.max(0, 1 - Math.max(0, distance) / 200);
            strip.style.opacity = String(intensity);
            if (!intensity) return;
            var size = Math.round(60 + 160 * intensity);
            strip.style[horizontal ? 'width' : 'height'] = size + 'px';
            strip.style[horizontal ? 'left' : 'top'] = (offset - size / 2) + 'px';
        }
        function draw() {
            frame = null;
            if (global.AE_ExtP_LowPerfMode || (isActive && !isActive())) return hide();
            var r = host.getBoundingClientRect();
            if (!r.width || !r.height) return hide();
            var x = clientX - r.left;
            var y = clientY - r.top;
            drawEdge(edges[0], y, x, true);
            drawEdge(edges[1], r.height - y, x, true);
            drawEdge(edges[2], x, y, false);
            drawEdge(edges[3], r.width - x, y, false);
            visible = true;
        }
        function move(e) {
            if (global.AE_ExtP_LowPerfMode || (isActive && !isActive())) return hide();
            clientX = e.clientX;
            clientY = e.clientY;
            if (frame === null) frame = global.requestAnimationFrame(draw);
        }
        host.addEventListener('mousemove', move);
        host.addEventListener('mouseleave', hide);
        return {
            hide: hide,
            destroy: function () {
                hide();
                host.removeEventListener('mousemove', move);
                host.removeEventListener('mouseleave', hide);
                if (layer.parentNode) layer.parentNode.removeChild(layer);
            }
        };
    };

    // 每层依次为起始频率 Hz、时长 ms、峰值、起音偏移 ms、落点频率 Hz、波形。
    // 共用同一音频时钟，短滑音表示方向，分离的两次起音用于通知。
    var sounds = {
        tick:    [[1120, 29, 0.055, 0, 680]],
        select:  [[740, 52, 0.077, 0, 880], [1470, 28, 0.016]],
        tab:     [[440, 56, 0.074, 0, 600], [880, 53, 0.047, 24]],
        toggle:  [[580, 51, 0.079, 0, 790]],
        on:      [[515, 65, 0.084, 0, 820], [1100, 40, 0.026, 22]],
        off:     [[680, 65, 0.082, 0, 380], [380, 48, 0.035, 24]],
        open:    [[356, 105, 0.085, 0, 570], [764, 66, 0.03, 30, 855]],
        close:   [[530, 90, 0.084, 0, 326], [710, 52, 0.021, 0, 490]],
        enter:   [[390, 116, 0.09, 0, 585], [780, 105, 0.056, 49]],
        back:    [[588, 89, 0.078, 0, 440], [294, 109, 0.066, 37]],
        attach:  [[495, 55, 0.065], [743, 72, 0.085, 39, 790]],
        send:    [[400, 114, 0.11, 0, 940], [1050, 59, 0.035, 34, 1300]],
        stop:    [[428, 95, 0.107, 0, 247, 'triangle'], [246, 74, 0.048, 32]],
        soft:    [[555, 115, 0.108], [1110, 80, 0.023]],
        info:    [[665, 112, 0.095], [1330, 57, 0.018]],
        receive: [[830, 127, 0.115], [622, 189, 0.123, 94], [1244, 105, 0.023, 94]],
        success: [[523, 114, 0.108], [784, 156, 0.117, 77], [1568, 75, 0.018, 77]],
        done:    [[523, 189, 0.119], [659, 197, 0.108, 87], [784, 315, 0.133, 182],
                  [1568, 151, 0.022, 182], [785, 252, 0.031, 265]],
        warn:    [[740, 122, 0.13, 0, 703], [740, 151, 0.143, 132, 703]],
        error:   [[462, 124, 0.14, 0, 428, 'triangle'], [318, 178, 0.156, 106, 289, 'triangle']],
        danger:  [[330, 179, 0.16, 0, 312, 'triangle'], [233, 239, 0.17, 153, 208, 'triangle'],
                  [116, 215, 0.084, 153, 104]],
        slot:    [[800, 23, 0.059], [860, 23, 0.053, 27], [885, 24, 0.052, 61],
                  [910, 26, 0.059, 106], [760, 57, 0.091, 166]],
        cube:    [[1200, 25, 0.074], [300, 191, 0.108, 17, 900]],
        lock:    [[560, 130, 0.098, 0, 1080], [880, 97, 0.055, 72]],
        konami:  [523, 659, 784, 1047, 1319].map(function (hz, i) { return [hz, 110, 0.073, i * 140, hz, 'square']; }),
        nerv:    [880, 622, 880, 622].map(function (hz, i) { return [hz, 160, 0.102, i * 220, hz, 'sawtooth']; }),
        nervBass: [[110, 700, 0.14, 0, 55, 'sawtooth']]
    };

    var ctx = null;
    var limiter = null;
    var volume = null;
    var spin = null;
    var noiseBuffer = null;
    var charge = null;
    var pending = null;
    var timer = null;
    var lastPlayed = Object.create(null);

    function getVolume() {
        var v = global.__aeSoundVolume;
        return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
    }

    // 所有短音、导航风声和蓄力音都经过同一音量节点。静音后新声音使用独立的输出，
    // 已排程的尾音留在原来的静音节点上。
    function setSoundVolume(value) {
        global.__aeSoundVolume = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
        var level = getVolume();
        if (!level) {
            clearTimeout(timer);
            timer = pending = null;
            lastPlayed = Object.create(null);
            aeChargeStop();
            aeCubeSpinStop();
        }
        if (!volume) return;
        try {
            volume.gain.setTargetAtTime(level, ctx.currentTime, 0.004);
        } catch (_) {}
        if (!level) limiter = volume = null;
    }
    global.AEShared.setSoundVolume = setSoundVolume;

    function getContext() {
        if (!ctx || ctx.state === 'closed') {
            ctx = new (global.AudioContext || global.webkitAudioContext)();
            limiter = volume = spin = charge = noiseBuffer = null;
            lastPlayed = Object.create(null);
            ctx.onstatechange = function () {
                if (this === ctx && ctx.state === 'running' && pending && !timer) {
                    if (Date.now() - pending.at < 250) flush();
                    else pending = null;
                }
            };
        }
        if (ctx.state === 'suspended') {
            var resume = ctx.resume();
            if (resume) resume.catch(function () {});
        }
        return ctx;
    }

    function master() {
        if (limiter) return limiter;
        // 静态软限幅：正常幅度保持单位增益，叠加超过 0.4 的部分平滑压缩。
        var curve = new Float32Array(1025);
        for (var i = 0; i < curve.length; i++) {
            var x = 2 * i / (curve.length - 1) - 1;
            curve[i] = Math.abs(x) <= 0.4 ? x : Math.sign(x) * (0.4 + 0.3 * Math.tanh((Math.abs(x) - 0.4) / 0.3));
        }
        var shaper = ctx.createWaveShaper();
        shaper.curve = curve;
        volume = ctx.createGain();
        volume.gain.value = getVolume();
        shaper.connect(volume);
        volume.connect(ctx.destination);
        limiter = shaper;
        return limiter;
    }

    function playTone(base, tone) {
        var [hz, ms, peak, offset = 0, endHz = hz, wave = 'sine'] = tone;
        var start = base + offset / 1000;
        var dur = ms / 1000;
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = wave;
        osc.frequency.setValueAtTime(hz, start);
        if (endHz !== hz) osc.frequency.exponentialRampToValueAtTime(endHz, start + dur * 0.63);
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(peak, start + Math.min(0.006, dur * 0.07));
        gain.gain.exponentialRampToValueAtTime(peak * 0.012, start + dur * 0.89);
        gain.gain.linearRampToValueAtTime(0, start + dur);
        osc.connect(gain);
        gain.connect(master());
        osc.start(start);
        osc.stop(start + dur);
    }

    // 捕获阶段的控件反馈和业务层的结果共用一个短窗口。高优先级提示可覆盖低优先级反馈。
    var priorities = {
        tick: 0, tab: 1, select: 1, toggle: 1, on: 1, off: 1,
        slot: 3, enter: 3, back: 3, send: 3, stop: 3, cube: 3, lock: 3,
        success: 4, done: 5, receive: 6, warn: 7, error: 8, danger: 9, nerv: 10, konami: 10
    };
    function flush() {
        timer = null;
        if (!pending || ctx.state === 'suspended') return;
        var type = pending.type;
        var gap = pending.priority >= 4 ? 260 : (type === 'info' ? 180 : 48);
        pending = null;
        if (!getVolume() || ctx.state === 'closed' || Date.now() - lastPlayed[type] < gap) return;
        try {
            var start = ctx.currentTime;
            sounds[type].forEach(function (tone) { playTone(start, tone); });
            lastPlayed[type] = Date.now();
        } catch (_) {}
    }

    function aeBeep(type, reason) {
        try {
            if (!getVolume()) return;
            if (!Object.prototype.hasOwnProperty.call(sounds, type)) type = 'soft';
            // 手动停止和紧随其后的空闲回执合并，其他任务的完成提示独立保留。
            if (type === 'done' && reason === 'stop' &&
                    ((pending && pending.type === 'stop') || Date.now() - lastPlayed.stop < 500)) return;
            var audio = getContext();
            // 警报低音与高音是同一效果的两层。
            if (type === 'nervBass') {
                if (audio.state === 'running') playTone(audio.currentTime, sounds.nervBass[0]);
                return;
            }
            var priority = priorities[type] ?? 2;
            if (pending && pending.priority > priority && (timer || Date.now() - pending.at < 250)) return;
            pending = { type: type, priority: priority, at: Date.now() };
            if (!timer) timer = setTimeout(flush, 18);
        } catch (_) {}
    }

    global.aeBeep = aeBeep;
    global.aeSlotSpin = function () { aeBeep('slot'); };
    global.aeCubeOpen = function () { aeBeep('cube'); };
    global.aeCubeEnter = function () { aeBeep('lock'); };

    // 持续音源按音频时钟淡出并停止，不依赖后台面板的计时器。
    function stopLoop(loop) {
        if (!loop) return;
        try { loop.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.018); } catch (_) {}
        try { loop.source.stop(ctx.currentTime + 0.1); } catch (_) {}
    }

    function aeCubeSpinStart() {
        try {
            if (!getVolume()) return;
            getContext();
            if (spin) return;
            if (!noiseBuffer) {
                noiseBuffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
                var data = noiseBuffer.getChannelData(0);
                for (var i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
            }
            var source = ctx.createBufferSource();
            source.buffer = noiseBuffer;
            source.loop = true;
            var filter = ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 200;
            var gain = ctx.createGain();
            gain.gain.value = 0;
            source.connect(filter);
            filter.connect(gain);
            gain.connect(master());
            source.start();
            spin = { source: source, filter: filter, gain: gain };
        } catch (_) {}
    }

    function aeCubeSpinUpdate(speed) {
        if (!spin) return;
        try {
            var ratio = Math.max(0, Math.min(speed / 200, 1));
            var t = ctx.currentTime;
            spin.gain.gain.setTargetAtTime(ratio * 0.12, t, 0.06);
            spin.filter.frequency.setTargetAtTime(200 + ratio * 400, t, 0.06);
            spin.filter.Q.setTargetAtTime(1 - ratio * 0.4, t, 0.06);
        } catch (_) {}
    }

    function aeCubeSpinStop() {
        stopLoop(spin);
        spin = null;
    }
    global.aeCubeSpinStart = aeCubeSpinStart;
    global.aeCubeSpinUpdate = aeCubeSpinUpdate;
    global.aeCubeSpinStop = aeCubeSpinStop;

    function aeChargeStart() {
        try {
            if (!getVolume()) return;
            getContext();
            if (charge) return;
            var source = ctx.createOscillator();
            source.frequency.value = 260;
            var gain = ctx.createGain();
            gain.gain.value = 0;
            source.connect(gain);
            gain.connect(master());
            source.start();
            charge = { source: source, gain: gain };
        } catch (_) {}
    }

    function aeChargeUpdate(c) {
        if (!charge) return;
        try {
            var t = ctx.currentTime;
            charge.gain.gain.setTargetAtTime(c * c * 0.109, t, 0.04);
            charge.source.frequency.setTargetAtTime(260 + c * 320, t, 0.06);
        } catch (_) {}
    }

    function aeChargeStop() {
        stopLoop(charge);
        charge = null;
    }
    global.aeChargeStart = aeChargeStart;
    global.aeChargeUpdate = aeChargeUpdate;
    global.aeChargeStop = aeChargeStop;

    var tabs = '[role="tab"], [data-tab], [data-subtab], .ae-tab-btn, .preview-tab, .st-mp-chip';
    var rows = [
        '[role="option"]', '.session-menu-item', '.qb-item', '.qb-folder-row', '.ng-canvas-row',
        '.tree-recent-row', '.tree-file-row', '.tree-folder-row', '.assets-tree-row', '.shader-library-item',
        '.team-board-row', '.team-file-row', '.memory-link-tag', '.custom-theme-scheme-card'
    ].join(',');
    var clickable = [
        tabs, rows, 'button', 'a', 'input[type="button"]', 'input[type="submit"]', 'summary',
        '.btn', '[role="button"]', '[role="menuitem"]', '[role="switch"]', '[aria-expanded]', '[aria-pressed]',
        '.context-menu-item', '.ng-menu-item', '.qb-ctx-item', '.assets-context-item', '.provider-context-item',
        '.dspet-context-menu-item', '.provider-row-card', '.editor-section-title.collapsible', '.mgmt-status-clickable',
        '.memory-row-header', '.ae-agent-file-chip-close', '.ae-agent-path', '.ext-log-row', '.ae-api-cat-header',
        '.ng-result-prev', '.ng-result-next', '.assets-row-act', '.assets-path-copy', 'th.sortable',
        '.tree-block-icon.clean-icon', '.hud-all-clear'
    ].join(',');
    function disabled(el) {
        return el.disabled || el.closest(':disabled, [aria-disabled="true"], .disabled, .is-disabled, .ng-menu-disabled');
    }

    document.addEventListener('click', function (e) {
        var target = e.target;
        if (e.isTrusted === false || !target || !target.closest) return;
        // 下拉、抽屉和模块导航在实际生效的入口发声，拖动分隔条产生的 click 不参与。
        if (target.closest('textarea, select, [contenteditable="true"], .cs-btn, .drawer-toggle, .module-card, .cube-nav-arrow, #backToHomeBtn, #globalSoundVolumeIndicator')) return;
        var el = target.closest(clickable);
        if (!el || disabled(el) || (target.tagName === 'INPUT' && target !== el)) return;
        if (el.closest(tabs) === el) {
            if (el.closest('.active, .is-active, .qb-tab-active, [aria-selected="true"]') !== el) aeBeep('tab');
        } else if (el.tagName === 'SUMMARY') {
            aeBeep(el.parentNode && el.parentNode.open ? 'close' : 'open');
        } else if (el.classList.contains('ae-toast-close') || el.classList.contains('notice-close')) {
            aeBeep('close');
        } else if (el.getAttribute('aria-expanded') !== null) {
            aeBeep(el.getAttribute('aria-expanded') === 'true' ? 'close' : 'open');
        } else if (el.getAttribute('aria-pressed') !== null || el.getAttribute('aria-checked') !== null) {
            aeBeep(el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true' ? 'off' : 'on');
        } else if (el.classList.contains('ae-agent-file-chip-close')) {
            aeBeep('off');
        } else if (el.closest(rows) === el) {
            aeBeep('select');
        } else if (el.classList.contains('provider-row-card')) {
            aeBeep('open');
        } else {
            aeBeep('tick');
        }
    }, true);

    document.addEventListener('change', function (e) {
        var el = e.target;
        if (e.isTrusted === false || !el || !el.closest || disabled(el) || el.id === 'globalSoundVolume') return;
        if (el.tagName === 'SELECT') aeBeep('select');
        if (el.tagName !== 'INPUT') return;
        if (el.type === 'checkbox') aeBeep(el.checked ? 'on' : 'off');
        if ((el.type === 'radio' && el.checked) || el.type === 'range' || el.type === 'color') aeBeep('select');
    }, true);
})(window);
