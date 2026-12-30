/**
 * POST /mcp 接收单条 JSON-RPC 消息。请求携带进度令牌且接受 SSE 时可返回进度事件。
 * initialize 下发 Mcp-Session-Id，按会话区分取消通知和调用日志显示名，无会话调用仍可用。
 * 面板要求确认的调用在 HTTP 通道返回 CONFIRM_REQUIRED。
 */

'use strict';

// 内联图片提升单点：与 stdio 通道（ext-mcp-server.js）共用同一实现——
// 两通道对同一面板回包 content 的转换结果必须逐字节一致。
var hoistInlineImages = require('./imageTranscode.js').hoistInlineImages;

var { createCall, clientDisplayName } = require('./ext-mcp-call.js');
var randomUUID = require('crypto').randomUUID;

var SERVER_NAME = 'as-extp';
var SERVER_VERSION = '1.0.0';
var SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
var DEFAULT_PROTOCOL_VERSION = '2025-06-18';

var MAX_PENDING_CALLS = 32;        // 排队上限（与 stdio 入口同值）
var MAX_SESSION_NAMES = 256;
var MAX_BODY_SIZE = 4 * 1024 * 1024;   // JSON-RPC 单消息体上限（无二进制载荷场景的保守值）

function createExtMcpHttpHandler(relay, opts) {
    opts = opts || {};
    var log = opts.log || function () {};

    var clientId = 'ext-http-' + Math.random().toString(36).slice(2, 10);
    var sessionNames = new Map();
    var _rpcIdSeq = 0;

    function newLocalId() {
        _rpcIdSeq++;
        return clientId + '-' + _rpcIdSeq;   // pending 表全局唯一前缀（与 WS 客户端空间隔离）
    }

    // ── tools/call FIFO（AE 执行串行 + 防堆积，对齐 ext-mcp-server）──
    var callQueue = [];
    var activeCall = null;
    var stats = { totalCalls: 0, rejectedCalls: 0, queuePeak: 0, totalErrors: 0 };

    function getStats() {
        return {
            totalCalls: stats.totalCalls,
            rejectedCalls: stats.rejectedCalls,
            queuePeak: stats.queuePeak,
            totalErrors: stats.totalErrors,
            queueNow: callQueue.length,
            busy: !!activeCall,
            panelOnline: relay.panelOnline()
        };
    }

    function generation() {
        return relay.panelGeneration ? relay.panelGeneration() : 0;
    }

    function cancelCall(call) {
        if (call.signal.aborted) return;
        var index = callQueue.indexOf(call);
        if (index >= 0) callQueue.splice(index, 1);
        call.cancel();
        call.reply(null);
    }

    function enqueueToolsCall(call) {
        var id = call.id;
        var reply = call.reply;
        stats.totalCalls++;
        if (callQueue.length >= MAX_PENDING_CALLS) {
            stats.rejectedCalls++;
            reply({
                jsonrpc: '2.0', id: id,
                result: {
                    content: [{ type: 'text', text: 'QUEUE_FULL: 排队已达上限 ' + MAX_PENDING_CALLS + '（AE 执行串行），请稍后重试' }],
                    isError: true
                }
            });
            return;
        }
        call.generation = generation();
        callQueue.push(call);
        if (callQueue.length > stats.queuePeak) stats.queuePeak = callQueue.length;
        drainCallQueue();
    }

    function drainCallQueue() {
        if (activeCall || callQueue.length === 0) return;
        activeCall = callQueue.shift();
        runToolsCall(activeCall, function () {
            activeCall = null;
            drainCallQueue();
        });
    }

    function runToolsCall(call, done) {
        var id = call.id;
        var params = call.params;
        var reply = call.reply;
        if (call.generation !== generation()) {
            reply({ jsonrpc: '2.0', id: id, result: { isError: true,
                content: [{ type: 'text', text: 'PANEL_OFFLINE: 面板连接已变更，本次调用未派发' }] } });
            done();
            return;
        }
        var toolName = params.name;
        var args = params.arguments || {};
        if (!toolName) {
            reply({ jsonrpc: '2.0', id: id, error: { code: -32602, message: 'params.name required' } });
            done();
            return;
        }

        relay.requestVirtual({ type: 'ext_check', requestId: newLocalId(), clientId: clientId, tool: toolName, args: args }, call)
            .then(function (check) {
                if (!check.ok) throw new Error(check.error || 'check failed');
                if (!check.confirm) return 'pass';
                // 需确认的高危操作在 HTTP 通道默认拒绝——
                // HTTP 客户端无 elicitation 通道，原「跳过确认放行」使 memory_delete /
                // 资产删除等不可逆工具可经 POST /mcp 绕过用户确认执行。
                log('[ext-mcp-http] confirm required but HTTP has no elicitation channel, DENYING: ' + toolName);
                throw new Error('CONFIRM_REQUIRED: 工具「' + toolName + '」需要用户确认'
                    + (check.reason ? '（' + check.reason + '）' : '')
                    + '，但 HTTP 通道不支持确认交互，已默认拒绝。请在面板中直接使用该工具，或改用支持确认的标准 MCP 客户端。');
            })
            .then(function (go) {
                if (go !== 'pass') throw new Error('INTERNAL: unexpected flow state');
                var frame = { type: 'ext_call', requestId: newLocalId(), clientId: clientId, clientName: call.clientName, tool: toolName, args: args };
                if (call.generation !== generation()) throw new Error('PANEL_OFFLINE: 面板连接已变更，本次调用未派发');
                call.dispatched();
                return relay.requestVirtual(frame, call);
            })
            .then(function (res) {
                if (!res.ok) throw new Error(res.error || 'call failed');
                // 面板回包：result 为 toolExecutor 的 mcpResult 形态 { success, isError, content }。
                // 内容构造与 stdio 通道（ext-mcp-server.js runToolsCall）逐字对齐——两通道对同一
                // content 的转换结果必须逐字节一致。
                var r = res.result;
                var content;
                if (r && Array.isArray(r.content)) {
                    content = r.content;
                } else if (r && typeof r === 'object') {
                    content = [{ type: 'text', text: JSON.stringify(r, null, 2) }];
                } else {
                    content = [{ type: 'text', text: String(r) }];
                }
                // 内联图片（getShaderPreview/getPreviewFrame 的 imageDataUrl）提升为 MCP image
                // block：HTTP 通道原样透传 r.content 时，整幅 base64 作为纯文本下行撞客户端
                // 结果预算被截断、图片进不了视觉通道（该缺陷 stdio 侧同款，两通道处理一致）。
                if (r && r.isError === true) stats.totalErrors++;
                reply({ jsonrpc: '2.0', id: id, result: { content: hoistInlineImages(content, log), isError: !!(r && r.isError === true) } });
            })
            .catch(function (err) {
                if (call.signal.aborted) return;
                stats.totalErrors++;
                reply({
                    jsonrpc: '2.0', id: id,
                    result: {
                        content: [{ type: 'text', text: 'ERROR: ' + (err && err.message ? err.message : String(err)) }],
                        isError: true
                    }
                });
            })
            .then(function () { done(); });
    }

    // ── JSON-RPC 分发（单消息；MCP 2025-06-18 起无批量）──
    // reply(null) = notification → HTTP 层回 202 Accepted（规范对通知的合法响应）
    function dispatch(msg, reply, req, res) {
        if (!msg || typeof msg !== 'object') {
            reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
            return;
        }
        // notification（无 id）：接受，无响应体
        var session = req.headers && req.headers['mcp-session-id'];
        if (msg.id === undefined) {
            if (msg.method === 'notifications/cancelled' && session && msg.params) {
                var targetId = msg.params.requestId;
                var target = [activeCall].concat(callQueue).find(function (item) {
                    return item && item.session === session && item.id === targetId;
                });
                if (target) cancelCall(target);
            }
            reply(null);
            return;
        }

        switch (msg.method) {
            case 'initialize': {
                var params = msg.params || {};
                if (res.setHeader) {
                    var sessionId = randomUUID();
                    res.setHeader('Mcp-Session-Id', sessionId);
                    var name = clientDisplayName(params.clientInfo);
                    if (name) {
                        sessionNames.set(sessionId, name);
                        if (sessionNames.size > MAX_SESSION_NAMES) sessionNames.delete(sessionNames.keys().next().value);
                    }
                }
                var requested = params.protocolVersion;
                var negotiated = (requested && SUPPORTED_VERSIONS.indexOf(requested) >= 0)
                    ? requested : DEFAULT_PROTOCOL_VERSION;
                reply({
                    jsonrpc: '2.0', id: msg.id,
                    result: {
                        protocolVersion: negotiated,
                        capabilities: {
                            tools: { listChanged: false }   // 无 SSE 通道，list_changed 推不出去
                        },
                        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
                    }
                });
                return;
            }
            case 'ping':
                reply({ jsonrpc: '2.0', id: msg.id, result: {} });
                return;
            case 'tools/list':
                relay.requestVirtual({ type: 'ext_tools_query', requestId: newLocalId(), clientId: clientId })
                    .then(function (res) {
                        if (!res.ok) throw new Error(res.error || 'tools query failed');
                        reply({ jsonrpc: '2.0', id: msg.id, result: { tools: res.tools || [] } });
                    })
                    .catch(function (err) {
                        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32003, message: err.message } });
                    });
                return;
            case 'tools/call': {
                if (res.destroyed || req.aborted) return;
                var streaming = false;
                var finished = false;
                var acceptsStream = String((req.headers && req.headers.accept) || '').split(',').some(function (part) {
                    return /^text\/event-stream(?:\s*;|$)/i.test(part.trim()) && !/;\s*q=0(?:\.0*)?(?:\s*;|$)/i.test(part);
                });
                function sendProgress(progress) {
                    if (finished || res.destroyed || res.writableEnded) return;
                    if (!streaming) {
                        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
                        streaming = true;
                    }
                    res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: progress }) + '\n\n');
                }
                var call = createCall(msg.id, msg.params, acceptsStream ? sendProgress : null);
                call.session = session;
                call.clientName = sessionNames.get(session) || '';
                call.reply = function (frame) {
                    if (finished) return;
                    finished = true;
                    call.finish();
                    if (res.destroyed || res.writableEnded) return;
                    if (streaming) res.end(frame ? 'data: ' + JSON.stringify(frame) + '\n\n' : '');
                    else reply(frame);
                };
                // 只监听响应流提前关闭。请求体正常读完也会触发 IncomingMessage.close。
                if (res.once) res.once('close', function () {
                    if (!finished && !res.writableEnded) cancelCall(call);
                });
                enqueueToolsCall(call);
                return;
            }
            default:
                reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
        }
    }

    // ── HTTP 层（bridge-server routeHttp 前置 Host/Origin 校验后转入）──
    function _json(res, status, data) {
        try {
            res.writeHead(status, {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id'
            });
            if (data === null) res.end();       // notification → 202 无响应体
            else res.end(JSON.stringify(data));
        } catch (_) {}
    }

    function handle(req, res) {
        // 进度仅走本次调用的 POST 响应。
        if (req.method === 'GET' || req.method === 'DELETE') {
            res.writeHead(405, { 'Allow': 'POST' });
            res.end();
            return;
        }
        if (req.method !== 'POST') {
            _json(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method Not Allowed' } });
            return;
        }

        // 读 body（带上限；MCP JSON-RPC 无二进制载荷）
        var chunks = [];
        var overflowed = false;
        var total = 0;
        req.on('data', function (c) {
            if (overflowed) return;
            total += c.length;
            if (total > MAX_BODY_SIZE) { overflowed = true; chunks = []; return; }
            chunks.push(c);
        });
        req.on('error', function () { /* 连接中断：'end' 不再触发，响应随连接消亡 */ });
        req.on('end', function () {
            if (overflowed) {
                _json(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } });
                return;
            }
            var body = Buffer.concat(chunks).toString('utf8');
            var msg;
            try {
                msg = JSON.parse(body);
            } catch (e) {
                _json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
                return;
            }
            dispatch(msg, function (frame) {
                if (frame === null) _json(res, 202, null);   // notification：202 Accepted 无响应体
                else _json(res, 200, frame);
            }, req, res);
        });
    }

    return {
        handle: handle,
        getStats: getStats,
        clientId: function () { return clientId; },
        clientName: function (session) { return sessionNames.get(session) || 'http-client'; }
    };
}

module.exports = { createExtMcpHttpHandler: createExtMcpHttpHandler, MAX_PENDING_CALLS: MAX_PENDING_CALLS };
