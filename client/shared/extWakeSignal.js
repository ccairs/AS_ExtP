/**
 * extWakeSignal.js — 外接 MCP 的「面板已就绪」跨进程唤醒信号
 *
 * Bridge 在面板注册进 relay 时写信号文件；stdio MCP server 用 fs.watch 接收信号。
 * 文件内容只是时间戳，不是可信状态：接收方被唤醒后仍要经 /health 与 ext_registered 校验。
 * 信号写失败或监听失效时，接收方仍有兜底探测节奏。
 *
 * 位置固定在默认用户数据根下的 temp/ext-mcp/panel-ready.signal：stdio server 在面板
 * 打开前不知道用户自定义数据目录；APPDATA 缺失时回退 os.homedir()/AppData/Roaming。
 */

'use strict';

var fs = require('fs');
var os = require('os');
var path = require('path');

var SIGNAL_DIR_SEGMENTS = ['temp', 'ext-mcp'];
var SIGNAL_BASENAME = 'panel-ready.signal';
var DEFAULT_DEBOUNCE_MS = 100;
var DEFAULT_REARM_MS = 1000;
var MAX_REARM_MS = 30000;

function defaultSignalPath() {
    var appData = process.env.APPDATA || '';
    if (!appData) appData = path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join.apply(path,
        [appData, 'Adobe', 'CEP', 'extensions', 'AS_ExtP'].concat(SIGNAL_DIR_SEGMENTS, [SIGNAL_BASENAME]));
}

// 写时间戳只为了产生文件变更事件；返回值表示是否写成功，失败不抛。
function writePanelReady(signalPath) {
    var target = signalPath || defaultSignalPath();
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(Date.now()), 'utf8');
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * 监听信号目录，收到目标文件变更（防抖后）调用 onReady。
 * 返回 { close(), isWatching(), path }。目录缺失时自己创建；watcher 出错会按 1s 起、
 * 上限 30s 的退避重建；目录被删除或替换时主动关闭失效 watcher 再重建（Windows 上
 * 已删除目录的 fs.watch 不上报 error/close，仍持续发事件）。定时器与 watcher 都不
 * 阻止进程退出（persistent:false/unref）。
 */
function watchPanelReady(signalPath, onReady, opts) {
    opts = opts || {};
    var target = signalPath || defaultSignalPath();
    var dir = path.dirname(target);
    // Windows 上，监听 temp 的子目录会阻止迁移时重命名 temp。数据根在发布和撤销时保持原位。
    var root = path.dirname(path.dirname(dir));
    var recursive = process.platform === 'win32' && path.basename(root).toLowerCase() === 'as_extp' &&
        path.relative(root, target).toLowerCase() === SIGNAL_DIR_SEGMENTS.concat(SIGNAL_BASENAME).join(path.sep);
    if (recursive) dir = root;
    var base = path.relative(dir, target).toLowerCase();
    var debounceMs = (typeof opts.debounceMs === 'number') ? opts.debounceMs : DEFAULT_DEBOUNCE_MS;
    var rearmMs = (typeof opts.rearmMs === 'number') ? opts.rearmMs : DEFAULT_REARM_MS;
    var maxRearmMs = (typeof opts.maxRearmMs === 'number') ? opts.maxRearmMs : MAX_REARM_MS;
    var watchFn = opts.watch || fs.watch;
    var mkdirFn = opts.mkdir || function (d) { fs.mkdirSync(d, { recursive: true }); };
    var statDir = opts.statDir || function (d) { return fs.statSync(d); };
    var setTimer = opts.setTimeout || setTimeout;
    var clearTimer = opts.clearTimeout || clearTimeout;

    var watcher = null;
    var debounceTimer = null;
    var rearmTimer = null;
    var closed = false;
    var rearmAttempt = 0;

    function clearDebounce() {
        if (debounceTimer) { clearTimer(debounceTimer); debounceTimer = null; }
    }

    function closeWatcher() {
        var old = watcher;
        watcher = null;
        if (old) { try { old.close(); } catch (_) {} }
    }

    function dirIdentity() {
        try {
            var st = statDir(dir);
            return st ? (st.dev + ':' + st.ino + ':' + (st.birthtimeMs || 0)) : null;
        } catch (_) {
            return null;
        }
    }

    function fire() {
        if (closed) return;
        clearDebounce();
        debounceTimer = setTimer(function () {
            debounceTimer = null;
            if (closed) return;
            try { onReady(); } catch (_) {}
        }, debounceMs);
        if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
    }

    function scheduleRearm() {
        if (closed || rearmTimer) return;
        rearmAttempt++;
        var delay = Math.min(maxRearmMs, rearmMs * Math.pow(2, rearmAttempt - 1));
        rearmTimer = setTimer(function () {
            rearmTimer = null;
            attach();
        }, delay);
        if (rearmTimer && typeof rearmTimer.unref === 'function') rearmTimer.unref();
    }

    function attach() {
        if (closed) return;
        var w = null;
        try {
            mkdirFn(dir);
            var identity = dirIdentity();
            if (identity === null) throw new Error('signal directory unavailable');
            w = watchFn(dir, { persistent: false, recursive: recursive }, function (eventType, filename) {
                if (closed || watcher !== w) return;
                var name = filename && String(filename).toLowerCase();
                // 忽略其他子树的写入，包含暂存和备份中的同名信号。
                if (recursive && name && name !== base && name !== path.basename(dir).toLowerCase()) return;
                // 目录被删除/改名/替换后旧句柄不再有效；Windows 持续上报 rename 事件但不报
                // error/close，必须按目录身份主动断开，否则空转占核且永远收不到新信号。
                if (dirIdentity() !== identity) {
                    closeWatcher();
                    scheduleRearm();
                    return;
                }
                if (name && name !== base) return;
                // 收到目标事件才算 watcher 实际工作，重置重建退避；attach 成功本身不算。
                rearmAttempt = 0;
                fire();
            });
            if (!w) throw new Error('watch unavailable');
            watcher = w;
            if (typeof w.on === 'function') {
                w.on('error', function () {
                    if (closed || watcher !== w) return;
                    closeWatcher();
                    scheduleRearm();
                });
                w.on('close', function () {
                    if (closed || watcher !== w) return;
                    watcher = null;
                    scheduleRearm();
                });
            }
        } catch (_) {
            closeWatcher();
            scheduleRearm();
        }
    }

    attach();

    return {
        close: function () {
            if (closed) return;
            closed = true;
            closeWatcher();
            clearDebounce();
            if (rearmTimer) { clearTimer(rearmTimer); rearmTimer = null; }
        },
        isWatching: function () { return !closed && !!watcher; },
        path: target
    };
}

module.exports = {
    SIGNAL_BASENAME: SIGNAL_BASENAME,
    defaultSignalPath: defaultSignalPath,
    writePanelReady: writePanelReady,
    watchPanelReady: watchPanelReady
};
