// petMemory.js — 桌宠独立记忆系统（LLM function calling 触发写入）
(function (global) {
    'use strict';

    var MEMORY_FILE = 'deepseekPet/memories.json';
    var _memories = [];
    var _writeTimer = null;
    var _writeInFlight = 0;
    var _revision = 0;
    var _savedRevision = 0;
    var _original;
    var _writeChain = Promise.resolve();
    // 三态读取的「读失败态」——readFileResult/复核判定为通道故障（拿不到，
    // 而非文件不存在）时置位，此后拒绝一切覆盖写（见 _persist），防空记忆态把读不出的
    // 原文件整包覆盖。提示走既有 AEToast 通道一次（不新增 UI 组件）
    var _readFailed = false;
    var _readFailNotified = false;
    // 写失败的「一次用户可见提示」标志——_persist 防抖异步写失败若仅
    // console.warn（_atomicWriteFile resolve false 被忽略），LLM save_memory 回执仍
    // success，重启后记忆丢失且用户无感知。置位后本次会话只弹一次（与读失败同款）。
    var _writeFailNotified = false;

    function createMemory(eventBus) {
        var _loadPromise = null;
        var _loading = false;

        function init() {
            _loading = true;
            _loadPromise = _loadFromDisk().then(function () { _loading = false; });
            return _loadPromise;
        }

        function whenReady() {
            return _loadPromise || Promise.resolve();
        }

        function recoverForMigration() {
            if (_loading) return whenReady();
            if (_readFailed) return init();
        }

        function _getDataDir() {
            if (global.AEShared && typeof global.AEShared.getDataDir === 'function') {
                return global.AEShared.getDataDir().dir;
            }
            return '';
        }

        function _getFilePath() {
            var dir = _getDataDir();
            if (!dir) return null;
            return dir.replace(/\\/g, '/') + '/' + MEMORY_FILE;
        }

        // 写入回执和立即回读都失败时，下一次提交前只接受原文或上次实际送出的内容。
        var _unconfirmed = Object.create(null);
        function _prepareWrite(filePath, content, original, observed) {
            var last = _unconfirmed[filePath];
            if (last) {
                if (observed === last.content) original = last.content;
                else if (observed === last.original) original = last.original;
                else return null;
            }
            _unconfirmed[filePath] = { original: original, content: content };
            return original === null ? { exclusive: true } : { atomic: true, expectedContent: original };
        }

        async function _atomicWriteFile(filePath, content, original) {
            try {
                var prior = _unconfirmed[filePath] && AEFS.readFileResult && await AEFS.readFileResult(filePath);
                var observed = prior && prior.ok ? prior.data : prior && prior.error && prior.error.code === 'NOT_FOUND' ? null : undefined;
                var options = _prepareWrite(filePath, content, original, observed);
                if (!options) return false;
                if (await AEFS.writeFile(filePath, content, options) !== true) {
                    if (original === content || !AEFS.readFileResult) return false;
                    var read = await AEFS.readFileResult(filePath);
                    if (!read || !read.ok || read.data !== content) return false;
                }
                delete _unconfirmed[filePath];
                return true;
            } catch (_) { return false; }
        }

        function _backupCorruptFile(filePath, raw) {
            var corruptBakPath = filePath + '.corrupt-' + Date.now() + '-' + Math.random().toString(36).slice(2);
            var backup = AEFS.writeFile(corruptBakPath, raw, { exclusive: true });
            return backup.then(function (ok) {
                if (!ok) return false;
                console.warn('[petMemory] 损坏文件已备份到: ' + corruptBakPath);
                return true;
            }).catch(function (e) {
                console.warn('[petMemory] 损坏文件备份失败: ' + e);
                return false;
            });
        }

        // ── 三态读取（readFileResult 优先）──
        // AEFS.readFile 把「文件不存在」与「通道故障」都折叠成 null，二者一律按
        // 「首次运行」继续用空内存；此后任何写触发（save 防抖 2s / destroy flush）都会把
        // 空记忆整包覆盖读不出的原文件，记忆不可恢复（无 .corrupt 备份）。三态判据：
        // ok → 正常解析；NOT_FOUND → 首次运行旧语义（可写）；CHANNEL_FAILURE/REJECTED/
        // 通道异常（拿不到/无法判定）→ 读失败态，拒绝覆盖写。旧式 AEFS（无 readFileResult，
        // 测试 mock/降级环境）：readFile 折叠 null 后用 existsResult（或 exists 折叠布尔）
        // 复核——文件在却读不出即通道故障；复核原语也不可用（无法判定）同样按读失败态
        // 处理（保守：宁可拒绝写不可覆盖原文件）
        function _readFileTriState(p) {
            if (typeof AEFS.readFileResult === 'function') {
                return AEFS.readFileResult(p).then(function (r) {
                    if (r && r.ok === true) return { status: 'ok', content: r.data };
                    if (r && r.error && r.error.code === 'NOT_FOUND') return { status: 'notfound' };
                    return { status: 'failed', message: (r && r.error && r.error.message) || 'readFileResult 失败' };
                }, function (e) { return { status: 'failed', message: (e && e.message) || String(e) }; });
            }
            if (typeof AEFS.readFile !== 'function') return Promise.resolve({ status: 'failed', message: 'AEFS.readFile 不可用' });
            return AEFS.readFile(p).then(function (content) {
                // 空串是「成功读到 0 字节文件」而非失败（readFile 契约：失败恒 null）
                if (content !== null && content !== undefined) return { status: 'ok', content: content };
                if (typeof AEFS.existsResult === 'function') {
                    return AEFS.existsResult(p).then(function (r) {
                        if (r && r.ok === true) return { status: 'failed', message: '文件存在但读取为空（通道故障）' };
                        if (r && r.error && r.error.code === 'NOT_FOUND') return { status: 'notfound' };
                        return { status: 'failed', message: (r && r.error && r.error.message) || 'existsResult 失败' };
                    }, function (e) { return { status: 'failed', message: (e && e.message) || String(e) }; });
                }
                if (typeof AEFS.exists === 'function') {
                    return AEFS.exists(p).then(function (ex) {
                        return ex ? { status: 'failed', message: '文件存在但读取为空（通道故障）' } : { status: 'notfound' };
                    }, function (e) { return { status: 'failed', message: (e && e.message) || String(e) }; });
                }
                // 无任何存在性复核通道：无法判定「真没有」还是「拿不到」——按读失败态
                // 保守处理（宁可拒绝写不可覆盖原文件）
                return { status: 'failed', message: 'readFile 返回空且无存在性复核通道（无法判定）' };
            }, function (e) { return { status: 'failed', message: (e && e.message) || String(e) }; });
        }

        // 读失败态置位 + 一次用户可见提示（既有 AEToast 通道，不新增 UI 组件）
        function _markReadFailed(message) {
            _readFailed = true;
            console.warn('[petMemory] memories.json 读取失败（' + message + '），进入保护态：本次会话拒绝覆盖写盘，原文件保留');
            if (_readFailNotified) return;
            _readFailNotified = true;
            if (global.AEToast && typeof global.AEToast.warn === 'function') {
                try { global.AEToast.warn(AEI18n.t('桌宠记忆读取失败，已暂停保存以免覆盖原文件（请重启面板或检查 Bridge 连接后重试）')); } catch (_) {}
            }
        }

        // 写失败一次性可见提示（与 _markReadFailed 同款通道）——异步原子写
        // resolve false / reject 时调用；防抖重试每次失败都调，但只弹一次，不打扰用户。
        function _markWriteFailed(message) {
            console.warn('[petMemory] memories.json 写入失败（' + message + '），新记忆可能无法持久化');
            if (_writeFailNotified) return;
            _writeFailNotified = true;
            if (global.AEToast && typeof global.AEToast.error === 'function') {
                try { global.AEToast.error(AEI18n.t('桌宠记忆保存失败，新记忆可能无法持久化（请检查 Bridge 连接或存储空间）')); } catch (_) {}
            }
        }

        function _loadFromDisk() {
            var p = _getFilePath();
            if (!p || typeof AEFS === 'undefined') return Promise.resolve();
            if (typeof AEFS.readFileResult !== 'function' && typeof AEFS.readFile !== 'function') return Promise.resolve();
            return _readFileTriState(p).then(function (res) {
                if (res.status === 'failed') {
                    // 通道故障/拒绝：置读失败态（拒绝覆盖写）；连读都读不到故无法留
                    // .corrupt 备份（对齐定稿修复的「跳过备份」分支）
                    _markReadFailed(res.message);
                    return;
                }
                _original = res.status === 'notfound' ? null : res.content;
                if (res.status === 'notfound') {
                    _readFailed = false;
                    _readFailNotified = false;
                    return;
                }
                try {
                    var loaded = JSON.parse(res.content);
                    if (!Array.isArray(loaded)) throw new Error('Invalid memories');
                    // 加载期间可能有新 save，合并而非覆盖
                    if (Array.isArray(loaded) && loaded.length > 0) {
                        _memories = loaded.concat(_memories);
                    }
                    _readFailed = false;
                    _readFailNotified = false;
                } catch (e) {
                    if (_readFailed) return;
                    // JSON 损坏不得静默吞掉（对齐 petHistory 的处理）：
                    // 否则每次启动记忆全部静默失效、无任何反馈，且损坏文件
                    // 不会被重写修复——告警 + 安排重写，下次启动恢复正常加载
                    console.warn('[petMemory] memories.json parse failed, resetting: ' + e);
                    // 重写前先把损坏原件改名备份（memories.json.corrupt-<时间戳>），
                    // 否则空记忆覆盖回原路径后原件不可恢复；备份 settle 后再安排重写
                    return _backupCorruptFile(p, res.content).then(function (ok) {
                        if (!ok) return _markReadFailed('损坏文件备份失败');
                        _scheduleWrite();
                    });
                }
            }).catch(function (e) {
                // 意外异常也按读失败处理（保守——宁可拒绝写不可覆盖原文件）
                _markReadFailed((e && e.message) || String(e));
            });
        }

        function _syncAtomicWrite(filePath, dir, content) {
            if (typeof AEFS.writeFileSync !== 'function') return false;
            try { if (typeof AEFS.mkdirSync === 'function') AEFS.mkdirSync(dir); } catch (_) {}
            try {
                var observed = _unconfirmed[filePath] && AEFS.readFileSync && AEFS.readFileSync(filePath, { quietNotFound: true });
                var options = _prepareWrite(filePath, content, _original, observed);
                if (!options) return false;
                if (AEFS.writeFileSync(filePath, content, options) !== true &&
                    (_original === content || !AEFS.readFileSync || AEFS.readFileSync(filePath, { quietNotFound: true }) !== content)) return false;
                delete _unconfirmed[filePath];
                return true;
            } catch (_) { return false; }
        }

        function _persist(sync, opts) {
            if (!_readFailed && _savedRevision === _revision) return true;
            var p = _getFilePath();
            if (!p || typeof AEFS === 'undefined' || !AEFS.writeFile) return false;
            if (_readFailed) {
                console.warn('[petMemory] 读取失败态：拒绝覆盖写 memories.json（原文件内容未读到，写回会清空记忆）');
                return false;
            }
            var dir = p.substring(0, p.lastIndexOf('/'));
            // JSON.stringify 加 try/catch 防止循环引用抛错
            var dataStr;
            try {
                dataStr = JSON.stringify(_memories);
            } catch (e) {
                console.warn('[petMemory] JSON.stringify failed: ' + e);
                _markWriteFailed('JSON 序列化失败');
                return false;
            }
            var revision = _revision;
            if (sync && !_writeInFlight && _syncAtomicWrite(p, dir, dataStr)) {
                _original = dataStr;
                _savedRevision = revision;
                return true;
            }
            if (opts && opts.migration) return false;
            _writeInFlight++;
            _writeChain = _writeChain.then(async function () {
                if (revision <= _savedRevision) return;
                await AEFS.mkdir(dir);
                if (!await _atomicWriteFile(p, dataStr, _original)) return _markWriteFailed('写盘未成功');
                _original = dataStr;
                _savedRevision = revision;
            }).catch(function (e) {
                console.warn('[petMemory] write to disk failed: ' + e);
                _markWriteFailed((e && e.message) || String(e));
            }).finally(function () { _writeInFlight--; });
            return false;
        }

        function _scheduleWrite() {
            _revision++;
            if (_writeTimer) clearTimeout(_writeTimer);
            var timer = setTimeout(async function () {
                if (_loading) {
                    await whenReady();
                    if (_writeTimer === timer) _scheduleWrite();
                    return;
                }
                _writeTimer = null;
                _persist(false);
            }, 2000);
            _writeTimer = timer;
        }

        // 面板卸载前落盘（main.js beforeunload → petIndex.flush → controller.flush）：
        // 取消防抖窗口并同步写（AEFS.writeFileSync → renameFileSync 原子落位，见 _persist）。
        // 不清 _memories 内存态、不置销毁标志——beforeunload 可能被取消（用户取消关闭
        // 面板），模块须保持可用（对齐 engine/bootstrap.js sessionStore.flush 语义）。
        // 边界：同步通道不可用时回落异步写，能否在卸载窗口内完成取决于异步通道；
        // 若防抖已触发、异步写仍在途，同步写可能与其迟到完成乱序（卸载窗口极窄，
        // 模块无写链，重排风险与既有并发写同级）
        function flush(opts) {
            if (_loading) return false;
            if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
            return _persist(true, opts);
        }

        function save(content, tags, importance) {
            return new Promise(function (resolve) {
                // 类型校验：LLM 工具调用可能传非字符串 content，强制转字符串避免后续 search 抛错
                var safeContent = (content == null) ? '' : String(content);
                var safeTags = Array.isArray(tags) ? tags.filter(function (t) { return typeof t === 'string'; }) : [];
                var entry = {
                    id: 'mem_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
                    content: safeContent,
                    tags: safeTags,
                    importance: importance || 'medium',
                    createdAt: new Date().toISOString(),
                    source: 'llm'
                };
                _memories.push(entry);
                _scheduleWrite();
                eventBus.emit('memory:saved', { entry: entry });
                resolve(entry);
            });
        }

        function deleteMem(id) {
            return new Promise(function (resolve) {
                for (var i = _memories.length - 1; i >= 0; i--) {
                    if (_memories[i].id === id) {
                        _memories.splice(i, 1);
                        _scheduleWrite();
                        eventBus.emit('memory:deleted', { id: id });
                        resolve(true);
                        return;
                    }
                }
                resolve(false);
            });
        }

        function search(query) {
            if (!query) return _memories.slice();
            var lower = String(query).toLowerCase();
            return _memories.filter(function (m) {
                // 防御性：旧数据可能存在 content/tags 为 null，避免抛 TypeError 中断循环
                if (m.content && typeof m.content === 'string' && m.content.toLowerCase().indexOf(lower) >= 0) return true;
                if (Array.isArray(m.tags)) {
                    for (var i = 0; i < m.tags.length; i++) {
                        if (typeof m.tags[i] === 'string' && m.tags[i].toLowerCase().indexOf(lower) >= 0) return true;
                    }
                }
                return false;
            });
        }

        function getAll() { return _memories.slice(); }

        function getHighImportance() {
            return _memories.filter(function (m) { return m.importance === 'high'; });
        }

        function getByTag(tag) {
            if (!tag) return _memories.slice();
            return _memories.filter(function (m) {
                return Array.isArray(m.tags) && m.tags.indexOf(tag) >= 0;
            });
        }

        function getAllTags() {
            var tags = {};
            for (var i = 0; i < _memories.length; i++) {
                // Array.isArray 防御：旧数据 tags 可能为字符串（遍历字符）或 null（抛 TypeError）
                if (Array.isArray(_memories[i].tags)) {
                    for (var j = 0; j < _memories[i].tags.length; j++) {
                        tags[_memories[i].tags[j]] = true;
                    }
                }
            }
            return Object.keys(tags);
        }

        function destroy() {
            // 先 flush 防抖窗口内未落盘的记忆，再清理定时器（flush 内部已处理异常，
            // 无同步通道时回落异步）；读失败态下 flush 拒绝覆盖写
            flush();
            if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
            _memories = [];
        }

        return {
            init: init,
            whenReady: whenReady,
            recoverForMigration: recoverForMigration,
            getMigrationRevision: function () { return _readFailed || _writeInFlight ? null : _revision; },
            save: save,
            delete: deleteMem,
            search: search,
            getAll: getAll,
            getHighImportance: getHighImportance,
            getByTag: getByTag,
            getAllTags: getAllTags,
            flush: flush,
            destroy: destroy
        };
    }

    global.AEDeepseekPet = global.AEDeepseekPet || {};
    global.AEDeepseekPet.createMemory = createMemory;
})(window);
