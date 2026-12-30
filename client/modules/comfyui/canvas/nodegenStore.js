(function (global) {
    // 画布状态持久化：graph.json 读写 + 自动存盘。
    // _result 中的图片路径会持久化，结果图本身在 _comfyui_output 目录。
    // opts: { dir, graph }

    // null 表示明确缺失，undefined 表示无法确认。只有写失败的文件需要在重试时复核。
    var _failedOriginals = new Map();
    var _lastAttempt = new Map();
    var _damagedOriginals = new Map();
    async function _readOriginal(path) {
        try {
            var r = await global.AEFS.readFileResult(path);
            if (r && r.ok === true && typeof r.data === 'string') return r.data;
            if (r && r.ok === false && r.error && r.error.code === 'NOT_FOUND') return null;
            if (r && r.error && r.error.code === 'CHANNEL_FAILURE' && await _confirmedMissing(path)) return null;
        } catch (_) {}
        return undefined;
    }

    function _readOriginalSync(path) {
        var disk = global.AEFS;
        try {
            var raw = disk.readFileSync && disk.readFileSync(path, { quietNotFound: true });
            if (typeof raw === 'string') return raw;
        } catch (_) {}
        return undefined;
    }

    function _matchesOriginal(key, original, state) {
        if (_lastAttempt.has(key) && original === _lastAttempt.get(key)) {
            _recordWrite(key, original, true, state, original);
        }
        if (_damagedOriginals.has(key) && original !== _damagedOriginals.get(key)) return false;
        if (_failedOriginals.has(key)) {
            var failed = _failedOriginals.get(key);
            if (failed == null ? original !== null : original !== failed) return false;
        }
        return !state || state.original === undefined || original === state.original || original === state.writing;
    }

    function _recordWrite(key, original, ok, state, content) {
        if (ok) {
            _failedOriginals.delete(key);
            _lastAttempt.delete(key);
            _damagedOriginals.delete(key);
            if (state) state.original = content;
        } else if (!_failedOriginals.has(key)) {
            _failedOriginals.set(key, state && state.original !== undefined ? state.original : original);
        }
        return ok;
    }

    function _writeOptions(original) {
        return original === null ? { atomic: true, exclusive: true } : { atomic: true, expectedContent: original };
    }

    async function atomicWriteFile(filePath, content, state) {
        var disk = global.AEFS;
        if (!disk || !disk.writeFile) return false;
        var key = _graphKey(filePath);
        var epoch = state && state.epoch;
        function superseded() { return state && epoch !== state.epoch; }
        var original = await _readOriginal(filePath);
        if (superseded()) return true;
        if (original === undefined) return _recordWrite(key, original, false, state);
        if (_failedOriginals.has(key) && original === content) return _recordWrite(key, original, true, state, content);
        if (!_matchesOriginal(key, original, state)) return _recordWrite(key, original, false, state);
        var ok = false;
        try {
            if (original !== null && !_damagedOriginals.has(key)) await backupBeforeOverwrite(filePath);
            if (superseded()) return true;
            if (state) state.writing = content;
            _lastAttempt.set(key, content);
            var options = _writeOptions(original);
            options.onPublished = function (version) { if (version) _publishedVersions.set(key, version); };
            ok = await disk.writeFile(filePath, content, options) === true;
        } catch (_) {}
        if (superseded()) return true;
        if (state) delete state.writing;
        return _recordWrite(key, original, ok, state, content);
    }

    function atomicWriteFileSync(filePath, content, state) {
        var disk = global.AEFS;
        if (!disk || !disk.writeFileSync) return false;
        var key = _graphKey(filePath);
        var original = _readOriginalSync(filePath);
        // 同步读无法区分文件缺失与通道故障。排他创建不会覆盖已存在的文件。
        if (original === undefined) original = null;
        if (_failedOriginals.has(key) && original === content) return _recordWrite(key, original, true, state, content);
        if (!_matchesOriginal(key, original, state)) return _recordWrite(key, original, false, state);
        var ok = false;
        try {
            if (original !== null && !_damagedOriginals.has(key)) backupBeforeOverwriteSync(filePath);
            _lastAttempt.set(key, content);
            var options = _writeOptions(original);
            options.onPublished = function (version) { if (version) _publishedVersions.set(key, version); };
            ok = disk.writeFileSync(filePath, content, options) === true;
        } catch (_) {}
        return _recordWrite(key, original, ok, state, content);
    }

    // 固定备份名只用于首次备份。重名时排他创建独立副本。
    async function backupCorruptFile(filePath, details) {
        var AEFS = global.AEFS;
        if (!AEFS || typeof AEFS.copyFile !== 'function') return false;
        try {
            var backup = filePath + '.corrupt.bak';
            if (await AEFS.copyFile(filePath, backup, { strict: true }) !== true) {
                var suffix = Date.now() + '-' + Math.random().toString(36).slice(2);
                backup = filePath + '.corrupt-' + suffix + '.bak';
                if (await AEFS.copyFile(filePath, backup, { strict: true }) !== true) return false;
            }
            if (details) details.backupName = backup.split(/[\\/]/).pop();
            return true;
        } catch (_) { return false; }
    }

    // 画布和注册表的 .bak 只在路径空缺时排他创建，已有备份保留。
    async function backupBeforeOverwrite(filePath) {
        var disk = global.AEFS, backup = filePath + '.bak';
        if (!disk || !disk.copyFile || !disk.exists) return false;
        try {
            if (await disk.exists(backup)) return false;
            return await disk.copyFile(filePath, backup, { strict: true }) === true;
        } catch (_) { return false; }
    }

    function backupBeforeOverwriteSync(filePath) {
        var disk = global.AEFS, backup = filePath + '.bak';
        if (!disk || !disk.copyFileSync || !disk.existsSync) return false;
        try {
            if (disk.existsSync(backup)) return false;
            return disk.copyFileSync(filePath, backup, { strict: true }) === true;
        } catch (_) { return false; }
    }

    // ── 存盘失败的用户可见提示 ──
    // save/saveSync/flushSyncNow 的写失败只留 console.warn：磁盘满/只读时
    // 连续编辑一小时全部静默失败，关面板也只在 console 留痕（只有切画布调用点给 toast，
    // canvasIndex.js:3202/3262）。对齐 sessionStore._noteSaveFailure 的提示通道
    //（AEToast.show error），去重口径改为「一次性标记」：同一失败期只提示一次（1.5s 防抖
    // 连续失败不刷屏），任一路径成功落盘即复位——恢复后再次失败可再提示一次。
    // 仅提示，不自动重试、不改写 dirty 语义（dirty 保持待下次防抖重试）。
    var _saveFailureNoted = false;
    function noteSaveFailure() {
        if (_saveFailureNoted) return;
        _saveFailureNoted = true;
        try {
            if (global.AEToast && typeof global.AEToast.show === 'function') {
                global.AEToast.show(AEI18n.t('画布保存失败（磁盘空间/文件占用/权限），最近改动可能未落盘，请检查后重试'), 'error', { autoHideMs: 6000 });
            }
        } catch (_) {}
        console.warn('[ComfyUI Canvas] 画布存盘失败（已向用户提示，dirty 保持待重试）');
    }
    function clearSaveFailure() {
        // 成功落盘即复位标记：恢复后再次失败可再提示一次
        _saveFailureNoted = false;
    }

    // ── 持久化边界的数据目录相对化 ─────────────────────────────
    // 落盘形态存「数据根相对路径」（换目录后仍指向新根），加载时还原成绝对。
    // 单一实现源 = client/shared/dataDir.js（AEShared.toDataRelPath/fromDataRelPath）；
    // 未注入（旧测试沙箱/降级环境）时退化为恒等 → 行为与改造前一致。
    // 只转换媒体字段。提示词、模板参数和连线 ID 都可以是看似路径的任意文本。
    function _mapParamPaths(params, conv) {
        function mapPath(obj, key) {
            if (!obj || typeof obj[key] !== 'string' || /^(?:file|https?|data|blob):/i.test(obj[key])) return;
            obj[key] = conv(obj[key]);
        }
        function mapList(list) {
            if (!Array.isArray(list)) return;
            for (var i = 0; i < list.length; i++) mapPath(list, i);
        }
        mapPath(params, 'path');
        mapPath(params, 'editedPath');
        mapList(params._multiImgs);
        if (Array.isArray(params._placeholders)) {
            params._placeholders.forEach(function (frame) { mapPath(frame, 'path'); });
        }
        var result = params._result;
        if (result) {
            mapPath(result, 'image');
            mapPath(result, 'video');
            mapPath(result, 'videoOut');
            mapList(result.images);
            mapList(result.videos);
        }
        return params;
    }
    function _relConv(root, toRel) {
        var f = global.AEShared && (toRel ? global.AEShared.toDataRelPath : global.AEShared.fromDataRelPath);
        if (typeof f !== 'function') return function (s) { return s; };
        return function (s) { return f(root, s); };
    }

    // 同一文件的保存和删除共用串行队列，跨画布切换与重新挂载。
    var _graphWrites = new Map();
    var _pendingDeletes = new Map();
    var _publishedVersions = new Map();
    // 清理失败跨画布实例保留，后续只能检查路径是否已空。
    var _failedDeletes = new Map();
    function _graphKey(path) { return path.replace(/\\/g, '/').toLowerCase(); }

    async function _confirmedMissing(path) {
        var disk = global.AEFS;
        if (!disk || !disk.existsResult) return false;
        try {
            var result = await disk.existsResult(path);
            return !!(result && result.ok === false && result.error && result.error.code === 'NOT_FOUND');
        } catch (_) { return false; }
    }

    function _queueDelete(path, registrySaved, capture, pending) {
        var key = _graphKey(path);
        var disk = global.AEFS;
        var previous = _graphWrites.get(key) || Promise.resolve();
        var registered = Promise.resolve(registrySaved === undefined ? true : registrySaved).catch(function () { return false; });
        _pendingDeletes.set(key, pending);
        var removal = previous.then(async function () {
            if (await registered !== true) return false;
            pending.registered = true;
            // 从未编辑的画布可能只有注册表项。删除回执不确定时只接受明确的文件不存在。
            var version = await capture();
            if (!version || typeof version !== 'string') return _confirmedMissing(path);
            try { if (await disk.deleteFile(path, { strict: true, expectedVersion: version })) return true; } catch (_) {}
            return _confirmedMissing(path);
        }).catch(function () { return false; });
        _graphWrites.set(key, removal);
        removal.then(function (ok) {
            if (_pendingDeletes.get(key) === pending) _pendingDeletes.delete(key);
            if (_graphWrites.get(key) !== removal) return;
            _graphWrites.delete(key);
            if (!pending.registered) return;
            _publishedVersions.delete(key);
            if (ok) _failedDeletes.delete(key);
            else {
                _failedDeletes.set(key, path);
                console.warn('[ComfyUI Canvas] 画布文件清理失败:', path);
            }
        });
        return removal;
    }

    async function checkCanvasDeletes() {
        for (var entry of _failedDeletes) {
            var key = entry[0], path = entry[1];
            if (_graphWrites.has(key) || !await _confirmedMissing(path)) return false;
            if (!_graphWrites.has(key) && _failedDeletes.get(key) === path) _failedDeletes.delete(key);
        }
        return !_failedDeletes.size;
    }

    function createNodegenStore(opts) {
        opts = opts || {};
        var dir = opts.dir || '';
        var filePath = opts.file || (dir + '/nodegen/graph.json');
        var graph = opts.graph;
        var dirty = false;
        var _dirtySeq = 0;   // 单调版本号：save 完成回调只在期间无新修改时才清 dirty（防异步清脏竞态吞改动）
        var saveTimer = null;
        var _writesInFlight = new Map();
        var _removalsInFlight = new Set();
        var _failedWrites = new Map();
        var _loadRevision = 0;
        var _source = { epoch: 0 };
        // 加载在途锁。store 是单实例 + setFile 换目标，
        // setFile 后到该 filePath 的 load 落定前，graph 是 _clearRuntime 清空的中间态；
        // beforeunload 的 flushSyncNow 不做 dirty 判断，会把空/上一画布快照同步原子写进
        // 目标画布文件（旧 flush 因 dirty=false 不写），原内容只剩 .bak。setFile 进入加载
        // 态，load 落定（成功 / NOT_FOUND 空态 / 损坏已备份后的 clearReadFailure）才允许
        // 卸载同步写；新建空画布经 setFile(path, {ready:true}) 直接就绪（文件全新，无内容可毁）。
        var _loading = !!opts.loading;
        var _loadedFile = null;   // 最近一次加载落定/确认就绪的 filePath（诊断用）
        // 读失败态（三态读的失败支）/ 未就绪只读锁——一旦置位，save/saveSync/
        // flush 一律拒绝落盘（返回 false）。读取通道故障或解析失败时若把结果折叠成
        // 「空画布/空注册表」，随后任意一次编辑（1.5s 防抖存盘）就把原 graph.json 覆盖掉
        // ——原内容不可恢复。
        // 粒度修正：本 store 是「每画布一个实例」不成立，而是**单实例 + setFile
        // 换目标**（canvasIndex 全模块只 createNodegenStore 一次）。因此两个锁的语义必须
        // 分开：_readFailed 是**文件级**（针对当前 filePath 的一次读失败），换文件即由
        // setFile 复位、由下一次 load 重新判定；_readOnly 是**模块/会话级**（canvasIndex
        // 注册表读取失败时置位），不随换文件解除。语义含糊地把 _readFailed 也当
        // 会话级永久锁，导致单个坏画布文件把切换/新建/改名/删除全部锁死。
        var _readFailed = false;
        var _readError = null;   // { code, message, channel, backupOk? }
        var _readOnly = false;   // canvasIndex 显式置位（如注册表读取失败 → 画布未就绪）

        function _writeBlocked() {
            if (!_readFailed && !_readOnly) return false;
            console.warn('[ComfyUI Canvas] 画布未就绪（读取失败），已禁止覆盖写防原文件丢失: ' + filePath);
            return true;
        }
        function isReadFailed() { return _readFailed || _readOnly; }
        function canEdit() { return !_loading && !isReadFailed(); }
        function getReadError() { return _readError; }
        // 只读/未就绪置位（模块/会话级：成功 load 不解除；直到本次会话重启）
        function setReadOnly(reason) {
            _readOnly = true;
            if (!_readError) _readError = { code: 'READ_ONLY', message: String(reason || '画布未就绪'), channel: null };
        }
        // 损坏原件已留副本时只解除当前画布的写锁。注册表未就绪时仍拒绝写入。
        function clearReadFailure(reason) {
            if (_readOnly) return false;
            _readFailed = false;
            _readError = null;
            // canvasIndex 确认「损坏原文已备份、按空画布继续」→ 当前文件视为
            // 加载完成（空态即当前内容），卸载同步写恢复可用
            _loading = false;
            _loadedFile = filePath;
            console.warn('[ComfyUI Canvas] 画布读失败锁复位（' + (reason || '调用方确认可覆盖') + '）: ' + filePath);
            return true;
        }

        // 序列化快照供存盘。_result（生成结果图片路径）需要持久化，
        // 以便切换画布后切回来时能恢复缩略图预览。
        function serializeForSave(g, groups) {
            var snap = (g || graph).serialize();
            if (groups && groups.length) snap.groups = JSON.parse(JSON.stringify(groups));
            // 落盘形态 = 数据根相对路径（换目录后仍指向新根）；
            // _frameHTMLs 是渲染缓存（内含绝对 file:// URL，换目录后必失效）不落盘——
            // 加载后由 canvasIndex 从 _result/_placeholders 重建。
            var conv = _relConv(dir, true);
            var nodes = (snap && snap.nodes) || [];
            for (var i = 0; i < nodes.length; i++) {
                var pr = nodes[i] && nodes[i].params;
                if (!pr) continue;
                delete pr._frameHTMLs;
                _mapParamPaths(pr, conv);
            }
            return snap;
        }

        // 历史栈专用快照：nodes/edges/groups 按实时引用拼装、**不做深拷贝**——解耦改由
        // 历史栈侧「一次 JSON.stringify + parse 回对象」完成（见 canvasHistory.push 注释）。
        // 历史链若走 serializeForSave（graph.serialize 深拷贝
        // stringify+parse，groups 再各拷一次）后又被栈顶去重键二次 stringify，同一份数据
        // 序列化两次；本方法只拼装，序列化只发生一次。仅限「同一 tick 内立即序列化」的
        // 消费者（canvasIndex 历史栈接线）使用，不得跨 tick 持有、不得直接入栈共享引用。
        function snapshotForHistory(g, groups) {
            var gg = g || graph;
            var snap = { nodes: gg.nodes(), edges: gg.edges() };
            if (groups && groups.length) snap.groups = groups;
            return snap;
        }

        // 把快照灌回空 graph，返回 {ids, idMap, groups}。
        // 关键：addNodeWithId 复用快照原始 id（identity map，避免 reload 换 id）；
        // idMap 仍用于边/分组/imageOrder 的重连校验，保证端点不指向不存在的 id（ghost edge）。
        function applyToGraph(snapshot, g) {
            g = g || graph;
            var addedIds = [];
            var idMap = {};  // 旧快照 id → 新图 id
            var edgeIdMap = {};  // 旧边 id → 新边 id（用于重映射 imageOrder）
            var nodes = (snapshot && snapshot.nodes) || [];
            for (var i = 0; i < nodes.length; i++) {
                var sn = nodes[i];
                try {
                    var id = g.addNodeWithId(sn.type, sn.id, { x: sn.x || 0, y: sn.y || 0 });
                    idMap[sn.id] = id;  // addNodeWithId 用原始 ID → identity map
                    var node = g.getNode(id);
                    if (node) {
                        // 落盘存的是数据根相对路径 → 还原成绝对（已是绝对的原样）
                        node.params = _mapParamPaths(JSON.parse(JSON.stringify(sn.params || {})), _relConv(dir, false));
                        node.note = sn.note || '';
                        node.color = sn.color || '';
                        node.title = sn.title || '';   // 恢复内联重命名（缺失时重载后标题回退为类型名）
                    }
                    addedIds.push(id);
                } catch (e) {
                    console.error('[ComfyUI Canvas] applyToGraph: 节点 ' + (i) + ' (type=' + sn.type + ') 创建失败:', (e && e.message) || e);
                }
            }
            var edges = (snapshot && snapshot.edges) || [];
            for (var j = 0; j < edges.length; j++) {
                try {
                    var nf = idMap[edges[j].from], nt = idMap[edges[j].to];
                    if (!nf || !nt) { console.warn('[ComfyUI Canvas] 恢复连线失败: 端点缺失', edges[j]); continue; }
                    // 端口迁移：videoGen 输出端口 'video' → 'videoOut'（原名与输入端口 'video' 同名，
                    // portTypeOf 先命中 inputs 导致输出被遮蔽为 video[]）。旧 graph.json 中从 videoGen
                    // 连出的边 fromPort='video'，不改写会被误解析成输入端口类型、取值恒 undefined。
                    var fromPort = edges[j].fromPort;
                    var fromNode = g.getNode(nf);
                    if (fromNode && fromNode.type === 'videoGen' && fromPort === 'video') fromPort = 'videoOut';
                    g.connect(nf, fromPort, nt, edges[j].toPort);
                    // 连接成功后，最后一条边就是刚创建的 → 取它的 id 做映射
                    var newEdges = g.edges();
                    if (newEdges.length) edgeIdMap[edges[j].id] = newEdges[newEdges.length - 1].id;
                }
                catch (e) { console.warn('[ComfyUI Canvas] 恢复连线失败:', e.message); }
            }
            // 重映射 imageOrder / videoOrder：旧边 ID → 新边 ID（两者结构同构，edge id 序列）
            for (var k = 0; k < nodes.length; k++) {
                try {
                    var mappedId = idMap[nodes[k].id];
                    if (!mappedId) continue;
                    var p = (g.getNode(mappedId) || {}).params;
                    if (p) {
                        var orderKeys = ['imageOrder', 'videoOrder'];
                        for (var oki = 0; oki < orderKeys.length; oki++) {
                            var ord = p[orderKeys[oki]];
                            if (ord && ord.length) {
                                var remapped = [];
                                for (var oi = 0; oi < ord.length; oi++) {
                                    var newEid = edgeIdMap[ord[oi]];
                                    if (newEid) remapped.push(newEid);
                                }
                                p[orderKeys[oki]] = remapped.length ? remapped : ord;
                            }
                        }
                    }
                } catch (e) {
                    console.warn('[ComfyUI Canvas] applyToGraph: order 重映射失败:', (e && e.message) || e);
                }
            }
            // 重映射分组的 childIds：旧节点 ID → 新节点 ID
            if (snapshot.groups && snapshot.groups.length) {
                for (var gi = 0; gi < snapshot.groups.length; gi++) {
                    try {
                        var grp = snapshot.groups[gi];
                        var newChildIds = [];
                        for (var ci = 0; ci < (grp.childIds || []).length; ci++) {
                            var nid = idMap[grp.childIds[ci]];
                            if (nid) newChildIds.push(nid);
                        }
                        grp.childIds = newChildIds;
                        grp.childGroupIds = grp.childGroupIds || [];
                    } catch (e) {
                        console.warn('[ComfyUI Canvas] applyToGraph: 分组 childIds 重映射失败:', (e && e.message) || e);
                    }
                }
            }
            return { ids: addedIds, idMap: idMap, groups: snapshot.groups || [] };
        }

        var _groupsRef = null;  // 外部注入的分组数组引用
        var _onDirty = null;   // 外部注入的脏标记回调（画布历史栈借此触发防抖 push）

        function setGroupsRef(groups) { _groupsRef = groups; }
        function setOnDirty(fn) { _onDirty = fn; }
        // 切换画布文件：改写存盘目标 + 清存盘定时器（防旧定时器到点以新画布数据触发存盘）。
        // 不再无条件清 dirty——切换前 flush 同步失败（AEFS 不可用/写通道失败）时，
        // 旧画布的未保存改动不再被静默标记为已存；脏标记交由 save() 的 seq 守卫完成
        // 回调与 load() 的完成复位清理（setFile 后调用方必经 load/_renderLoadedCanvas 重建）。
        // 粒度修正：_readFailed 是「针对旧文件」的读失败——换目标后由下一次
        // load 重新判定，故此处复位（_readOnly 模块级锁不解除）；否则一次坏文件会让
        // 之后所有画布的编辑都被 _writeBlocked() 静默拒绝落盘。
        // opts.ready=true 表示调用方明确该文件无需加载即为当前内容（新建空画布）。
        // 其余调用进入加载态——直到 load 落定前 flushSyncNow/flush 不得把中间态空图写盘。
        function setFile(path, opts) {
            _loadRevision++;
            filePath = path || filePath;
            _source = { epoch: 0, original: opts && opts.ready ? null : undefined };
            if (!_readOnly) { _readFailed = false; _readError = null; }
            if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
            if (opts && opts.ready) {
                _loading = false;
                _loadedFile = filePath;
            } else {
                _loading = true;
                _loadedFile = null;
            }
        }
        function getFile() { return filePath; }

        // 异步存盘：fire-and-forget，仅在写盘成功时清 dirty（防静默丢）
        // dirtySeq 版本守卫：写盘在途期间若有新修改（seq 已递增），完成回调不得清 dirty——
        // 否则新修改既不在本次快照里、防抖定时器到点见 dirty=false 又跳过 → 静默丢失
        function save(g) {
            if (_loading || _writeBlocked()) return false;
            try {
                return _queueSnapshot(filePath, JSON.stringify(serializeForSave(g, _groupsRef)), _dirtySeq);
            } catch (e) {
                console.warn('[ComfyUI Canvas] 存盘异常:', e.message);
                noteSaveFailure();
                return false;
            }
        }

        // 失败快照跟随文件，切换画布不能把旧文件的重试写入新画布。
        function _queueSnapshot(target, content, seq) {
            var key = _graphKey(target);
            try {
                if (!global.AEFS || !global.AEFS.writeFile) throw new Error('AEFS 不可用');
                var previous = _graphWrites.get(key);
                var source = target === filePath ? _source : { epoch: 0 };
                var epoch = source.epoch;
                function persist() {
                    return epoch === source.epoch ? atomicWriteFile(target, content, source) : true;
                }
                var p = previous ? previous.then(persist) : persist();
                var write = Promise.resolve(p).then(function (ok) {
                    if (ok) {
                        if (target === filePath && seq === _dirtySeq && _writesInFlight.get(key) === write) dirty = false;
                        clearSaveFailure();
                    }
                    else { console.warn('[ComfyUI Canvas] 存盘失败(原子写), dirty 保持待重试'); noteSaveFailure(); }
                    return ok === true;
                }, function (e) {
                    console.warn('[ComfyUI Canvas] 存盘失败(原子写), dirty 保持待重试:', (e && e.message) || e);
                    noteSaveFailure();
                    return false;
                });
                _graphWrites.set(key, write);
                _writesInFlight.set(key, write);
                write.then(function (ok) {
                    if (_graphWrites.get(key) === write) _graphWrites.delete(key);
                    if (_writesInFlight.get(key) !== write) return;
                    _writesInFlight.delete(key);
                    if (ok) _failedWrites.delete(key);
                    else _failedWrites.set(key, { target: target, content: content });
                });
                return true;
            } catch (e) {
                _failedWrites.set(key, { target: target, content: content });
                console.warn('[ComfyUI Canvas] 存盘异常:', e.message);
                noteSaveFailure();
                return false;
            }
        }

        function saveSync(g) {
            if (_loading || _writeBlocked() || _graphWrites.has(_graphKey(filePath))) return false;
            try {
                var content = JSON.stringify(serializeForSave(g, _groupsRef));
                var ok = atomicWriteFileSync(filePath, content, _source);
                if (!ok) {
                    _failedWrites.set(_graphKey(filePath), { target: filePath, content: content });
                    console.warn('[ComfyUI Canvas] 同步存盘失败(原子写), dirty 保持');
                    noteSaveFailure();
                    return false;
                }
                _failedWrites.delete(_graphKey(filePath));
                dirty = false;
                clearSaveFailure();
                return true;
            } catch (e) {
                if (content) _failedWrites.set(_graphKey(filePath), { target: filePath, content: content });
                console.warn('[ComfyUI Canvas] 同步存盘异常:', e.message);
                noteSaveFailure();
                return false;
            }
        }

        // 异步加载快照，灌回 graph，回调 (result, err)——result 恒为 {ids, idMap, groups}
        //（保持既有回调形状，损坏/失败分支仍给空 result，避免调用方解引用崩）；
        // err 非空表示本次加载失败（三态读的失败支），调用方须中止加载流程并保持只读。
        // 完成（含各失败分支的空态收尾）一律复位 dirty——setFile 不再清脏后，
        // 旧画布残留的脏标记须由加载终态收掉，否则新画布无修改也会被判脏触发空写
        // 只有明确缺失时按空画布加载。读取或解析失败会锁定写入，解析失败时另存损坏副本。
        function load(g, cb) {
            g = g || graph;
            var EMPTY = { ids: [], idMap: {}, groups: [] };
            // 捕获本次 load 的目标文件——落定时只在「仍是当前 filePath」才解除
            // 加载态。快速切换时旧文件的迟到回调不得把新文件的在途加载误标成就绪
            //（否则 beforeunload 仍会把新画布中间态写进其文件）。
            var loadFile = filePath;
            _loading = true;
            var revision = ++_loadRevision;
            function current() { return revision === _loadRevision && loadFile === filePath; }
            var pending = _graphWrites.get(_graphKey(loadFile));
            if (pending) {
                pending.then(function () { if (current()) load(g, cb); });
                return;
            }
            // 本次 load 的落定只作用于**发起时捕获的
            // loadFile**。若只守卫 _loading/_loadedFile，_readFailed/_readError 与
            // dirty 无条件改写：setFile 切到 B 后 A 迟到失败 → B 被锁（save/flush/
            // flushSyncNow 全拒绝，最后一次编辑丢失）；A 迟到成功 → 清掉 B 真实的读失败锁
            // （B 读不出文件可被空/中间态快照覆盖）；dirty 被清 → B 的在途修改不再触发防抖
            // 存盘。迟到落定一律不写任何状态、不回调（canvasIndex 各 load 回调均带
            // _loadToken 守卫，过期回调本就立即 return）。
            function done(result, err) {
                if (!current()) return;
                if (err) {
                    _readFailed = true;
                    _readError = err;
                } else {
                    _readFailed = false;
                    _readError = null;
                }
                dirty = false;
                _loading = false;
                _loadedFile = err ? null : loadFile;
                if (cb) cb(result || EMPTY, err || null);
            }
            function readFatal(code, message, channel, extra) {
                // 日志归到本次读取的目标（loadFile）：迟到落定时当前 filePath 可能已是另一
                // 画布，用 filePath 会把 A 的失败记到 B 头上
                console.warn('[ComfyUI Canvas] 画布读取失败（' + code + '）：' + loadFile + ' — ' + message + '，本次未加载，已禁止覆盖写');
                var err = { code: code, message: String(message == null ? '' : message), channel: channel || null };
                // 粒度修正：附加判据随 err 上抛（如 PARSE_FAILED 的 backupOk）——
                // canvasIndex 据此区分「损坏但原文已备份 → 可按空画布重置」与
                // 「通道故障/备份失败 → 只标记该画布不可用、绝不覆盖」
                if (extra) { for (var k in extra) { if (extra.hasOwnProperty(k)) err[k] = extra[k]; } }
                done(EMPTY, err);
            }
            function consume(text) {
                if (!current()) return;
                if (!unsaved) _source.original = text;
                var snap = null;
                try {
                    snap = JSON.parse(text);
                    if (!snap || !Array.isArray(snap.nodes) || (snap.edges != null && !Array.isArray(snap.edges)) ||
                        (snap.groups != null && !Array.isArray(snap.groups))) throw new Error('Invalid graph');
                }
                catch (e) {
                    console.warn('[ComfyUI Canvas] 画布解析失败，尝试保留损坏副本:', loadFile, e.message);
                    var details = {};
                    backupCorruptFile(loadFile, details).then(function (backupOk) {
                        if (!current()) return;
                        details.backupOk = !!backupOk;
                        if (backupOk) _damagedOriginals.set(_graphKey(loadFile), text);
                        readFatal('PARSE_FAILED', 'graph.json 解析失败: ' + ((e && e.message) || e), null, details);
                    });
                    return;
                }
                if (!unsaved) _damagedOriginals.delete(_graphKey(loadFile));
                var result;
                try {
                    result = applyToGraph(snap, g);
                } catch (e) {
                    // applyToGraph 半途失败时 graph 已是部分态（继续渲染/落盘即写坏原文件）
                    console.error('[ComfyUI Canvas] applyToGraph 失败:', (e && e.message) || e);
                    readFatal('APPLY_FAILED', 'fill graph 失败: ' + ((e && e.message) || e));
                    return;
                }
                done(result || EMPTY, null);
            }
            var unsaved = _failedWrites.get(_graphKey(loadFile));
            if (unsaved) { consume(unsaved.content); return; }
            if (!global.AEFS || (!global.AEFS.readFile && !global.AEFS.readFileResult)) { done(EMPTY, null); return; }
            if (typeof global.AEFS.readFileResult === 'function') {
                var pr = global.AEFS.readFileResult(filePath);
                if (!pr || typeof pr.then !== 'function') { done(EMPTY, null); return; }
                pr.then(function (r) {
                    if (!r || r.ok !== true) {
                        var e = r && r.error;
                        var code = (e && e.code) || 'CHANNEL_FAILURE';
                        if (code === 'NOT_FOUND') {
                            if (current()) _source.original = null;
                            done(EMPTY, null);
                            return;
                        }   // 真不存在 → 空画布（旧语义）
                        readFatal(code, (e && e.message) || '读取通道失败', e && e.channel);
                        return;
                    }
                    consume(r.data);
                }, function (err) {
                    readFatal('CHANNEL_FAILURE', (err && err.message) || err || '读取异常', null);
                });
                return;
            }
            var p = global.AEFS.readFile(filePath);
            if (!p || typeof p.then !== 'function') { done(EMPTY, null); return; }
            p.then(function (text) { consume(text); }, function (err) {
                // 旧式折叠路径（无 readFileResult 的降级 AEFS/mock）：reject 已是通道故障，
                // 保留旧「空画布」语义会重演覆盖链，故按读失败上抛
                console.error('[ComfyUI Canvas] readFile rejected:', (err && err.message) || err);
                readFatal('CHANNEL_FAILURE', (err && err.message) || err || 'readFile rejected', null);
            });
        }

        function markDirty() {
            dirty = true;
            _dirtySeq++;
            // 通知画布历史栈（防抖 push 一份快照）。restore 内部 suppress 时不回灌。
            if (_onDirty) { try { _onDirty(); } catch (e) {} }
            if (saveTimer) return;
            saveTimer = setTimeout(function () {
                saveTimer = null;
                if (dirty) save();
            }, 1500);  // 防抖 1.5s
        }

        // 静默置脏——只置 dirty/_dirtySeq 并调度落盘，不触发 _onDirty。
        // undo/redo restore 链的置脏经此通道：restore 走 applyToGraph 全量
        // 重建（节点/边 id 重分配），onDirty 触发的 800ms 防抖 push 与栈顶 _topKey 必然
        // 不等（含旧 id），去重失效 → redoStack 被清空 + undo 栈被逻辑等价的重复快照
        // 污染（表现为 undo 后 redo 失效、下一次 undo 需按两次）。
        function markDirtySilent() {
            dirty = true;
            _dirtySeq++;
            if (saveTimer) return;
            saveTimer = setTimeout(function () {
                saveTimer = null;
                if (dirty) save();
            }, 1500);
        }

        // 同步写成功后作废尚未派发的快照；已发出的写请求由 Bridge 校验原件版本。
        function flushSyncNow() {
            if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
            if (_writeBlocked()) return false;
            var key = _graphKey(filePath);
            if (_loading) {
                console.warn('[ComfyUI Canvas] 画布尚未加载完成，卸载同步写拒绝（防空快照覆盖原文件）: ' + filePath);
                return false;
            }
            try {
                if (global.AEFS && typeof global.AEFS.writeFileSync === 'function') {
                    if (!dirty && !_writesInFlight.has(key) && !_failedWrites.has(key) &&
                        (_source.original !== undefined || _damagedOriginals.has(key))) return true;
                    var content = JSON.stringify(serializeForSave(null, _groupsRef));
                    var ok = atomicWriteFileSync(filePath, content, _source);
                    if (ok) {
                        _source.epoch++;
                        delete _source.writing;
                        dirty = false;
                        _failedWrites.delete(key);
                        clearSaveFailure();
                    }
                    else { console.warn('[ComfyUI Canvas] 卸载同步存盘失败(原子写)'); noteSaveFailure(); }
                    return ok;
                }
            } catch (e) {
                console.warn('[ComfyUI Canvas] 卸载同步存盘异常: ' + ((e && e.message) || e));
                noteSaveFailure();
                return false;
            }
            return save();
        }

        // 卸载/切画布前落盘（保证落盘完成）；Bridge/cep.fs 不可用才回退异步。
        // 返回同步结果——false 表示 dirty 未落盘（AEFS 不可用或写通道失败），
        // 切换画布的调用方据此提示"旧画布存盘失败"；异步 save 路径返回 true 仅代表
        // 已发起（结果由 seq 守卫回调处理），fire-and-forget 语义不变
        // 收口：卸载（关面板）不用本方法，用 flushSyncNow——有在途异步写时
        // 本方法只排队异步写，卸载窗口内必丢。
        function flush(opts) {
            if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
            if (dirty) {
                if (_writeBlocked()) return false;   // 读失败/未就绪：拒绝覆盖写
                // 加载在途时不得落盘（unmount/切画布入口同受保护）——graph 是
                // 中间态，写盘即把空/旧快照盖进目标文件。返回 false 由调用方如实提示。
                if (_loading) {
                    console.warn('[ComfyUI Canvas] 画布尚未加载完成，同步存盘拒绝（防空快照覆盖原文件）: ' + filePath);
                    return false;
                }
                // 模块卸载接受入队，随后用 waitForWrites 确认结果。切画布须返回同步落盘状态。
                if (_graphWrites.has(_graphKey(filePath))) return save() && !!(opts && opts.allowQueued);
                if (global.AEFS && global.AEFS.writeFileSync) { return saveSync(); }
                return save();
            }
            return true;
        }

        async function waitForWrites() {
            await Promise.all(Array.from(_writesInFlight.values()).concat(Array.from(_removalsInFlight)));
            return !_writesInFlight.size && !_removalsInFlight.size && !_failedWrites.size;
        }

        async function retryFailedWrites() {
            for (var entry of _failedWrites.values()) {
                var key = _graphKey(entry.target);
                if (_graphWrites.has(key)) continue;
                if (entry.target === filePath && dirty) {
                    if (!save()) return false;
                } else if (!_queueSnapshot(entry.target, entry.content, null)) return false;
            }
            return waitForWrites();
        }

        // 删除接在同一文件的最后一次写入之后，卸载与迁移都会等待这次清理。
        async function _loadedVersion(path) {
            try {
                var key = _graphKey(path);
                if (_failedOriginals.has(key) && _failedOriginals.get(key) === undefined) return null;
                var original = _failedOriginals.has(key) ? _failedOriginals.get(key)
                    : key === _graphKey(filePath) ? _source.original : undefined;
                var attempted = _lastAttempt.get(key);
                var version = await global.AEFS.realpathAsync(path, { fileVersion: true });
                if (version && (original !== undefined || attempted !== undefined)) {
                    var current = await _readOriginal(path);
                    if (typeof current !== 'string' || (current !== original && current !== attempted)) return null;
                }
                return version;
            } catch (_) { return null; }
        }

        // 从确认框打开到登记落盘，只接受原件或这期间由本进程发布的后续版本。
        function captureCanvasFile(path) {
            var key = _graphKey(path);
            var before = _publishedVersions.get(key), initial = _loadedVersion(path);
            return function () {
                var latest = _publishedVersions.get(key);
                return latest && latest !== before ? latest : initial;
            };
        }

        function deleteCanvasFile(path, registrySaved, capture) {
            if (!path || !/[\\/]nodegen[\\/]canvas_[a-z0-9_-]+\.json$/i.test(path)) return Promise.resolve(false);
            var key = _graphKey(path);
            if (_pendingDeletes.has(key)) return Promise.resolve(false);
            var pending = {};
            var removal = _queueDelete(path, registrySaved, capture || captureCanvasFile(path), pending);
            _removalsInFlight.add(removal);
            removal.then(function () {
                _removalsInFlight.delete(removal);
                if (pending.registered) {
                    _failedWrites.delete(key);
                    _failedOriginals.delete(key);
                    _lastAttempt.delete(key);
                    _damagedOriginals.delete(key);
                }
            });
            return removal;
        }

        async function flushForMigration() {
            if (_loading || _writeBlocked()) return false;
            var target = filePath;
            var revision = _loadRevision;
            if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
            if (_failedDeletes.size && !await checkCanvasDeletes()) return false;
            if (!await retryFailedWrites() || revision !== _loadRevision || target !== filePath || _loading || _writeBlocked()) return false;
            if (dirty && (!save() || !await waitForWrites())) return false;
            var seq = _dirtySeq;
            function unchanged() {
                return target === filePath && revision === _loadRevision && seq === _dirtySeq
                    && canEdit() && !dirty && !_writesInFlight.size && !_removalsInFlight.size && !_failedWrites.size && !_failedDeletes.size;
            }
            return unchanged() && unchanged;
        }

        return {
            serializeForSave: serializeForSave,
            // 历史栈专用浅快照（一次序列化由 canvasHistory.push 完成）
            snapshotForHistory: snapshotForHistory,
            applyToGraph: applyToGraph,
            save: save,
            saveSync: saveSync,
            load: load,
            markDirty: markDirty,
            markDirtySilent: markDirtySilent,
            flush: flush,
            waitForWrites: waitForWrites,
            retryFailedWrites: retryFailedWrites,
            captureCanvasFile: captureCanvasFile,
            deleteCanvasFile: deleteCanvasFile,
            flushForMigration: flushForMigration,
            // 收口：卸载专用同步落盘（canvasIndex beforeunload 钩子调用）
            flushSyncNow: flushSyncNow,
            setGroupsRef: setGroupsRef,
            setOnDirty: setOnDirty,
            setFile: setFile,
            getFile: getFile,
            // 读失败态查询/未就绪置位——canvasIndex 据此中止渲染并保持只读
            isReadFailed: isReadFailed,
            getCleanupRevision: function () {
                return canEdit() && !dirty && !_writesInFlight.size && !_removalsInFlight.size && !_failedWrites.size && !_failedDeletes.size ? _dirtySeq : null;
            },
            canEdit: canEdit,
            getReadError: getReadError,
            setReadOnly: setReadOnly,
            // 粒度修正：损坏文件已备份后的文件级锁复位（模块级 _readOnly 下无效）
            clearReadFailure: clearReadFailure
        };
    }

    global.AEComfyUI = global.AEComfyUI || {};
    global.AEComfyUI.createNodegenStore = createNodegenStore;
    global.AEComfyUI.checkCanvasDeletes = checkCanvasDeletes;
    // 原子写/损坏备份助手导出——canvasIndex 的 canvases.json 注册表复用
    // （本文件先于 canvasIndex.js 加载，见 scripts.manifest.js 顺序）
    global.AEComfyUI.atomicWriteFile = atomicWriteFile;
    global.AEComfyUI.backupCorruptFile = backupCorruptFile;
})(window);
