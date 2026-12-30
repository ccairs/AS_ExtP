(function (global) {
    'use strict';

    function el(tag, cls, text) {
        var node = document.createElement(tag);
        node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    function shortText(value, limit) {
        if (typeof value !== 'string') return '';
        var s = value.replace(/\s+/g, ' ').trim();
        return s.length > limit ? s.slice(0, limit) + '…' : s;
    }

    function promptTitle(msg, stripContext) {
        var text = msg.displayText || msg.text || '';
        if (stripContext) text = stripContext(text);
        var ct = global.AEAgentApp && global.AEAgentApp.chipTokens;
        if (ct && ct.makeScanRe) {
            text = String(text).replace(ct.makeScanRe(), function (token) {
                var layers = ct.parseLayerToken(token);
                if (layers) return ct.layerLabel(layers.refs.length);
                var items = ct.parseItemToken(token);
                if (items) return ct.itemLabel(items.items.length);
                var file = ct.parseFileToken(token);
                return file ? file.name : token;
            });
        }
        return shortText(text, 180);
    }

    function toolLabel(name) {
        switch (name) {
        case 'executeExtendScript': return AEI18n.t('执行 AE 操作');
        case 'importFile': return AEI18n.t('导入素材');
        case 'replaceFootage': return AEI18n.t('替换素材');
        case 'saveProject': return AEI18n.t('保存工程');
        case 'renderComp': return AEI18n.t('渲染合成');
        case 'queryProject': return AEI18n.t('查询工程');
        case 'queryDetails': return AEI18n.t('查询详情');
        case 'getPreviewFrame': return AEI18n.t('获取预览帧');
        default: return name || AEI18n.t('未知工具');
        }
    }

    // 工程操作与工具调用分开统计。脚本回执不保证提供受影响的图层数。
    function projectOperation(name, registry, args) {
        if (name === 'shader_params') return args.action === 'set';
        if (/^(executeExtendScript|importFile|replaceFootage|saveProject|renderComp)$/.test(name)) return true;
        if (/^(createAETool|deleteAETool|queryProject|queryDetails|queryEnvironment|getPreviewFrame|listFolderFiles|analyzeImage)$/.test(name)) return false;
        var tool = registry && registry.get && registry.get(name);
        return !!tool && tool.source === 'ae-tools' && !tool.readOnly;
    }

    function eventOf(msg, registry) {
        var name = msg.toolName || msg.name || '';
        var args = msg.args || {};
        var raw = msg.detail || msg.text || '';
        var result = raw;
        if (typeof raw === 'string' && raw.length < 262144 && /^\s*\{/.test(raw)) {
            try { result = JSON.parse(raw); } catch (_) { /* 非结构化回执只显示摘要。 */ }
        }
        var data = result && typeof result === 'object' ? result : {};
        var status = 'unknown';
        if (msg.reviewRejected) status = 'rejected';
        else if (raw === '已停止' || raw === '[stopped]' || data.status === 'stopped') status = 'stopped';
        else if (data.partial === 'unknown') status = 'unknown';
        else if (msg.success === false || data.status === 'error' || data.success === false) status = 'failed';
        else if (data.status === 'submitted') status = 'submitted';
        else if (msg.success === true || data.status === 'success' || data.success === true) status = 'ok';

        var label = toolLabel(name);
        var target = '';
        if (name === 'executeExtendScript') label = shortText(msg.action || args.action, 220) || label;
        if (name === 'importFile') target = (data.item && data.item.name) || args.filePath;
        if (name === 'replaceFootage') target = data.itemName || args.itemName || data.newPath;
        if (name === 'saveProject') target = data.savedPath || data.projectFile || args.filePath;
        if (name === 'renderComp') target = data.comp || data.compName || args.compName || data.productPath;
        if (name === 'shader_params' && args.action === 'set') target = args.name;
        if (target) label += ' · ' + shortText(target, 240).split(/[\\/]/).pop();

        var note = data.message || data.error || data.result;
        if (status === 'ok') {
            if (name === 'executeExtendScript') note = data.result === 'undefined' ? '' : data.result;
            if (name === 'replaceFootage') note = data.newPath || note;
            if (name === 'saveProject') note = data.savedPath || data.projectFile || note;
            if (name === 'renderComp' && data.productExists) note = data.productPath || note;
        } else if (!note && typeof result === 'string') note = result;
        if (typeof note === 'object' && note) {
            try { note = JSON.stringify(note); } catch (_) { note = ''; }
        }
        return {
            name: name, label: label, status: status,
            operation: projectOperation(name, registry, args),
            note: shortText(note, 480),
            time: Number(msg.createdAt) || 0
        };
    }

    function statusLabel(status) {
        switch (status) {
        case 'ok': return AEI18n.t('成功');
        case 'failed': return AEI18n.t('失败');
        case 'submitted': return AEI18n.t('已提交');
        case 'stopped': return AEI18n.t('已停止');
        case 'rejected': return AEI18n.t('审查未通过');
        default: return AEI18n.t('结果未知');
        }
    }

    // 活动消息和归档消息使用同一分组逻辑，不向模型上下文写入展示用消息。
    function collect(session, stripContext, onClose, knownCalls) {
        var turns = [];
        var current = null;
        var title = '';
        var ended = false;
        var hasMessages = false;
        var calls = new Set();
        function close() {
            if (!current && !ended) return;
            ended = false;
            title = '';
            if (!current) return;
            current.done = true;
            if (onClose) onClose(current);
            current = null;
        }
        function consume(msg) {
            if (!msg || msg._local) return;
            hasMessages = true;
            if (msg._hidden) return;
            if (ended) close();
            if (msg.role === 'assistant' && msg._llm) ended = true;
            if (msg.role === 'user') {
                close();
                title = promptTitle(msg, stripContext);
                return;
            }
            if (msg.role !== 'tool' && msg.role !== 'tool-result') return;
            // 硬裁剪保留界面已有的消息，归档和活动列表可能含同一条回执。
            if (msg.toolCallId && msg.createdAt) {
                var key = JSON.stringify([msg.toolCallId, msg.createdAt, msg.toolName]);
                if (knownCalls && knownCalls.has(key)) return;
                calls.add(key);
            }
            if (!current) {
                current = { title: title, entries: [], done: false };
                turns.push(current);
            }
            current.entries.push(eventOf(msg, session.registry));
        }
        return {
            turns: turns, consume: consume, close: close,
            calls: calls, hasMessages: function () { return hasMessages; }
        };
    }

    function turnCard(turn, open) {
        var rows = turn.entries.filter(function (entry) { return entry.operation; });
        var card = el('section', 'ae-turn-changes' + (rows.length ? '' : ' is-compact'));
        var head = el('div', 'ae-turn-head');
        head.appendChild(el('span', 'ae-history-icon'));
        var info = el('div', 'ae-turn-info');
        info.appendChild(el('strong', '', rows.length ? AEI18n.t('本轮变更') : AEI18n.t('未记录工程操作')));
        var ok = rows.filter(function (entry) { return entry.status === 'ok'; }).length;
        var counts = el('div', 'ae-turn-counts');
        if (ok) counts.appendChild(el('span', 'is-ok', AEI18n.t('已执行 {n} 项', { n: ok })));
        if (rows.length > ok) counts.appendChild(el('span', 'is-incomplete', AEI18n.t('未确认完成 {n} 项', { n: rows.length - ok })));
        counts.appendChild(el('span', '', AEI18n.t('工具调用 {n} 次', { n: turn.entries.length })));
        info.appendChild(counts);
        head.appendChild(info);
        var view = el('button', 'ae-turn-view', AEI18n.t('查看记录'));
        view.type = 'button';
        view.addEventListener('click', function () { open(turn); });
        head.appendChild(view);
        card.appendChild(head);
        if (!rows.length) return card;
        var body = el('div', 'ae-turn-body');
        card.appendChild(body);
        function appendRow(entry) {
            var row = el('div', 'ae-turn-row');
            var label = el('span', 'ae-turn-label', entry.label);
            label.title = entry.label;
            row.appendChild(label);
            row.appendChild(el('span', 'ae-history-state is-' + entry.status, statusLabel(entry.status)));
            body.appendChild(row);
        }
        rows.slice(0, 3).forEach(appendRow);
        if (rows.length > 3) {
            var more = el('button', 'ae-turn-more', AEI18n.t('再显示 {n} 项', { n: rows.length - 3 }));
            more.type = 'button';
            more.setAttribute('aria-expanded', 'false');
            more.addEventListener('click', function () {
                var expand = more.getAttribute('aria-expanded') !== 'true';
                if (expand) rows.slice(3).forEach(appendRow);
                else while (body.children.length > 3) body.removeChild(body.lastChild);
                more.setAttribute('aria-expanded', String(expand));
                more.textContent = expand ? AEI18n.t('收起') : AEI18n.t('再显示 {n} 项', { n: rows.length - 3 });
            });
            card.appendChild(more);
        }
        return card;
    }

    function timeText(value) {
        if (!value) return '';
        var date = new Date(value);
        if (isNaN(date.getTime())) return '';
        function two(n) { return ('0' + n).slice(-2); }
        return two(date.getHours()) + ':' + two(date.getMinutes()) + ':' + two(date.getSeconds());
    }

    function buildTurn(turn, expanded) {
        var group = el('details', 'ae-history-turn');
        var head = el('summary', 'ae-history-summary');
        var label = el('span', 'ae-history-title', turn.title || turn.entries[0].label);
        label.title = label.textContent;
        head.appendChild(label);
        head.appendChild(el('span', 'ae-history-size', String(turn.entries.length)));
        group.appendChild(head);
        function fill() {
            if (!group.open || group.children.length > 1) return;
            turn.entries.forEach(function (entry) {
                var row = el('div', 'ae-history-entry is-' + entry.status);
                var meta = el('div', 'ae-history-meta');
                meta.appendChild(el('span', 'ae-history-state is-' + entry.status, statusLabel(entry.status)));
                meta.appendChild(el('time', '', timeText(entry.time)));
                row.appendChild(meta);
                row.appendChild(el('div', 'ae-history-action', entry.label));
                if (entry.label !== entry.name) row.appendChild(el('div', 'ae-history-name', entry.name));
                if (entry.note) row.appendChild(el('div', 'ae-history-note', entry.note));
                group.appendChild(row);
            });
        }
        group.open = expanded;
        group.addEventListener('toggle', fill);
        fill();
        return group;
    }

    function createExecutionHistory(opts) {
        var session, list, log, archive, archiveFailed, loading;
        var dirty = false;
        var blocks = new Map();
        function reset() {
            blocks.clear();
            log = null;
            archive = null;
            archiveFailed = false;
            loading = false;
            dirty = true;
            var pane = document.getElementById('aeAgentHistoryList');
            if (pane) pane.textContent = '';
            var count = document.getElementById('aeAgentHistoryCount');
            if (count) count.textContent = '';
        }
        function begin(listEl, rebuild) {
            list = listEl;
            var next = opts.getSession();
            if (!next) {
                if (session) reset();
                session = null;
                return;
            }
            if (rebuild || !session || next.id !== session.id) {
                reset();
                log = collect(next, opts.stripContext, function (turn) {
                    list.appendChild(turnCard(turn, openTurn));
                    dirty = true;
                });
            }
            session = next;
        }
        function consume(msg) {
            if (!log) return;
            log.consume(msg);
            if (msg.role === 'tool' || msg.role === 'tool-result') dirty = true;
        }
        function visible() {
            var shell = document.getElementById('scriptPreviewDrawer');
            return shell && !shell.classList.contains('collapsed');
        }
        function finish() {
            if (!log) return;
            if (!session.busy) log.close();
            if (visible()) open();
        }
        function draw() {
            var pane = document.getElementById('aeAgentHistoryList');
            if (!pane || !log || !dirty) return;
            var turns = log.turns.slice().reverse().concat(archive || []);
            var total = 0;
            var offset = pane.scrollTop;
            var fragment = document.createDocumentFragment();
            turns.forEach(function (turn, i) {
                total += turn.entries.length;
                var block = blocks.get(turn);
                if (!block || !turn.done || block.size !== turn.entries.length) {
                    block = { el: buildTurn(turn, block ? block.el.open : i === 0), size: turn.entries.length };
                    blocks.set(turn, block);
                }
                fragment.appendChild(block.el);
            });
            if (!turns.length && !loading) fragment.appendChild(el('div', 'ae-history-empty', AEI18n.t('本次会话还没有工具记录')));
            if (archiveFailed) fragment.appendChild(el('div', 'ae-history-empty', AEI18n.t('早期执行记录读取失败')));
            pane.textContent = '';
            pane.appendChild(fragment);
            pane.scrollTop = offset;
            var count = document.getElementById('aeAgentHistoryCount');
            if (count) count.textContent = total ? String(total) : '';
            dirty = false;
        }
        function open() {
            if (!log) return;
            if (log.hasMessages() && !archive && !loading && !archiveFailed && session.id && session.store && session.store.loadArchive) {
                var target = log;
                loading = true;
                Promise.resolve(session.store.loadArchive(session.id, { afterPending: true })).then(function (messages) {
                    if (target !== log) return;
                    archiveFailed = !!(messages && messages.__readFailed);
                    var earlier = collect(session, opts.stripContext, null, log.calls);
                    if (Array.isArray(messages)) messages.forEach(earlier.consume);
                    earlier.close();
                    archive = earlier.turns.reverse();
                    loading = false;
                    dirty = true;
                    if (visible()) draw();
                }, function () {
                    if (target !== log) return;
                    archiveFailed = true;
                    loading = false;
                    dirty = true;
                    if (visible()) draw();
                });
            }
            draw();
        }
        function openTurn(turn) {
            opts.openDrawer();
            open();
            var block = blocks.get(turn);
            if (!block) return;
            blocks.forEach(function (item) { item.el.classList.toggle('is-current', item === block); });
            block.el.open = true;
            var pane = document.getElementById('aeAgentHistoryList');
            if (pane) pane.scrollTop += block.el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 5;
        }
        function destroy() {
            reset();
            session = list = null;
        }
        return { begin: begin, consume: consume, finish: finish, open: open, destroy: destroy };
    }

    global.AEEngine = global.AEEngine || {};
    global.AEEngine.createExecutionHistory = createExecutionHistory;
})(window);
