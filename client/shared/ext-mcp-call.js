'use strict';

// 客户端自报名称只用于展示，限制为单行且不截断代理对。
function cleanClientName(value) {
    if (typeof value !== 'string') return '';
    var name = value.slice(0, 256).replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').trim()
        .slice(0, 64).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    return /^unknown$/i.test(name) ? '' : name;
}

function clientDisplayName(info) {
    return info ? cleanClientName(info.title) || cleanClientName(info.name) : '';
}

// 每个 tools/call 独立持有取消信号和进度序号。转交面板后只转发实际进展。
function createCall(id, params, emit) {
    var controller = new AbortController();
    var token = params && params._meta ? params._meta.progressToken : undefined;
    var enabled = typeof emit === 'function' && (typeof token === 'string' || Number.isInteger(token));
    var count = 0;
    var timer = enabled ? setInterval(function () {
        progress('等待外接队列或调用确认');
    }, 20000) : null;
    if (timer) timer.unref();

    function progress(message) {
        if (!enabled) return;
        emit({ progressToken: token, progress: ++count, message: message || '面板正在排队或执行调用' });
    }

    function dispatched() {
        clearInterval(timer);
        timer = null;
    }

    function finish() {
        enabled = false;
        dispatched();
    }

    return {
        id: id,
        params: params || {},
        signal: controller.signal,
        cancel: function () { finish(); controller.abort(); },
        dispatched: dispatched,
        onProgress: progress,
        finish: finish
    };
}

module.exports = { createCall: createCall, cleanClientName: cleanClientName, clientDisplayName: clientDisplayName };
