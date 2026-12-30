(function (global) {

    // 会话消息「读失败」哨兵——区别于 load 返回 null（文件不存在=新会话 /
    // JSON 损坏=留 .corrupt 备份后按空处理的既有语义）：文件在但读不出（读取通道
    // reject / 返回空）时 load 返回本对象，调用方（controller.switchSession /
    // appendTo）据此中止切换/拒绝追加起步，防止「按空会话导入→切走时整包覆盖」
    // 把原会话文件静默清空。
    var SESSION_READ_FAILED = { __readFailed: true };

    // ── ② 会话消息落盘失败的用户可见提示（跨 store 实例共享）──
    // 病灶：_doSave 对消息文件写失败只 resolve(false) 且无人检查，界面一切正常；
    // 关面板重开发现自上次成功写盘以来的整段对话消失。修复后写失败经返回值上报
    // （saveNow/appendTo/flush 透传），并由本模块直接给一次可见 toast（AEToast 是
    // 全局提示通道，无需调用方接线）。去重策略：同一错误连续发生只提示一次
    // （2s 窗口兜底多 store/多路径短时连弹）；成功写入即清除失败标记，下次失败
    // 可再提示一次。仅提示，不自动重试、不中断对话流程（失败不 reject）。
    var SAVE_FAILURE_TOAST_DEDUPE_MS = 2000;
    var _saveFailureToastAt = 0;

    function _noteSaveFailure() {
        var now = Date.now();
        if (_saveFailureToastAt && (now - _saveFailureToastAt) < SAVE_FAILURE_TOAST_DEDUPE_MS) return;
        _saveFailureToastAt = now;
        try {
            if (global.AEToast && typeof global.AEToast.show === 'function') {
                global.AEToast.show(AEI18n.t('会话保存失败（磁盘空间/文件占用/权限），本次内容可能未落盘，请检查后重试'), 'error', { autoHideMs: 6000 });
            }
        } catch (_) {}
        console.warn('[SessionStore] 会话消息写入失败（已向用户提示，未自动重试）');
    }

    function _clearSaveFailure() {
        // 清除失败标记：恢复成功后再次失败可再提示一次
        _saveFailureToastAt = 0;
    }

    async function _atomicWriteJson(fs, filePath, content, original, onPublished) {
        var options = { atomic: true };
        if (onPublished) options.onPublished = onPublished;
        if (original) {
            if (original.status === 'missing') options.exclusive = true;
            else if (original.status === 'ok' && typeof original.text === 'string') options.expectedContent = original.text;
            else return false;
            if (original.expectedVersion) options.expectedVersion = original.expectedVersion;
        }
        try { return await fs.writeFile(filePath, content, options) === true; }
        catch (_) { return false; }
    }

    // ── ① mode 白名单 + 未命中时**显式失败** ──
    // mode 是会话落盘的唯一命名空间维度（`<数据Dir>/agent/sessions/<mode>/` 与
    // `<mode>_index.json` 由它拼出）。未命中白名单即硬失败：团队模式
    // （team-director / team-ae / team-glsl / team-asset）的 mode 一旦拼错，四条 lane 的会话会写进
    // Script 的目录与索引——真机表现是「团队会话出现在 Script 列表里」且**没有任何报错信号**，
    // 两个模式的会话互相串台且极难定位。现改为显式失败（工厂内直接抛错：拿不到 store 实例，
    // 也就不可能落到别家命名空间），错误对象带 code/mode/allowed 三个字段供程序化识别，
    // 抛之前先经注入的告警通道留一行痕。
    // 为什么抛错而不是返回失败对象：三处生产调用点（engine/bootstrap.js:1136 / :1141 / :1148、
    // comfyui/canvas/canvasIndex.js:5062）全是字面量 mode 且**不检查返回值**——返回失败对象
    // 只会在后续调用点退化成更难懂的 TypeError，或者更糟：一个看似可用、实际到处 no-op 的 store。
    // 既有合法 mode 的行为逐字节不变（白名单成员直接通过，命名空间拼接仍是 :127-128 那两行）。
    // 'team-asset' 是第四条 lane（美术执行）的 mode：显式映射，与 lane id 'asset-gen' 不同名——
    // 不能靠 'team-' + laneId 拼（那会得到 team-asset-gen，不在白名单 ⇒ 工厂硬失败）。
    var _ALLOWED_MODES = {
        'script': true, 'agent': true, 'shader': true, 'comfyui': true,
        'team-director': true, 'team-ae': true, 'team-glsl': true, 'team-asset': true
    };

    // 清扫同时覆盖已装配会话和磁盘上的未装配会话、无索引消息及归档。扫描不创建 store。
    async function collectChatImgRefs(stores, root, getStores) {
        var active = Array.isArray(stores) ? stores.slice() : [stores];
        var refs = Object.create(null);
        var scanned = new Set();
        var fs = global.AEFS;
        function addMessages(messages) {
            if (messages === null) return;
            if (!Array.isArray(messages) || messages.__readFailed) throw new Error('Unreadable messages');
            for (var msg of messages) {
                if (!msg || typeof msg !== 'object') throw new Error('Invalid message');
                for (var images of [msg.images, msg.visibleImages, msg.detailImages]) {
                    if (images == null) continue;
                    if (!Array.isArray(images)) throw new Error('Invalid images');
                    for (var image of images) {
                        if (typeof image !== 'string') throw new Error('Invalid image path');
                        if (/^data:/i.test(image)) continue;
                        var name = image.split(/[\\/]/).pop().toLowerCase();
                        if (name.startsWith('chat_img_')) refs[name] = true;
                    }
                }
            }
        }
        async function scanStore(store) {
            var sessions = store.listSessions();
            if (!Array.isArray(sessions)) throw new Error('Invalid sessions');
            var dir = store.getSessionsDir && store.getSessionsDir().replace(/\\/g, '/');
            for (var session of sessions) {
                if (!session || !session.id || /[\\/:]/.test(session.id)) throw new Error('Invalid session');
                var main = await store.load(session.id, { scan: true });
                var archive = await store.loadArchive(session.id, { scan: true });
                addMessages(main);
                addMessages(archive);
                if (dir && main) scanned.add(dir + '/' + session.id + '.json');
                if (dir && archive) scanned.add(dir + '/' + session.id + '.archive.json');
            }
        }
        async function scanMode(mode) {
            var base = root.replace(/\\/g, '/').replace(/\/+$/, '');
            var dir = base + (mode === 'comfyui' ? '/comfyui' : '/agent') + '/sessions/' + mode;
            var list = await fs.listFilesResult(dir, { quiet: true });
            if (list && list.ok === false && list.error && list.error.code === 'NOT_FOUND') return;
            if (!list || list.ok !== true || !Array.isArray(list.data)) throw new Error('Unreadable sessions');
            for (var name of list.data) {
                if (!name || typeof name !== 'string' || /[\\/:]/.test(name)) throw new Error('Invalid filename');
                var source = name.replace(/\.(?:tmp|bak|recovery-[\w-]+|corrupt(?:-[\w-]+)?\.bak)$/i, '');
                if (!/\.json$/i.test(source) || /\.(?:tokens|plan)\.json$/i.test(source)) continue;
                var file = dir + '/' + name;
                if (scanned.has(file)) continue;
                var result = await fs.readFileResult(file);
                if (!result || result.ok !== true) throw new Error('Unreadable history');
                var parsed = JSON.parse(result.data);
                if (!parsed || !Array.isArray(parsed.messages)) throw new Error('Invalid history');
                addMessages(parsed.messages);
            }
        }
        try {
            if (!active.length) return null;
            await Promise.all(active.map(function (s) { return s.whenReady ? s.whenReady() : true; }));
            var versions = active.map(function (s) { return s.getWriteRevision && s.getWriteRevision(); });
            function isCurrent() {
                var current = getStores ? getStores() : active;
                return (!root || global.AEShared.getDataDir().dir === root) && current.length === active.length &&
                    active.every(function (s, i) {
                        return current[i] === s && (!s.isIndexReadFailed || !s.isIndexReadFailed()) &&
                            (!s.canScanImages || s.canScanImages()) &&
                            (!s.getWriteRevision || s.getWriteRevision() === versions[i]);
                    });
            }
            if (!isCurrent()) return null;
            await Promise.all(active.map(scanStore));
            if (root) await Promise.all(Object.keys(_ALLOWED_MODES).map(scanMode));
            if (!isCurrent()) return null;
            Object.defineProperty(refs, 'isCurrent', { value: isCurrent });
            return refs;
        } catch (_) { return null; }
    }

    function assertSupportedMode(mode, warn) {
        if (_ALLOWED_MODES[mode]) return;
        var allowed = Object.keys(_ALLOWED_MODES);
        if (typeof warn === 'function') {
            warn('[SessionStore] 非法 mode "' + String(mode) + '"：拒绝创建 store（不再静默回落 script）。允许：' + allowed.join(' / '));
        }
        var err = new Error('[SessionStore] 非法 mode "' + String(mode) + '"（允许：' + allowed.join(' / ') + '）');
        err.code = 'INVALID_SESSION_MODE';
        err.mode = mode;
        err.allowed = allowed;
        throw err;
    }

    // 告警通道：opts.onWarn → opts.log → console.warn（缺省）。注入方自己抛错一律吞掉——
    // 告警是观测手段，不该反过来打断会话链路（损坏/非法 mode 两条新信号走它，
    // 既有告警保持各自的 console.warn 原样，不动既有留痕口径）。
    function _mkWarn(opts) {
        var sink = (typeof opts.onWarn === 'function') ? opts.onWarn
            : ((typeof opts.log === 'function') ? opts.log : null);
        if (!sink) return function (msg) { console.warn(msg); };
        return function (msg) { try { sink(msg); } catch (_) {} };
    }

    function createSessionStore(options) {
        var opts = options || {};
        var fs = opts.fs;
        var dataDir = opts.dataDir || 'agent';
        var mode = opts.mode || 'script';
        var _warn = _mkWarn(opts);
        // mode 白名单校验：既防 mode 含 ../ 等特殊字符导致路径越界，也防「团队 mode 拼错」
        // 落进别家命名空间（未命中 = 显式失败，见 assertSupportedMode 注释）
        assertSupportedMode(mode, _warn);
        var debounceMs = opts.debounceMs !== undefined ? opts.debounceMs : 2000;
        // 上下文压缩归档（早期消息副本）上限：超过则丢弃最旧的，防磁盘/token 无限增长
        var maxArchiveMessages = opts.maxArchiveMessages !== undefined ? Number(opts.maxArchiveMessages) : 500;

        var sessionsDir = dataDir + '/sessions/' + mode;
        var indexFile = dataDir + '/sessions/' + mode + '_index.json';

        var _index = null;
        var _writeTimer = null;
        var _pendingSave = null;
        var _ready = false;
        var _readyPromise = null;
        // 已删除会话 id 集合（仅内存态）：阻断 deleteSession 之后仍在途/新发起的
        // 直写（appendTo/saveNow/saveArchive 链）复写已删会话文件。id 含时间戳+随机
        // 段，新建会话不会与已删 id 碰撞；重启后集合清空（磁盘索引亦无该会话）。
        var _deletedIds = {};
        var _deletions = Object.create(null);
        var _failedDeletes = Object.create(null);
        // 最近一次 load(id) 是否返回读失败哨兵（__readFailed）——flushSync **与 _doSave** 消费：
        // 读不出的消息文件是唯一副本，任何整包写（同步兜底 / 防抖 save / 直写链）都不得覆盖。
        // 正常读到/确认不存在（含损坏已备份的 null）会清除该标记。
        // 每条写入路径都必须读该标记：只挡防抖那一条
        // 路 ⇒ switchSession 的直写、自动压缩落盘、清空对话三条路仍能把「读不出的唯一副本」覆盖掉。
        var _readFailedIds = {};
        // 每个 id 只告警一次（用户/排障要看得见「这个会话没在写盘」，又不能刷屏）
        var _readFailedWarned = {};

        // ── 损坏会话保护态（消除 `.corrupt → null` 与 `__readFailed` 的不对称）──
        // 不对称之处：读通道失败（__readFailed 哨兵）会阻断覆盖性写入，而 **JSON 解析失败**
        // 只是留一份 .corrupt-<ts>.bak 后按「空会话」返回 null——调用方照常当新会话导入，
        // 下一条消息触发的防抖 save 立刻用空/新内容整包覆盖原文件：用户的会话在界面上被
        // **静默清空**（副本在磁盘上，但用户在面板里看不到、也拿不回来）。
        // 现在损坏侧补上同款防线（按 id 记，与 _readFailedIds 同构）：
        //   · 读到损坏（JSON.parse 失败，已留 .corrupt 副本）→ 本 id 进保护态，索引条目打
        //     `__corrupt: true`（可观测，经 getSession(id).__corrupt 读），并给**一次**告警；
        //   · 保护态下 _doSave / flushSync 拒绝**空内容**写入（返回 false + 一次告警）——
        //     「空会话覆写」正是静默清空那一步；
        //   · **非空**内容照常写入（用户此后新发的消息必须能落盘，否则保护态本身变成另一种
        //     静默丢数据），写入成功后解除保护态（磁盘上已是一份合法 JSON），索引上的
        //     __corrupt 一并撤下。
        // 合法 JSON 但无 messages 数组时普通读取仍返回 null。追加和迁移重试需要覆盖原件，
        // 因此读取时将这种结构异常视为失败，不允许从空档起步。
        var _corruptIds = {};
        var _corruptWarned = {};
        var _corruptBlockWarned = {};
        var _corruptRaw = {};   // 已留副本的损坏原文（同一份原文只留一份副本，见 _backupCorruptOnce）

        // 同一索引的写入按快照提交顺序执行。
        var _indexWriteQueue = Promise.resolve();
        var _writeRevision = 0;
        var _indexBackup = Promise.resolve();
        var _auxWriteChains = {};
        var _auxSnapshots = {};
        var _retryWrites = Object.create(null);
        var _failedOriginals = Object.create(null);
        var _loadedOriginals = Object.create(null);
        var _attempted = Object.create(null);
        var _deleteCaptures = Object.create(null);

        function _observePublication(file) {
            function observe(version) {
                observe.version = version;
                var capture = _deleteCaptures[file];
                if (capture && version) capture.published = version;
            }
            return observe;
        }

        function _recordSaved(file, text, version) {
            _loadedOriginals[file] = { status: 'ok', text: text };
            if (version) _loadedOriginals[file].expectedVersion = version;
            delete _failedOriginals[file];
            delete _attempted[file];
        }

        function _expectedOriginal(file, current) {
            if (current.status === 'ok' && current.text === _attempted[file]) _recordSaved(file, current.text);
            return _failedOriginals[file] || _loadedOriginals[file];
        }
        var _syncEpoch = Object.create(null);

        // 只有当前链尾的失败仍需迁移重试。消息和归档的待合并内容由各自的串行任务维护，
        // 这里仅登记重试入口，避免在新写入、显式清空或删除后重放过期任务。
        function _trackWrite(chains, file, run, retry) {
            delete _retryWrites[file];
            function finish(ok) {
                if (ok === false && chains[file] === tail) _retryWrites[file] = retry;
                return ok;
            }
            var tail = run.then(finish, function () { return finish(false); });
            chains[file] = tail;
            return run;
        }

        function _generateId() {
            var ts = Date.now();
            var rand = Math.random().toString(36).slice(2, 8);
            return 'sess_' + ts + '_' + rand;
        }

        // ── 三态文本读（区分「确定不存在」/「拿不到」/「拿到了」）──
        // init/saveArchive/loadPlan/loadArchive 的读必须区分三种结果，不能用
        // 折叠版（读失败与文件不存在都得 null/falsy）——读失败被当「无索引/空旧档」，
        // 随后的覆盖写把磁盘上唯一一份数据永久清掉。readFileResult（真实 AEFS，
        // client/shared/aefs.js:1102）按 Result 三态判定：ok=读得、NOT_FOUND=真没有、
        // 其余（CHANNEL_FAILURE/REJECTED）=拿不到。旧式 fs（测试 mock/旧 AEFS）无
        // readFileResult 时退回原折叠语义（null=缺失、reject=失败），行为不变。
        function _readTextTri(file) {
            if (typeof fs.readFileResult === 'function') {
                return fs.readFileResult(file).then(function (r) {
                    if (r && r.ok === true) return { status: 'ok', text: r.data };
                    if (r && r.error && r.error.code === 'NOT_FOUND') return { status: 'missing' };
                    return { status: 'failed' };
                }, function () { return { status: 'failed' }; });
            }
            var readFn = (typeof fs.readFileAsync === 'function') ? fs.readFileAsync : fs.readFile;
            if (typeof readFn !== 'function') return Promise.resolve({ status: 'failed' });
            return readFn.call(fs, file).then(function (raw) {
                return raw ? { status: 'ok', text: raw } : { status: 'missing' };
            }, function () { return { status: 'failed' }; });
        }

        // 读失败哨兵（对齐 load 的 __readFailed 约定）：文件在但读不出/解析不了。
        // loadPlan/loadArchive 的消费方据此把「读不出」与「尚无归档/空计划」分开。
        function _readFailedSentinel() { return { __readFailed: true }; }

        // 只为未落盘的整份快照保留原件。读取失败或盘面已变化时，保留冲突两端。
        async function _writeSnapshot(file, payload, epoch) {
            function superseded() { return epoch !== undefined && epoch !== (_syncEpoch[file] || 0); }
            var original = _failedOriginals[file] || _loadedOriginals[file];
            var current;
            try { current = await _readTextTri(file); } catch (_) { current = { status: 'failed' }; }
            if (current.status === 'failed' && (!original || original.status !== 'ok') && await _confirmedMissing(file)) {
                current = { status: 'missing' };
                original = current;
            }
            if (superseded()) return true;
            if (current.status === 'failed') {
                if (!original) _failedOriginals[file] = current;
                return false;
            }
            original = _expectedOriginal(file, current);
            if (original && original.status === 'failed' && current.status === 'missing') original = current;
            if (original) {
                if (_failedOriginals[file] && current.status === 'ok' && current.text === payload) {
                    _recordSaved(file, payload);
                    return true;
                }
                if (current.status !== original.status || current.text !== original.text) {
                    console.warn('[SessionStore] 无法确认原件未变化，暂停写入:', file);
                    return false;
                }
            }
            if (original && original.expectedVersion) current.expectedVersion = original.expectedVersion;
            _attempted[file] = payload;
            var observe = file !== indexFile && _observePublication(file);
            var ok = await _atomicWriteJson(fs, file, payload, current, observe);
            if (superseded()) return true;
            if (ok) _recordSaved(file, payload, observe && observe.version);
            else if (!_failedOriginals[file]) _failedOriginals[file] = current;
            return ok;
        }

        function _preserveCorrupt(file, raw) {
            var name = file + '.corrupt-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.bak';
            return fs.writeFile(name, raw, { exclusive: true });
        }

        // 后台重放整份快照前先确认原件状态。通道不可读就停下，格式损坏则先保留原文。
        async function _prepareRetry(file, arrayKey) {
            var res = await _readTextTri(file);
            if (res.status !== 'ok') return res.status === 'missing';
            try {
                if (Array.isArray(JSON.parse(res.text)[arrayKey])) return true;
            } catch (_) {}
            return !!await _preserveCorrupt(file, res.text);
        }

        function _emptyIndex() { return { version: 1, lastActiveId: null, sessions: [] }; }

        // ── 损坏会话保护态的两个入口（语义见 _corruptIds 注释）──
        // 损坏原文副本：**同一份原文只留一份** .corrupt-<ts>.bak。若不去重，每次 load 命中解析失败
        // 都会再写一份（同一份坏内容在盘上堆出 N 个副本，重启后又从头数起）；内容变了
        //（用户又写坏了/人工改过）才再留一份——副本的用途是「原文可恢复」，重复副本没有信息量。
        async function _backupCorruptOnce(id, msgFile, raw) {
            if (id && _corruptRaw[id] === raw) return true;
            delete _corruptRaw[id];
            try {
                if (await _preserveCorrupt(msgFile, raw) !== true) return false;
                if (!_corruptIds[id]) return false;
                _corruptRaw[id] = raw;
                return true;
            } catch (_) { return false; }
        }

        // 置位：索引里确有这条会话时打 __corrupt 并落盘（可观测、跨重启留存）；索引里没有
        //（孤儿消息文件）则只记内存标记——不为了打标记而凭空复活一条索引条目。
        function _markCorrupt(id, msgFile) {
            if (!id || _corruptIds[id]) return;
            _corruptIds[id] = true;
            var marked = false;
            if (_index) {
                for (var i = 0; i < _index.sessions.length; i++) {
                    if (_index.sessions[i].id === id) {
                        _index.sessions[i].__corrupt = true;
                        marked = true;
                        break;
                    }
                }
            }
            if (marked) _persistIndex();
            if (!_corruptWarned[id]) {
                _corruptWarned[id] = true;
                _warn('[SessionStore] 会话消息 JSON 损坏: ' + msgFile
                    + '（索引标记 __corrupt；备份成功前禁止写入，空内容不覆写原文件）');
            }
        }

        // 解除：读到合法会话 / 非空内容写入成功 / 会话被删除时调用（幂等）
        function _clearCorrupt(id) {
            if (!id || !_corruptIds[id]) return;
            delete _corruptIds[id];
            delete _corruptWarned[id];
            delete _corruptBlockWarned[id];
            delete _corruptRaw[id];
            if (!_index) return;
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id && _index.sessions[i].__corrupt) {
                    delete _index.sessions[i].__corrupt;
                    _persistIndex();
                    return;
                }
            }
        }

        // 这次写入会不会用**空内容**覆盖（保护态只拦这一种；非空写入是用户的新内容，必须放行）
        function _corruptBlocks(id, messages) {
            if (!_corruptIds[id]) return false;
            return !_corruptRaw[id] || !(Array.isArray(messages) && messages.length > 0);
        }

        function _noteCorruptWriteBlocked(id, where) {
            if (_corruptBlockWarned[id]) return;
            _corruptBlockWarned[id] = true;
            _warn('[SessionStore] ' + where + ': 会话 ' + id
                + ' 的消息文件损坏，备份未完成或写入为空内容，已保留原文件');
        }

        // 索引 JSON 文本 → 索引对象；损坏时先留 .corrupt 副本再返 null（由调用方走备份兜底）
        async function _tryParseIndex(text, sourceFile) {
            var parsed = _parseIndexPlain(text);
            if (parsed) return parsed;
            console.warn('[SessionStore] 会话索引 JSON 损坏: ' + sourceFile);
            var saved = false;
            try { saved = await _preserveCorrupt(sourceFile, text) === true; } catch (_) {}
            if (!saved) _indexReadFailed = true;
            return null;
        }

        // init 读失败哨兵——索引读取通道故障且 .bak 也拿不到时置位，
        // 此后 _persistIndex 不落盘（含 createSession/renameSession/updateLastActive/
        // deleteSession/_doSave 全部写入方），防止「空表 + 新会话」原子覆盖磁盘上
        // 仍完好的 <mode>_index.json 并把 .bak 刷成同一份（会话列表元数据永久丢失，
        // 消息文件还在盘上但不可达）。
        // 哨兵态不再永久阻断——每个写请求先做一次惰性重读（冷却窗口
        // indexRereadCooldownMs 内只试一次，避免故障通道被写请求打爆），重读成功则
        // 磁盘索引与内存索引按 id 合并后正常落盘（见 _mergeRecoveredIndex），仍失败
        // 才短路。哨兵态首次发生时经 _noteSaveFailure 给一次性可见提示（每实例一次，
        // 多 store 并发 init 由 2s 去重窗口折叠）。
        var _indexReadFailed = false;
        var _indexFailureNotified = false;
        var _indexRereadCooldownMs = (opts.indexRereadCooldownMs !== undefined) ? Number(opts.indexRereadCooldownMs) : 5000;
        if (!isFinite(_indexRereadCooldownMs) || _indexRereadCooldownMs < 0) _indexRereadCooldownMs = 5000;
        var _lastIndexRereadAt = 0;

        // 重读恢复用轻量解析：不做 .corrupt 备份（每次重试都落一份备份会成为残骸），
        // 解析不出即视为仍未恢复（磁盘内容保持不动，等下一次重试）。
        function _parseIndexPlain(text) {
            try {
                var parsed = JSON.parse(text);
                return parsed && Array.isArray(parsed.sessions) ? parsed : null;
            } catch (_) { return null; }
        }

        // 合并语义（明确并固定）：
        //  - 磁盘索引为基底：哨兵态下 listSessions 为空，磁盘条目是「本实例看不到的旧会话」；
        //  - 内存条目按 id 覆盖磁盘同 id 条目：哨兵窗口内本实例的新建/改名/计数更新优先；
        //  - _deletedIds 中的 id 一律丢弃（本实例删除过的会话不得被磁盘旧索引复活）；
        //  - lastActiveId：内存指向的会话优先（用户在哨兵窗口内激活过），否则用磁盘值。
        function _mergeRecoveredIndex(diskIndex) {
            var byId = {};
            var order = [];
            function _add(s, override) {
                if (!s || !s.id || _deletedIds[s.id]) return;
                if (!byId[s.id]) order.push(s.id);
                if (override || !byId[s.id]) byId[s.id] = s;
            }
            var diskSessions = (diskIndex && Array.isArray(diskIndex.sessions)) ? diskIndex.sessions : [];
            for (var i = 0; i < diskSessions.length; i++) _add(diskSessions[i], false);
            var memSessions = (_index && Array.isArray(_index.sessions)) ? _index.sessions : [];
            for (var j = 0; j < memSessions.length; j++) _add(memSessions[j], true);
            var sessions = [];
            for (var k = 0; k < order.length; k++) sessions.push(byId[order[k]]);
            var lastActive = null;
            if (_index && _index.lastActiveId && byId[_index.lastActiveId]) lastActive = _index.lastActiveId;
            else if (diskIndex && diskIndex.lastActiveId && byId[diskIndex.lastActiveId]) lastActive = diskIndex.lastActiveId;
            return { version: 1, lastActiveId: lastActive, sessions: sessions };
        }

        // 一次重读尝试：ok+可解析 / missing（盘上确无索引，按内存索引重建）→ 恢复；
        // failed 或内容仍不可解析 → 保持哨兵（零写盘）。
        function _tryRecoverIndexFromDisk() {
            return _readTextTri(indexFile).then(function (res) {
                var diskIndex = null;
                if (res.status === 'ok') {
                    diskIndex = _parseIndexPlain(res.text);
                    if (!diskIndex) {
                        console.warn('[SessionStore] 索引重读内容仍不可解析，保持读失败保护态: ' + indexFile);
                        return false;
                    }
                } else if (res.status === 'missing') {
                    diskIndex = _emptyIndex();
                } else {
                    console.warn('[SessionStore] 索引重读仍失败，保持读失败保护态: ' + indexFile);
                    return false;
                }
                _loadedOriginals[indexFile] = res;
                _index = _mergeRecoveredIndex(diskIndex);
                _indexReadFailed = false;
                console.warn('[SessionStore] 索引重读成功，磁盘条目与内存条目已合并，恢复索引落盘: ' + indexFile);
                return true;
            }, function () { return false; });
        }

        // 备份只在原位置空缺，或仍是上一次写出的有效索引时更新。
        var _lastIndexBackup;
        async function _updateIndexBackup(previous, payload) {
            var path = indexFile + '.bak';
            var current = await _readTextTri(path);
            if (current.status === 'failed' && await _confirmedMissing(path)) current = { status: 'missing' };
            if (current.status === 'ok') {
                var known = previous && previous.status === 'ok' && previous.text === current.text && _parseIndexPlain(current.text);
                if (!known && current.text !== _lastIndexBackup) return;
            }
            if (await _atomicWriteJson(fs, path, payload, current)) _lastIndexBackup = payload;
        }

        function _persistIndex(alreadyTracked) {
            if (!alreadyTracked) _writeRevision++;
            if (!fs) return Promise.resolve(false);
            if (_indexReadFailed) {
                // 先惰性重读（冷却窗口内只试一次）；成功则合并恢复后
                // 走下方正常落盘路径（递归进入，序列化仍由 _indexWriteQueue 保证）。
                var _nowTs = Date.now();
                if (_lastIndexRereadAt && (_nowTs - _lastIndexRereadAt) < _indexRereadCooldownMs) {
                    console.warn('[SessionStore] 索引处于读失败保护态，冷却窗口内跳过本次索引落盘（防覆盖磁盘上的现有索引）: ' + indexFile);
                    return Promise.resolve(false);
                }
                _lastIndexRereadAt = _nowTs;
                console.warn('[SessionStore] 索引处于读失败保护态，本次写请求尝试重读恢复: ' + indexFile);
                return _tryRecoverIndexFromDisk().then(function (recovered) {
                    if (!recovered) return false;
                    return _persistIndex(true);
                });
            }
            // 快照在调用时刻取（本次 persist 记录本次调用时的 _index）
            var payload = JSON.stringify(_index);
            function _writeIndexAtomic() {
                var previous = _loadedOriginals[indexFile];
                return _writeSnapshot(indexFile, payload).then(function (ok) {
                    if (ok) {
                        _indexBackup = _indexBackup.then(function () {
                            return _updateIndexBackup(previous, payload);
                        }).catch(function () {});
                    } else {
                        // 写失败必须可见（return false 无人上报时，
                        // 索引回退只能靠用户察觉列表顺序异常）——留一行告警供排障
                        console.warn('[SessionStore] 会话索引写入失败（快照未落盘）: ' + indexFile);
                    }
                    return ok;
                });
            }
            async function retryIndex() {
                return await _prepareRetry(indexFile, 'sessions') && _writeIndexAtomic();
            }
            // 消息保存也会更新索引，故按上一笔实际结果判断是否需要先复核原件。
            var run = _indexWriteQueue.then(function (ok) {
                return ok === false ? retryIndex() : _writeIndexAtomic();
            });
            delete _retryWrites[indexFile];
            var tail = run.catch(function () { return false; }).then(function (ok) {
                if (ok === false && _indexWriteQueue === tail) _retryWrites[indexFile] = _persistIndex;
                return ok;
            });
            _indexWriteQueue = tail;
            return run;
        }

        function _now() { return Date.now(); }

        function init() {
            if (_readyPromise) return _readyPromise;
            _readyPromise = new Promise(function (resolve) {
                if (!fs) {
                    _index = _emptyIndex();
                    _ready = true;
                    resolve();
                    return;
                }
                function _finish(index) { _index = index; _ready = true; resolve(); }
                function _finishReadFailed() {
                    // 主索引与备份都「拿不到」：禁用索引落盘（_persistIndex 哨兵分支），
                    // 内存仍给空表保证 UI 可用；磁盘上的原索引原样保留待下次启动重读。
                    _indexReadFailed = true;
                    console.warn('[SessionStore] 会话索引读取失败（主/备份均拿不到），本实例禁用索引落盘以免覆盖磁盘上的现有索引: ' + indexFile);
                    // 哨兵态首次发生给一次性可见提示（复用消息保存失败的
                    // toast 通道；每实例只提示一次，多 store 并发 init 由 _noteSaveFailure
                    // 的 2s 去重窗口折叠为一条，避免刷屏）
                    if (!_indexFailureNotified) {
                        _indexFailureNotified = true;
                        _noteSaveFailure();
                    }
                    _finish(_emptyIndex());
                }
                function _recoverFromBak(mainStatus) {
                    // 现有损坏兜底逻辑保留：主索引损坏或读失败时尝试 .bak 备份。
                    // 必须带上主索引读取状态——主读 failed（盘上有但拿不到）
                    // 且 .bak 不可用时不得当空表（后续 persist 会用「空表+新会话」覆盖盘上
                    // 仍完好的主索引），只有主读 ok 但解析损坏（已留 .corrupt 副本）才维持
                    // 「空表」既有语义。
                    return _readTextTri(indexFile + '.bak').then(async function (bres) {
                        if (bres.status === 'ok') {
                            var bak = await _tryParseIndex(bres.text, indexFile + '.bak');
                            if (bak) {
                                _lastIndexBackup = bres.text;
                                if (mainStatus === 'failed') _indexReadFailed = true;
                                console.warn('[SessionStore] 已从备份恢复会话索引: ' + indexFile + '.bak');
                                return _finish(bak);
                            }
                            // .bak 内容也损坏：主索引仅解析损坏 → 空表（旧语义）；
                            // 主索引读失败 → 无法确认磁盘状态，落保护态
                        } else if (bres.status === 'failed') {
                            // 备份也拿不到（通道故障）→ 读失败哨兵，绝不落盘
                            return _finishReadFailed();
                        }
                        if (mainStatus === 'failed') return _finishReadFailed();
                        // 主索引解析损坏（已留 .corrupt 副本）且 .bak 不存在/同损坏 → 空表
                        _finish(_emptyIndex());
                    });
                }
                // 优先异步读取索引，避免同步 Bridge XHR 阻塞主线程（模块挂载时 3 个 store 并发 init）
                _readTextTri(indexFile).then(async function (res) {
                    if (res.status !== 'failed') _loadedOriginals[indexFile] = res;
                    if (res.status === 'missing') {
                        // 仅「确定不存在」视为空表（首启正常态）
                        return _finish(_emptyIndex());
                    }
                    if (res.status === 'ok') {
                        var parsed = await _tryParseIndex(res.text, indexFile);
                        if (parsed) return _finish(parsed);
                        return _recoverFromBak('parse_failed');
                    }
                    // 通道失败/被拒：先试 .bak；.bak 也不可用时进入读失败保护态
                    return _recoverFromBak('failed');
                }).catch(function () {
                    _finishReadFailed();
                });
            });
            return _readyPromise;
        }

        function whenReady() { return _readyPromise || init(); }
        function isReady() { return _ready; }

        function listSessions() {
            if (!_index) return [];
            return _index.sessions.slice().sort(function (a, b) {
                return (b.createdAt || 0) - (a.createdAt || 0);
            });
        }

        function getSession(id) {
            if (!_index) return null;
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) return _index.sessions[i];
            }
            return null;
        }

        function getLastActiveId() {
            return _index ? _index.lastActiveId : null;
        }

        function createSession() {
            // 索引未就绪（init 异步读盘未完成）：**显式、可诊断地失败**，不抛裸 TypeError
            //（`_index.sessions.push` 的真机表现是 `Cannot read property 'sessions' of null`，
            // 排查时看不出是「谁在未就绪期建会话」）。
            // 契约：调用方必须在调用前 `await whenReady()`——controller.createSession /
            // switchMode / _restoreOneLane 都走这条；本入口不自动建空索引：那会让这次新建落进一个
            // 随后被 init 结果覆盖的索引里（新会话静默丢失，比显式失败难查得多）。
            if (!_index) {
                throw new Error('[SessionStore] createSession 在索引就绪前被调用（init 未完成）: '
                    + indexFile + '——调用方需先 await whenReady()');
            }
            var id = _generateId();
            var now = _now();
            var session = {
                id: id,
                title: '新会话',
                createdAt: now,
                updatedAt: now,
                messageCount: 0
            };
            _index.sessions.push(session);
            _persistIndex();
            return session;
        }

        // ── 按显式 id 落空会话（团队模式的整队会话落点）──
        // 背景：createSession() 自造 `sess_<ts>_<rand>` id，而团队会话的 id 由 binder 生成
        //（`team_<ts>_<rand>`）并要求三条 lane **共用同一个 id**——store 因此需要一个
        // 「接受外来 id」的增量出口。缺它时 controller.adoptSession 第 1 步的能力探测落到
        // `no_ensure_api` 降级（零副作用显式失败），真机整队「新建」不成立：三条 lane 各造
        // 一个 sess_ id，会话索引里也永远没有 binder 那个 id。
        //
        // 契约（**同步、永不抛**）：
        //   · 成功 `{ ok:true, id:<原样回显>, created:<boolean> }`；id 已在索引里 ⇒
        //     `created:false` 且**零写入**（幂等：binder 重试 / 整队切换不得造重复索引项）。
        //     幂等判据只认索引里 id **全等**（不 trim、不忽略大小写、不做前缀匹配）。
        //   · 失败 `{ ok:false, reason:'bad_id'|'not_ready'|'io_error', detail }`。
        // 为什么 fail-closed 而不是 sanitize：落盘路径（消息 / token 统计 / 计划 / 归档四个
        // 文件名）都由 id 直接拼出，trim 后放行、大小写归一、前缀匹配都会让「调用方以为的
        // id」与「盘上的文件名」分叉——同一团队会话在三条 lane 上落成不同文件是比显式失败
        // 难查得多的静默故障。`/` `\`（路径越界）、`..`（上跳）、`:`（NTFS 数据流）、控制
        // 字符（路径/日志注入）、前后空白（拼出的文件名与调用方所见不一致）一律拒绝，宁可
        // 调用方拿到 bad_id 自己修 id。bad_id 是纯校验（零副作用），故先于 not_ready 判定。
        // 为什么同步：唯一生产调用方 controller.adoptSession 必须同步返回（binder 的
        // _normalizeAction 按 `typeof res.ok === 'boolean'` 判成败），故本入口不返回 Promise、
        // 不 await——落盘与 createSession 同口径走 fire-and-forget 的 `_persistIndex()`
        //（内存索引才是 getSession/listSessions 的唯一来源；盘上是否落位由索引侧的告警体现）。
        // 复活语义：该 id 曾 deleteSession（`_deletedIds`）或曾 load 读失败（`_readFailedIds`）
        // 时，本入口是把该 id **重新交给**这套 store——两枚内存标记必须清掉，否则
        // `_doSave`/`appendTo`/`saveArchive`/`flushSync` 会按「已删除/读不出」**静默跳过**写入，
        // 索引里有条目而消息永远落不了盘（孤儿会话）。损坏保护态（`_corruptIds`）**有意不清**：
        // 它拦的只是「空内容覆写」，盘上读不出的原文件仍是唯一副本，不该被一次新建当可覆盖。
        // 边界：**不建消息文件**（.json / .tokens.json / .plan.json / .archive.json 一律不碰），
        // 只落索引条目；消息内容归调用方后续 save/appendTo。
        function _badIdDetail(id) {
            if (typeof id !== 'string') return 'not_string';
            if (id === '') return 'empty';
            if (/^\s|\s$/.test(id)) return 'surrounding_whitespace';
            if (id.indexOf('/') >= 0 || id.indexOf('\\') >= 0) return 'path_separator';
            if (id.indexOf('..') >= 0) return 'dotdot';
            if (id.indexOf(':') >= 0) return 'colon';
            if (/[\u0000-\u001f\u007f]/.test(id)) return 'control_char';
            return null;
        }

        function ensureSession(id) {
            var pushed = false;
            var prevDeleted = false;
            var prevReadFailed = false;
            try {
                var bad = _badIdDetail(id);
                if (bad) return { ok: false, reason: 'bad_id', detail: bad };
                // 索引未就绪（init 的异步读索引尚未完成）⇒ 显式失败、零副作用：与
                // _doSave / deleteSession / flushSync 的 `!_index` 守卫同源（push 直接 TypeError）
                if (!_index) return { ok: false, reason: 'not_ready', detail: 'index_not_initialized' };
                if (_deletions[id] || _failedDeletes[id]) return { ok: false, reason: 'not_ready', detail: 'delete_pending' };
                // 幂等：索引里已有全等 id ⇒ 零写入返回（不刷 updatedAt、不重复 push、不落盘）
                for (var i = 0; i < _index.sessions.length; i++) {
                    if (_index.sessions[i] && _index.sessions[i].id === id) {
                        return { ok: true, id: id, created: false };
                    }
                }
                // 复活：新建前清掉「已删除 / 读失败」两枚内存标记（见上「复活语义」）
                prevDeleted = !!_deletedIds[id];
                prevReadFailed = !!_readFailedIds[id];
                delete _deletedIds[id];
                delete _readFailedIds[id];
                var now = _now();
                _index.sessions.push({
                    id: id,
                    title: '新会话',
                    createdAt: now,
                    updatedAt: now,
                    messageCount: 0
                });
                pushed = true;
                _persistIndex();
                return { ok: true, id: id, created: true };
            } catch (e) {
                // 永不抛：push / 序列化异常折叠成显式失败（binder 的同步动作调用不许炸）。
                // 回滚本次已入内存的条目——io_error 与「索引里仍没有这条」必须一致，否则
                // 调用方复查（controller._ensureSessionEntry 只复查 getSession）会把失败当成功。
                if (pushed && _index && Array.isArray(_index.sessions)) {
                    for (var k = _index.sessions.length - 1; k >= 0; k--) {
                        if (_index.sessions[k] && _index.sessions[k].id === id) {
                            _index.sessions.splice(k, 1);
                            break;
                        }
                    }
                }
                if (prevDeleted) _deletedIds[id] = true;
                if (prevReadFailed) _readFailedIds[id] = true;
                return { ok: false, reason: 'io_error', detail: String((e && e.message) || e) };
            }
        }

        async function _confirmedMissing(file) {
            if (!fs || typeof fs.existsResult !== 'function') return false;
            try {
                var r = await fs.existsResult(file);
                return !!(r && r.ok === false && r.error && r.error.code === 'NOT_FOUND');
            } catch (_) { return false; }
        }

        async function _captureFileVersion(file) {
            try { return await fs.realpathAsync(file, { fileVersion: true }); } catch (_) { return null; }
        }

        function _deleteOriginal(file) {
            return _failedOriginals[file] || _loadedOriginals[file] || (_archivePending[file] && _archivePending[file].original);
        }

        async function _loadedVersion(file, original, originals) {
            var archive = _archivePending[file];
            var attempted = archive ? archive.attempted : _attempted[file];
            var version = await _captureFileVersion(file);
            if (archive && archive.readVersion !== undefined &&
                (archive.readVersion ? version !== archive.readVersion : !original && !attempted)) return null;
            if (!version || (!original && !attempted && !originals)) return version;
            var changed = original && original.expectedVersion && original.expectedVersion !== version;
            if (changed && (!attempted || original.text === attempted)) return null;
            try {
                var current = await _readTextTri(file);
                if (current.status !== 'ok' || typeof current.text !== 'string') return null;
                if (changed && current.text !== attempted) return null;
                if ((original || attempted) && current.text !== attempted &&
                    (!original || original.status !== 'ok' || current.text !== original.text)) return null;
                if (originals) originals[file] = { status: 'ok', text: current.text, expectedVersion: version };
                return version;
            } catch (_) { return null; }
        }

        function sessionFiles(id) {
            return ['.json', '.tokens.json', '.plan.json', '.archive.json'].map(function (suffix) {
                return sessionsDir + '/' + id + suffix;
            });
        }

        // 弹窗前记录整组文件。缺失、无法读取和未加载是三种不同的状态。
        async function prepareRemoval(id, options) {
            if (!_index || _indexReadFailed || _hasSessionConflict(id) || _deletions[id] || _failedDeletes[id]) return null;
            var clear = options && options.clear;
            if (clear && (!getSession(id) || _readFailedIds[id] || _corruptIds[id])) return null;
            var revision = _writeRevision;
            var files = sessionFiles(id);
            var originals = Object.create(null);
            async function snapshot(file, checkLoaded) {
                var original = checkLoaded && _deleteOriginal(file);
                var bind = checkLoaded && clear && file !== files[3];
                var value = checkLoaded ? await _loadedVersion(file, original, bind && originals) : await _captureFileVersion(file);
                if (typeof value === 'string' && value) return value;
                if (original && original.status === 'ok' || !await _confirmedMissing(file)) return undefined;
                if (bind) originals[file] = { status: 'missing' };
                return null;
            }
            var versions = await Promise.all(files.map(function (file) { return snapshot(file, true); }));
            if (versions.includes(undefined) || _writeRevision !== revision) return null;

            async function checkEach() {
                var now = await Promise.all(files.map(function (file) { return snapshot(file, false); }));
                return now.every(function (v, i) { return v === versions[i]; });
            }

            // 并发请求的回执可能跨越其他文件的变动，最后再按同一份目录清单核对。
            async function matches() {
                try {
                    if (options && options.isMounted && !options.isMounted()) return false;
                    var valid = await filesMatch();
                    return valid && (!options || !options.isMounted || options.isMounted());
                } catch (_) { return false; }
            }

            async function filesMatch() {
                if (!fs.listFilesWithSize) return await checkEach();
                var list = await fs.listFilesWithSize(sessionsDir, { fileVersion: true });
                if (!Array.isArray(list)) return versions.every(function (v) { return v === null; }) && await checkEach();
                var names = files.map(function (file) { return file.slice(sessionsDir.length + 1).toLowerCase(); });
                var found = new Set();
                for (var item of list) {
                    var i = names.indexOf(item.name.toLowerCase());
                    if (i < 0) continue;
                    if (found.has(i) || !item.fileVersion || item.fileVersion !== versions[i]) return false;
                    found.add(i);
                }
                return versions.every(function (v, i) { return found.has(i) === (v !== null); });
            }

            function current() {
                return _writeRevision === revision && !_indexReadFailed && !_hasSessionConflict(id) && !_deletions[id] &&
                    (!options || !options.isActive || options.isActive());
            }

            var verified = false;
            return {
                versionOf: function (file) { return versions[files.indexOf(file)]; },
                matches: matches,
                isActive: options && options.isActive,
                isMounted: options && options.isMounted,
                isCurrent: async function () {
                    verified = current() && await checkEach() && await matches() && current();
                    return verified;
                },
                bindClear: function () {
                    if (!clear || !verified || !current() || _readFailedIds[id] || _corruptIds[id]) return false;
                    verified = false;
                    for (var file of Object.keys(originals)) {
                        _loadedOriginals[file] = originals[file];
                        if (_failedOriginals[file]) _failedOriginals[file] = originals[file];
                        delete _attempted[file];
                    }
                    return true;
                }
            };
        }

        function _captureDeleteTarget(file, guard) {
            if (guard) return { initial: guard.versionOf(file) };
            var initial = _loadedVersion(file, _deleteOriginal(file));
            var capture = { initial: initial };
            _deleteCaptures[file] = capture;
            return capture;
        }

        async function _deleteIfPresent(file, capture) {
            if (!fs || typeof fs.deleteFile !== 'function') return false;
            var version = capture.published || await capture.initial;
            if (!version || typeof version !== 'string') return _confirmedMissing(file);
            try { if (await fs.deleteFile(file, { strict: true, expectedVersion: version })) return true; } catch (_) {}
            return _confirmedMissing(file);
        }

        // 删除失败只保留冲突记录。原路径可能已对应其他文件，迁移仅复核是否已移走。
        async function _checkFailedDeletes() {
            for (var id of Object.keys(_failedDeletes)) {
                var files = _failedDeletes[id];
                for (var file of files) {
                    if (!await _confirmedMissing(file)) return false;
                }
                if (_failedDeletes[id] === files) delete _failedDeletes[id];
            }
            return true;
        }

        // 文件名不区分大小写。消息主文件不能与另一条记录的归档、统计或计划同名。
        function _hasSessionConflict(id) {
            if (_badIdDetail(id)) return true;
            var key = id.toLowerCase(), found = false;
            var suffix = /\.(?:archive|tokens|plan)$/;
            return !!_index && _index.sessions.some(function (session) {
                if (!session || _badIdDetail(session.id)) return true;
                if (session.id === id && !found) { found = true; return false; }
                var other = session.id.toLowerCase();
                return other === key || other.replace(suffix, '') === key || key.replace(suffix, '') === other;
            });
        }

        function deleteSession(id, guard, group) {
            if (!_index) return Promise.resolve(false);
            if (_deletions[id]) return _deletions[id];
            if (_indexReadFailed || _hasSessionConflict(id) || !getSession(id) || _failedDeletes[id]) return Promise.resolve(false);

            var files = sessionFiles(id);
            var revision = _writeRevision;
            async function checkedDelete() {
                if (files.some(function (file) { return guard.versionOf(file) === undefined; })) return false;
                function ready() {
                    return revision === _writeRevision && !_indexReadFailed && !_hasSessionConflict(id) &&
                        !!getSession(id) && (!guard.isActive || guard.isActive());
                }
                var approved = group ? await group.beforeIndex.wait(guard, ready) : await guard.matches() && ready();
                return approved && _commitDeleteSession(id, files, guard, group);
            }
            var deletion = (guard ? checkedDelete() : _commitDeleteSession(id, files)).catch(function (err) {
                console.warn('[SessionStore] 无法完成会话删除:', id, err);
                return false;
            }).finally(function () { delete _deletions[id]; });
            _deletions[id] = deletion;
            return deletion;
        }

        async function _commitDeleteSession(id, files, guard, group) {
            var [msgFile, tokensFile, planFile, archiveFile] = files;
            var writes = [_msgWriteChains[msgFile], _archiveChains[archiveFile],
                _auxWriteChains[tokensFile], _auxWriteChains[planFile]];
            var versions = files.map(function (file) { return _captureDeleteTarget(file, guard); });
            var pending = _pendingSave && _pendingSave.id === id ? _pendingSave : null;
            if (pending) {
                _pendingSave = null;
                if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
            }
            _deletedIds[id] = true;
            var position = _index.sessions.findIndex(function (s) { return s.id === id; });
            var removed = _index.sessions.splice(position, 1)[0];
            var wasActive = _index.lastActiveId === id;
            if (wasActive) {
                var latest = null;
                for (var session of _index.sessions) {
                    if (!latest || (session.updatedAt || 0) > (latest.updatedAt || 0)) latest = session;
                }
                _index.lastActiveId = latest ? latest.id : null;
            }
            var fallbackId = _index.lastActiveId;
            var indexSaved = _persistIndex();
            try {
                await Promise.all(writes);
                var ok = await indexSaved === true && !_indexReadFailed && !_hasSessionConflict(id);
                function ready() {
                    return ok && !_indexReadFailed && !_hasSessionConflict(id) && (!guard.isMounted || guard.isMounted());
                }
                if (guard) {
                    try {
                        ok = group ? await group.beforeFiles.wait(guard, ready) : ok && await guard.matches() && ready();
                    } catch (_) { ok = false; }
                }
                if (guard && !ok) {
                    // 尚未请求任何物理删除。只恢复本条记录，保留并发产生的其他索引修改。
                    delete _deletedIds[id];
                    if (!getSession(id)) _index.sessions.splice(position, 0, removed);
                    if (wasActive && _index.lastActiveId === fallbackId) _index.lastActiveId = id;
                    if (pending) save(id, pending.messages);
                    await _persistIndex();
                    return false;
                }
                delete _readFailedIds[id];
                delete _backgroundAppends[id];
                delete _corruptIds[id];
                delete _corruptWarned[id];
                delete _corruptBlockWarned[id];
                delete _corruptRaw[id];
                files.forEach(function (file) { delete _retryWrites[file]; });
                delete _retryMessages[msgFile];
                delete _msgWriteChains[msgFile];
                delete _archiveChains[archiveFile];
                delete _auxWriteChains[tokensFile];
                delete _auxWriteChains[planFile];
                delete _auxSnapshots[tokensFile];
                delete _auxSnapshots[planFile];
                if (!ok) {
                    _failedDeletes[id] = files;
                    console.warn('[SessionStore] deleteSession: 索引落盘失败，保留会话文件: ' + id + ' @ ' + indexFile);
                    return false;
                }
                delete _archivePending[archiveFile];
                var results = await Promise.all(files.map(function (file, i) {
                    delete _failedOriginals[file];
                    delete _loadedOriginals[file];
                    delete _attempted[file];
                    return _deleteIfPresent(file, versions[i]).catch(function () { return false; });
                }));
                var failed = files.filter(function (_, i) { return results[i] === false; });
                if (failed.length) {
                    _failedDeletes[id] = failed;
                    console.warn('[SessionStore] 删除未完成，保留冲突文件:', failed);
                }
                return !failed.length;
            } finally {
                files.forEach(function (file, i) {
                    if (_deleteCaptures[file] === versions[i]) delete _deleteCaptures[file];
                });
            }
        }

        function renameSession(id, title) {
            if (!_index) return Promise.resolve(false);
            var found = false;
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    _index.sessions[i].title = title;
                    _index.sessions[i].updatedAt = _now();
                    found = true;
                    break;
                }
            }
            if (!found) return Promise.resolve(false);
            // 改名必须透传 _persistIndex 的结果：否则写失败只在内部 console.warn，
            // controller 直接报 {ok:true}，UI 标题改了而磁盘未落，重启回退。现在把落盘
            // 结果透传（promise），失败复用消息保存路径的一次性可见提示（_noteSaveFailure，
            // 去重窗口/成功清除语义同 _doSave），成功路径行为不变。
            return _persistIndex().then(function (ok) {
                if (ok === false) {
                    _noteSaveFailure();
                    return false;
                }
                return true;
            });
        }

        // goal：会话级长期目标。**只落索引条目**——消息文件是
        // {version,sessionId,messages}，load() 只返回 messages，写进去会被丢弃。
        // 与 renameSession 同款：改条目 → _persistIndex() → 失败走 _noteSaveFailure。
        // 入参 goal 必须是 normalizeGoal 之后的普通对象（调用方负责归一与 CAS 校验）。
        function setGoal(id, goal) {
            if (!_index) return Promise.resolve(false);
            var found = false;
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    if (goal) { _index.sessions[i].goal = goal; }
                    else { delete _index.sessions[i].goal; }
                    _index.sessions[i].updatedAt = _now();
                    found = true;
                    break;
                }
            }
            if (!found) return Promise.resolve(false);
            return _persistIndex().then(function (ok) {
                if (ok === false) { _noteSaveFailure(); return false; }
                return true;
            });
        }

        // 读：索引未就绪 / 无该会话 / 旧数据无 goal 字段 一律返回 null（无目标，不迁移不补写）。
        function getGoal(id) {
            if (!_index) return null;
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    var g = _index.sessions[i].goal;
                    return (g && typeof g === 'object') ? g : null;
                }
            }
            return null;
        }

        function updateLastActive(id) {
            if (!_index) return;
            _index.lastActiveId = id;
            // 同步刷新该会话的 updatedAt，确保切换到的新会话排在列表最前
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    _index.sessions[i].updatedAt = _now();
                    break;
                }
            }
            _persistIndex();
        }

        // 保存和后台追加按文件排队，读、合并、提交属于同一个操作。
        var _msgWriteChains = {};
        var _retryMessages = {};
        // 后台追加不会同步更新离开模式时保留的上下文。仅会话激活时的成功回读可解除标记。
        var _backgroundAppends = Object.create(null);
        function _enqueueMsgWrite(id, messages, append) {
            if (_deletedIds[id] || _hasSessionConflict(id)) return Promise.resolve(false);
            _writeRevision++;
            var file = sessionsDir + '/' + id + '.json';
            var epoch = _syncEpoch[file] || 0;
            async function write() {
                if (epoch !== (_syncEpoch[file] || 0)) return true;
                if (_deletedIds[id]) return false;
                // 重试读失败期间，已有完整快照的会话可继续编辑，落盘前仍须复核原件。
                var pending = _retryMessages[file];
                var recheck = !messages || _readFailedIds[id];
                if (messages) {
                    if ((_readFailedIds[id] && !(pending && pending.messages)) ||
                        _corruptBlocks(id, messages)) {
                        return _doSave(id, messages, epoch);
                    }
                    // 完整快照上的清空同时作废此前尚未合并的追加。
                    pending = { messages: messages, appends: recheck && messages.length ? pending.appends : [] };
                }
                // 纯保护性拒写没有可重放的内容，后续正常读取解除保护即可放行。
                if (!pending && !append) return !_readFailedIds[id] && !_corruptIds[id];
                if (!pending) pending = { messages: null, appends: [] };
                _retryMessages[file] = pending;
                if (append) pending.appends.push(append);
                if (recheck) {
                    // 追加与迁移重试都先确认原件可读。整包写失败时内存快照比盘面新，
                    // 读失败时只缓存增量，恢复后再从原件起步，不把失败当空会话。
                    var existing = await load(id, { forWrite: true });
                    if (epoch !== (_syncEpoch[file] || 0)) return true;
                    if ((existing && existing.__readFailed) || _corruptIds[id] || _deletedIds[id]) return false;
                    var base = pending.messages || existing || [];
                    pending.messages = base.concat(pending.appends);
                    pending.appends = [];
                }
                var ok = await _doSave(id, pending.messages, epoch);
                if (epoch !== (_syncEpoch[file] || 0)) return true;
                if (ok) delete _retryMessages[file];
                return ok;
            }
            var prev = _msgWriteChains[file];
            var run = prev ? prev.then(write) : write();
            return _trackWrite(_msgWriteChains, file, run, function () { return _enqueueMsgWrite(id); });
        }

        function _doSave(id, messages, epoch) {
            // _index 未就绪（init 异步读索引未完成）时跳过：与 deleteSession 等方法的
            // !_index 守卫对齐，防 init 窗口内的 save/flush 触发 null 引用崩溃；
            // 消息仍在内存 cm 中，init 完成后的下一次防抖 save 会正常落盘。
            if (!fs || !_index) return Promise.resolve(false);
            // 已删除会话的直写拦截：deleteSession 只清防抖 pendingSave，管不到在途的
            // per-file 直写链（_enqueueMsgWrite）——后台任务结果与
            // 删除的时间窗重合时，链上排队的 load→_doSave 会在删除完成后落盘，把已删
            // 会话的消息文件复活为索引外孤儿（修的是防抖复活，此处堵直写链同构洞）。
            if (_deletedIds[id]) return Promise.resolve(false);
            // 读失败保护：该 id 最近一次 load 返回 __readFailed 哨兵时，原文件是
            // **唯一副本**——整包写（哪怕只有一条新消息）都会把它覆盖掉。与 flushSync 的同款
            // 守卫对齐，并**显式告警一次**：静默 return false 会让用户看不到「消息没落盘」。
            // 用户成功读回后解除，后台清扫不改变保护状态。
            if (_readFailedIds[id]) {
                if (!_readFailedWarned[id]) {
                    _readFailedWarned[id] = true;
                    console.warn('[SessionStore] save 跳过：会话 ' + id + ' 的消息文件读取失败'
                        + '（原文件是唯一副本，不覆盖；成功读取一次后自动解除）');
                }
                return Promise.resolve(false);
            }
            // 损坏保护态：拒绝**空内容**覆写（见 _corruptIds 注释）——这一步正是
            // 「读损坏 → 当空会话 → 下一条消息把原文件覆盖掉」的静默清空点。非空内容放行。
            if (_corruptBlocks(id, messages)) {
                _noteCorruptWriteBlocked(id, 'save');
                return Promise.resolve(false);
            }
            var msgFile = sessionsDir + '/' + id + '.json';
            var payload = JSON.stringify({
                version: 1,
                sessionId: id,
                messages: messages
            });
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    _index.sessions[i].messageCount = messages.length;
                    _index.sessions[i].updatedAt = _now();
                    break;
                }
            }
            var p1 = _writeSnapshot(msgFile, payload, epoch);
            // 消息入队已登记这次变更，关联的索引更新属于同一笔写入。
            var p2 = _persistIndex(true);
            // ② 消息文件写失败不得静默（不能恒 resolve(true)）：返回值上报
            //（saveNow/appendTo/flush 透传 false）+ 一次性可见提示；成功写入清除
            // 失败标记。只认显式 false（AEFS 约定），真值/undefined 按既有语义算成功，
            // 不误伤只 mock writeFile 返回 true 的旧环境。
            return Promise.all([p1, p2]).then(function (results) {
                if (results && results[0] === false) {
                    _noteSaveFailure();
                    return false;
                }
                _clearSaveFailure();
                // 非空内容写入成功 ⇒ 磁盘上已是一份合法 JSON，损坏保护态解除（幂等；
                // 顺带撤下索引上的 __corrupt——p2 的快照可能仍带着它，故此处会再持久化一次）
                _clearCorrupt(id);
                return true;
            }, function () {
                // 写入通道 reject 同样是"没落盘"（对齐 load 的 catch 折叠语义）
                _noteSaveFailure();
                return false;
            });
        }

        function save(id, messages) {
            if (_deletedIds[id]) return Promise.resolve(false);
            _writeRevision++;
            var msgs = Array.isArray(messages) ? messages : [];
            if (debounceMs <= 0) {
                return saveNow(id, msgs);
            }
            // 只有同一会话的下一份完整快照可以替换待写内容。
            if (_pendingSave && _pendingSave.id !== id) flush();
            _pendingSave = { id: id, messages: msgs };
            if (_writeTimer) clearTimeout(_writeTimer);
            _writeTimer = setTimeout(function () {
                _writeTimer = null;
                if (_pendingSave) {
                    var pending = _pendingSave;
                    _pendingSave = null;
                    saveNow(pending.id, pending.messages);
                }
            }, debounceMs);
            return Promise.resolve(true);
        }

        // 切回会话前等待同文件的在途写入。未落盘的消息不能被盘上的旧历史取代。
        async function load(id, options) {
            if (!fs) return Promise.resolve(null);
            var forWrite = options && options.forWrite;
            var scan = options && options.scan;
            var msgFile = sessionsDir + '/' + id + '.json';
            if (!forWrite && !scan && _pendingSave && _pendingSave.id === id) {
                if (!await flush().catch(function () { return false; })) return SESSION_READ_FAILED;
            }
            if (!forWrite && _msgWriteChains[msgFile]) {
                var tail;
                do {
                    tail = _msgWriteChains[msgFile];
                    await tail;
                } while (tail !== _msgWriteChains[msgFile]);
                if (_deletedIds[id]) return null;
                if (_retryMessages[msgFile]) {
                    if (scan) return SESSION_READ_FAILED;
                    var retry = _pendingSave && _pendingSave.id === id ? flush() : _enqueueMsgWrite(id);
                    if (!await retry.catch(function () { return false; })) return SESSION_READ_FAILED;
                }
            }
            // 引用扫描只读，不触发消息重试或改变用户读保护。快照不完整时跳过清理。
            if (scan && _pendingSave && _pendingSave.id === id) return SESSION_READ_FAILED;
            var readTail = _msgWriteChains[msgFile];
            var observed = {}, readEpoch = _syncEpoch[msgFile];
            var version = !scan && _captureFileVersion(msgFile);
            var msgs = await _readSession(id, msgFile, forWrite, scan, observed);
            if (observed.original && observed.original.status === 'ok' && version) observed.original.expectedVersion = await version;
            if (readTail !== _msgWriteChains[msgFile] && (scan || (options && options.activate))) return SESSION_READ_FAILED;
            if (scan) return msgs;
            // 后台追加首次读取的原文也约束后面的合并提交。旁路读取不刷新活跃会话的基线。
            if (observed.original && readEpoch === _syncEpoch[msgFile] && !_failedOriginals[msgFile] &&
                (!_loadedOriginals[msgFile] || (!forWrite && ((options && options.activate) ||
                    (_corruptIds[id] && _corruptRaw[id] === observed.original.text)) &&
                    readTail === _msgWriteChains[msgFile] && !_retryMessages[msgFile]))) {
                _loadedOriginals[msgFile] = observed.original;
            }
            if (options && options.activate && _backgroundAppends[id] && msgs === null) return SESSION_READ_FAILED;
            if (msgs && msgs.__readFailed) _readFailedIds[id] = true;
            else { delete _readFailedIds[id]; delete _readFailedWarned[id]; }
            if (options && options.activate && Array.isArray(msgs)) delete _backgroundAppends[id];
            return msgs;
        }

        function _readSession(id, msgFile, forWrite, scan, observed) {
            // 注入的 fs 带 readFileResult（真实 AEFS）时走三态直判——读失败
            // （CHANNEL_FAILURE/REJECTED）与「文件不存在」（NOT_FOUND）由通道一次
            // 判定，不再依赖 existsSync 二次复核（间接判定：existsSync 自身失败时
            // 会把「文件在但读不出」误判回 null，哨兵失效）。旧式 fs
            //（无 readFileResult，测试 mock/旧 AEFS）回退原路径。
            if (typeof fs.readFileResult === 'function') {
                return fs.readFileResult(msgFile).then(function (r) {
                    if (r && r.ok === true) {
                        // 空文件 ok('')：0 字节会话 JSON 本就是可疑形态（合法会话至少
                        // {"messages":[]}）——与旧路径 existsSync 复核口径一致，按读失败哨兵
                        if (!r.data) return SESSION_READ_FAILED;
                        observed.original = { status: 'ok', text: r.data };
                        return _parseSessionRaw(r.data, msgFile, id, forWrite, scan);
                    }
                    // NOT_FOUND（真没有）→ null 新会话语义；CHANNEL_FAILURE（拿不到）
                    // /REJECTED（不该读）→ 哨兵，调用方中止覆盖性写入
                    if (r && r.error && r.error.code === 'NOT_FOUND') {
                        // 文件确实不在 ⇒ 无原文件可保护，损坏保护态一并解除
                        if (!scan) { _clearCorrupt(id); observed.original = { status: 'missing' }; }
                        return null;
                    }
                    return SESSION_READ_FAILED;
                }).catch(function () {
                    return SESSION_READ_FAILED;
                });
            }
            // 优先异步读取（Bridge.readFileAsync）：大会话文件不阻塞主线程，避免进入模块卡顿。
            // 无 readFileAsync 时回退原 readFile（同步 Bridge XHR）。
            var readFn = (fs && typeof fs.readFileAsync === 'function') ? fs.readFileAsync : fs.readFile;
            return readFn.call(fs, msgFile).then(function (raw) {
                if (!raw) {
                    // 读出空但文件仍存在 → 读失败（通道异常）而非「新会话」：
                    // 返回哨兵让调用方中止覆盖性写入。existsSync 不可用（或返回 false）
                    // 时维持原 null 语义（文件不存在=新会话，不引入新行为）。
                    var _exists = false;
                    try { _exists = (typeof fs.existsSync === 'function') ? !!fs.existsSync(msgFile) : false; } catch (_) {}
                    if (_exists) return SESSION_READ_FAILED;
                    if (!scan) { _clearCorrupt(id); observed.original = { status: 'missing' }; }
                    return null;
                }
                observed.original = { status: 'ok', text: raw };
                return _parseSessionRaw(raw, msgFile, id, forWrite, scan);
            }).catch(function () {
                // 读取通道 reject 同为读失败——原样折叠为 null 会被调用方
                // 当空会话导入，切走时整包覆盖原文件（会话静默丢失）。
                return SESSION_READ_FAILED;
            });
        }

        // 原文解析收口（两条读路径共用）——JSON 损坏留 .corrupt 副本后按空会话（null）处理
        // **并置损坏保护态**（见 _corruptIds 注释：空内容不再覆写原文件）；
        async function _parseSessionRaw(raw, msgFile, id, forWrite, scan) {
            try {
                var parsed = JSON.parse(raw);
                if (!Array.isArray(parsed.messages)) throw new Error('Invalid messages');
                if (scan) return parsed.messages;
                // 读到合法会话 ⇒ 该 id 不再是「损坏态」（幂等；也覆盖「外部修好文件」的情况）
                _clearCorrupt(id);
                return parsed.messages;
            } catch (_) {
                if (scan) return SESSION_READ_FAILED;
                // 消息文件损坏：留 .corrupt 副本供人工排查（对齐索引文件的损坏保护；同一份原文
                // 只留一份，见 _backupCorruptOnce）。返回 null 后调用方按空会话处理，但保护态
                // 已置位：空内容不会再覆盖原文件（没有这条防线时，下一条消息触发的防抖
                // save 就把会话静默清空了）。
                _markCorrupt(id, msgFile);
                if (!await _backupCorruptOnce(id, msgFile, raw)) _noteSaveFailure();
                return null;
            }
        }

        function flush() {
            if (_writeTimer) {
                clearTimeout(_writeTimer);
                _writeTimer = null;
            }
            if (_pendingSave) {
                var pending = _pendingSave;
                _pendingSave = null;
                // flush 与链上在途写串行（同 _enqueueMsgWrite 注释）
                return saveNow(pending.id, pending.messages);
            }
            return Promise.resolve(true);
        }

        // 先消费防抖槽，再重试各链仍未落盘的内容。每次迁移仅重试一次。
        async function flushForMigration() {
            if (_readyPromise) await _readyPromise;
            if (Object.keys(_failedDeletes).length && !await _checkFailedDeletes()) return false;
            if (_indexReadFailed && !await _persistIndex()) return false;
            var saving = [flush()];
            Object.values(_retryWrites).forEach(function (retry) {
                saving.push(retry());
            });
            var saved = await Promise.all(saving).catch(function () { return [false]; });
            if (saved.includes(false)) return false;
            var revision = _writeRevision;
            var writes = Object.values(_msgWriteChains).concat(Object.values(_archiveChains),
                Object.values(_auxWriteChains), Object.values(_deletions));
            var results = await Promise.all(writes);
            var indexOk = await _indexWriteQueue;
            await _indexBackup;
            return indexOk !== false && !_indexReadFailed && !_pendingSave &&
                !Object.keys(_failedDeletes).length && !results.includes(false) && revision === _writeRevision;
        }

        // ── 关面板同步兜底（收口，可选接口，仅画布卸载钩子调用）──
        // 卸载窗口内页面即将销毁，防抖写与 _doSave 异步链（writeFile→Bridge fetch）都会被
        // 中断：调用方提供当前内存消息快照，本入口用同步写直接落盘（AEFS.writeFileSync
        // 内部已含 cep.fs 原生同步回退，见 client/shared/aefs.js:552），不排队、不等防抖。
        // 既有守卫沿用：_index 未就绪不写（同 _doSave/deleteSession 的 !_index 守卫）、
        // _deletedIds 拦截不复活已删会话、该 id 最近一次 load 返回 __readFailed 哨兵时
        // 不覆盖（读不出的原文件是唯一副本）；messages 非数组拒绝（防误写空历史）。
        // 无同步写通道（旧 mock/降级 fs）返回 false，调用方自行退回异步 flush（尽力而为）。
        // 边界：仅本接口走同步；save/saveNow/appendTo 等普通保存路径仍全异步，不受影响。
        function flushSync(id, messages) {
            _writeRevision++;
            if (!fs || !_index || _hasSessionConflict(id)) return false;
            if (_deletedIds[id]) return false;
            if (_readFailedIds[id]) {
                console.warn('[SessionStore] flushSync: 会话 ' + id + ' 消息读取失败，跳过同步写（不覆盖原文件）');
                return false;
            }
            if (!Array.isArray(messages)) return false;
            // 损坏保护态：同步兜底同样不得用空内容覆写（对齐 _doSave 的同款守卫）
            if (_corruptBlocks(id, messages)) {
                _noteCorruptWriteBlocked(id, 'flushSync');
                return false;
            }
            if (typeof fs.writeFileSync !== 'function') return false;
            var msgFile = sessionsDir + '/' + id + '.json';
            var original = _failedOriginals[msgFile] || _loadedOriginals[msgFile];
            var current = { status: 'failed' };
            try {
                var raw = fs.readFileSync && fs.readFileSync(msgFile, { quietNotFound: true });
                if (typeof raw === 'string') current = { status: 'ok', text: raw };
                else if (!fs.existsSync || !fs.existsSync(msgFile)) current = { status: 'missing' };
            } catch (_) {}
            if (current.status === 'failed') {
                if (!original) _failedOriginals[msgFile] = current;
                return false;
            }
            original = _expectedOriginal(msgFile, current);
            if (original && (original.status !== current.status || original.text !== current.text)) return false;
            var payload = JSON.stringify({
                version: 1,
                sessionId: id,
                messages: messages
            });
            // 内存索引同步刷新（与 _doSave 一致）；索引文件仍由异步 _persistIndex 负责，
            // 本同步入口不触碰索引落盘链（面板固定 id 场景索引中无条目，无影响）。
            for (var i = 0; i < _index.sessions.length; i++) {
                if (_index.sessions[i].id === id) {
                    _index.sessions[i].messageCount = messages.length;
                    _index.sessions[i].updatedAt = _now();
                    break;
                }
            }
            try {
                // AEFS 约定：显式 false 才算失败（undefined/真值按既有语义算成功）
                var options = current.status === 'missing'
                    ? { atomic: true, exclusive: true } : { atomic: true, expectedContent: current.text };
                if (original && original.expectedVersion) options.expectedVersion = original.expectedVersion;
                options.onPublished = _observePublication(msgFile);
                _attempted[msgFile] = payload;
                var _ok = fs.writeFileSync(msgFile, payload, options) === true;
                if (!_ok && !original) _failedOriginals[msgFile] = current;
                if (_ok && _pendingSave && _pendingSave.id === id) {
                    _pendingSave = null;
                    if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
                }
                if (_ok) {
                    _syncEpoch[msgFile] = (_syncEpoch[msgFile] || 0) + 1;
                    _recordSaved(msgFile, payload, options.onPublished.version);
                    delete _retryMessages[msgFile];
                }
                if (_ok && _retryWrites[msgFile]) {
                    delete _retryWrites[msgFile];
                    delete _retryMessages[msgFile];
                    delete _msgWriteChains[msgFile];
                }
                if (_ok) _clearCorrupt(id);   // 非空内容落盘成功 ⇒ 损坏保护态解除（同 _doSave）
                return _ok;
            } catch (_) {
                if (!original) _failedOriginals[msgFile] = current;
                return false;
            }
        }

        // ── 关面板同步兜底（beforeunload 专用）──
        // 病灶：Agent 会话在 beforeunload 仍走异步 flush——该写链（writeFile→Bridge
        // fetch）在页面销毁窗口内会被中止，防抖窗口内最后一次落盘可能丢失（画布/
        // 桌宠有同步通道，会话侧缺同款）。本入口把挂起的防抖快照（_pendingSave）
        // 用 flushSync 同步落盘：快照恒来自合法 save() 调用（id 与内容同源），
        // 不存在「以空/中间态快照覆盖原文件」的窗口（switchSession 的 setSessionId
        // 清空窗口不在防抖槽里）。守卫（未就绪/已删除/读失败哨兵/非数组/无同步
        // 通道）全部复用 flushSync。无挂起快照时返回 false，调用方可退回异步 flush
        //（在途链本就无法在卸载窗口内保证完成，属既有边界）。
        function flushSyncNow() {
            if (!_pendingSave) return false;
            var pending = _pendingSave;
            return flushSync(pending.id, pending.messages) === true;
        }

        // 直写用较新的完整快照替代本会话尚未入链的防抖内容。
        function saveNow(id, messages) {
            if (!_index || !fs) return Promise.resolve(false);
            if (_pendingSave && _pendingSave.id === id) {
                _pendingSave = null;
                if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
            }
            var msgs = Array.isArray(messages) ? messages : [];
            return _enqueueMsgWrite(id, msgs);
        }

        // 原子追加（load→push→落盘 整体进 per-file 串行链）。
        // 旧调用方各自 load(id) → push → saveNow(id, msgs)：saveNow 的链只串行化
        // "写"，load 发生在链外——两个并发后台任务（ComfyUI fire-and-forget 轮询）
        // 都在先到者写盘前完成 load，各自 push 后排队整包写盘，后写者覆盖先写者，
        // 先落盘的结果 JSON 从会话文件永久丢失。appendTo 把读-改-写整体排进
        // _enqueueMsgWrite 同一条链（与 saveNow/save/flush 互斥），并发追加逐条落盘不互相覆盖。
        // 同会话此前尚未入链的防抖快照必须在追加之前消费，否则它稍后会覆盖这次追加。
        function appendTo(id, msg) {
            if (!msg || _deletedIds[id]) return Promise.resolve(false);
            _backgroundAppends[id] = true;
            if (_pendingSave && _pendingSave.id === id) flush();
            return _enqueueMsgWrite(id, null, msg);
        }

        // 同一会话的计划与统计各自按保存顺序落盘，迁移等待每个文件的最后一次写入。
        function _saveAuxFile(id, suffix, contents) {
            if (!fs || _deletedIds[id] || _hasSessionConflict(id)) return Promise.resolve(false);
            _writeRevision++;
            var file = sessionsDir + '/' + id + suffix;
            var snapshot = { status: 'ok', text: contents };
            _auxSnapshots[file] = snapshot;
            async function write(previousOk) {
                if (previousOk === false && !await _prepareRetry(file, suffix === '.tokens.json' ? 'records' : 'steps')) return false;
                if (_deletedIds[id]) return false;
                var ok = await _writeSnapshot(file, contents);
                if (ok !== false && _auxSnapshots[file] === snapshot) delete _auxSnapshots[file];
                return ok;
            }
            var prev = _auxWriteChains[file];
            var run = prev ? prev.then(write) : write();
            return _trackWrite(_auxWriteChains, file, run, function () {
                return _saveAuxFile(id, suffix, contents);
            });
        }

        // 切回会话时优先读待写或写失败的快照，防止旧盘面在下次保存时覆盖最新内容。
        async function _readAuxFile(id, suffix) {
            var file = sessionsDir + '/' + id + suffix;
            var tail, res;
            do {
                if (!fs || _deletedIds[id]) return { status: 'missing' };
                tail = _auxWriteChains[file];
                var version = !_auxSnapshots[file] && _captureFileVersion(file);
                res = _auxSnapshots[file] || await _readTextTri(file);
                if (version && res.status === 'ok') res.expectedVersion = await version;
            } while (tail !== _auxWriteChains[file]);
            if (!_auxSnapshots[file] && !_failedOriginals[file] && res.status !== 'failed') _loadedOriginals[file] = res;
            return res;
        }

        // token 统计独立文件持久化：避免会话切换/模式切换 reset 后切回丢统计。
        // 与消息文件分离，避免每次防抖 save 都序列化 token 记录。
        function saveTokenStats(id, records) {
            return _saveAuxFile(id, '.tokens.json', JSON.stringify({ records: records || [] }));
        }

        // 读失败哨兵（对齐 load() 的 __readFailed 约定）：文件在但读不出/解析不了时返回它。
        // 为什么必须与「无记录」分开：调用方（tokenStats.restoreTokenStats）把 null 视为
        // 「该会话没有记录」→ records=[] → 下一次保存把 [] 写盘，**一次瞬时读失败
        //（bridge 重启/换包窗口）即把之前存下的好数据永久清空**——而这条链上没有任何日志。
        function _statsReadFailed() { return { __readFailed: true }; }

        function loadTokenStats(id) {
            return _readAuxFile(id, '.tokens.json').then(function (res) {
                if (res.status === 'missing') return null;
                if (res.status !== 'ok') return _statsReadFailed();
                try {
                    var parsed = JSON.parse(res.text);
                    return Array.isArray(parsed.records) ? parsed.records : _statsReadFailed();
                } catch (_) {
                    return _statsReadFailed();   // 内容损坏 ≠ 空
                }
            }).catch(function () { return _statsReadFailed(); });   // 通道失败 ≠ 空
        }

        // Agent 任务清单（plan）独立文件持久化：与消息/统计同目录同生命周期。
        // 替代 localStorage 方案——CEP 重启/扩展升级时 localStorage 可能被清，
        // 导致 sessionStore 恢复了会话但 plan 丢失。改用 AEFS 磁盘文件确保可靠性。
        function savePlan(id, plan) {
            return _saveAuxFile(id, '.plan.json', JSON.stringify({ steps: (plan && plan.steps) || [] }));
        }

        function loadPlan(id) {
            // 读失败/解析失败返回 __readFailed 哨兵（对齐 load/loadTokenStats 约定）。
            // 如实说明消费现状（勿再宣称存在按哨兵分支的消费方）：当前唯一消费方
            // controller.restorePlan 只判 Array.isArray，非数组（含本哨兵与 null）一律
            // 按「无计划」处理，不会清空也不会落盘；本哨兵是对齐同族接口的约定保留
            // （供将来消费方区分「读不出」与「确无计划」），本身不改变 restorePlan 行为。
            return _readAuxFile(id, '.plan.json').then(function (res) {
                if (res.status === 'missing') return null;   // 确定不存在 = 无计划（合法空态）
                if (res.status !== 'ok') return _readFailedSentinel();
                try {
                    var parsed = JSON.parse(res.text);
                    return Array.isArray(parsed.steps) ? parsed.steps : _readFailedSentinel();
                } catch (_) {
                    return _readFailedSentinel();
                }
            });
        }

        // 上下文压缩归档独立文件持久化：压缩丢弃的早期消息副本，供 LLM 按需回看。
        // 与消息文件分离——归档只增不改、按上限截断，不参与每次防抖 save。
        // append 语义：新被压缩的旧消息追加到末尾（时间正序），超出 maxArchiveMessages
        // 时丢弃最旧的，保持「越早的归档消息越靠前」的顺序。
        // 读-改-写互斥：compressContext 压缩归档与 pruneByTokens 归档两条 fire-and-forget
        // 路径可能并发触发同一会话的归档，不串行化则后写者胜出、先写入批次永久丢失。
        // per-file promise 链排队（对齐 settingsStore._serializedWrite 模式），不同会话互不阻塞。
        // 读失败的有界重试 + 内存待合并缓冲。调用方（compressContext /
        // pruneByTokens）是 fire-and-forget，原注释「下轮重试」不成立——被裁剪的消息已从
        // cm 移除并落盘，本批丢了就永久丢失。故：同链内先重试 archiveReadRetries 次
        // （短退避），全失败则把本批按文件暂存 _archivePending；下次同文件 append 成功
        // 读到盘后，把 pending 批次（更旧）并到已有归档之后、本批之前一起写，写成功后清 pending。
        var _archiveChains = {};
        var _archivePending = {};
        var _archiveReadRetries = (opts.archiveReadRetries !== undefined) ? Number(opts.archiveReadRetries) : 3;
        if (!isFinite(_archiveReadRetries) || _archiveReadRetries < 0) _archiveReadRetries = 3;
        var _archiveReadRetryDelayMs = (opts.archiveReadRetryDelayMs !== undefined) ? Number(opts.archiveReadRetryDelayMs) : 200;
        if (!isFinite(_archiveReadRetryDelayMs) || _archiveReadRetryDelayMs < 0) _archiveReadRetryDelayMs = 200;

        async function _readArchiveWithRetry(file, pending) {
            var initial = pending.original ? null : _captureFileVersion(file);
            for (var attempt = 0; ; attempt++) {
                var res = await _readTextTri(file);
                if (res.status !== 'failed') return res;
                if (await _confirmedMissing(file)) return { status: 'missing' };
                if (!pending.original && pending.readVersion === undefined) {
                    pending.readVersion = await initial || null;
                }
                if (attempt >= _archiveReadRetries) return res;
                await new Promise(function (resolve) { setTimeout(resolve, _archiveReadRetryDelayMs); });
            }
        }

        function saveArchive(id, olderMessages) {
            if (!fs) return Promise.resolve(false);
            if (!Array.isArray(olderMessages) || !olderMessages.length) return Promise.resolve(true);
            return _queueArchive(id, olderMessages, false);
        }

        // 追加、清空和重试共用一条链。只有初次入链才放入新消息，重试只消费积压内容。
        function _queueArchive(id, batch, clear, guard) {
            if (_deletedIds[id]) return Promise.resolve(true);
            if ((clear && _indexReadFailed) || _hasSessionConflict(id)) return Promise.resolve(false);
            _writeRevision++;
            var file = sessionsDir + '/' + id + '.archive.json';
            var version = clear && _captureDeleteTarget(file, guard);
            async function write() {
                if (_deletedIds[id]) return true;
                var pending = _archivePending[file];
                if (clear && pending && !version.published && !await version.initial && !await _confirmedMissing(file)) return false;
                if (clear || !pending) {
                    pending = _archivePending[file] = { clear: clear, messages: [], attempted: null, sent: 0 };
                }
                if (batch) pending.messages = pending.messages.concat(batch);
                if (pending.clear) {
                    if (_indexReadFailed || _hasSessionConflict(id)) return false;
                    // 只有显式清空可执行删除，追加和迁移不得重放清空动作。
                    if (!(clear ? await _deleteIfPresent(file, version) : await _confirmedMissing(file))) return false;
                    delete _loadedOriginals[file];
                    pending.clear = false;
                }
                if (pending.messages.length) {
                    if (!await _appendArchive(id, file, pending)) return false;
                }
                delete _archivePending[file];
                return true;
            }
            var chain = _archiveChains[file] || Promise.resolve();
            var run = chain.then(write).catch(function () { return false; }).finally(function () {
                if (version && _deleteCaptures[file] === version) delete _deleteCaptures[file];
            });
            return _trackWrite(_archiveChains, file, run, function () { return _queueArchive(id); });
        }

        async function _appendArchive(id, file, pending) {
            var res = await _readArchiveWithRetry(file, pending);
            if (res.status === 'failed') {
                console.warn('[SessionStore] 会话归档读取失败（重试 ' + _archiveReadRetries + ' 次仍拿不到），本批暂存待重试: ' + file);
                return false;
            }
            var known = pending.original || _loadedOriginals[file];
            var delivered = pending.sent && res.status === 'ok' && res.text === pending.attempted;
            if (!delivered && known && (pending.original || res.status !== 'missing') &&
                (res.status !== known.status || res.text !== known.text)) return false;
            if (pending.readVersion !== undefined) {
                if (pending.readVersion) {
                    if (await _captureFileVersion(file) !== pending.readVersion) return false;
                    res.expectedVersion = pending.readVersion;
                } else if (res.status !== 'missing' && !known) return false;
                delete pending.readVersion;
            }
            if (known && known.expectedVersion && !delivered && res.status === 'ok') {
                if (await _captureFileVersion(file) !== known.expectedVersion) return false;
                res.expectedVersion = known.expectedVersion;
            }
            pending.original = res;
            var existing = [];
            if (res.status === 'ok') {
                // 通道报失败时文件可能已落位。只在整份原文与上次提交完全相同时，
                // 才消去已写入部分，以免对正常重复的同文消息去重。
                if (delivered) {
                    _recordSaved(file, res.text);
                    pending.messages.splice(0, pending.sent);
                    pending.sent = 0;
                    pending.attempted = null;
                    if (!pending.messages.length) return true;
                }
                var parsed;
                try { parsed = JSON.parse(res.text); } catch (_) {}
                if (parsed && Array.isArray(parsed.messages)) {
                    existing = parsed.messages;
                } else {
                    console.warn('[SessionStore] 会话归档 JSON 损坏: ' + file);
                    if (!await _preserveCorrupt(file, res.text)) return false;
                }
            }
            var merged = existing.concat(pending.messages);
            if (merged.length > maxArchiveMessages) merged = merged.slice(merged.length - maxArchiveMessages);
            pending.attempted = JSON.stringify({ version: 1, sessionId: id, messages: merged });
            pending.sent = pending.messages.length;
            var observe = _observePublication(file);
            var ok = await _atomicWriteJson(fs, file, pending.attempted, res, observe);
            if (ok) _recordSaved(file, pending.attempted, observe.version);
            else console.warn('[SessionStore] 会话归档写入失败，暂存待重试: ' + file);
            return ok !== false;
        }

        function loadArchive(id, options) {
            if (!fs) return Promise.resolve(null);
            var file = sessionsDir + '/' + id + '.archive.json';
            var scan = options && options.scan;
            if (scan && _archivePending[file]) return Promise.resolve(SESSION_READ_FAILED);
            // 压缩回放与归档写入可同时开始，历史抽屉读取本次追加完成后的记录。
            if (options && options.afterPending && _archiveChains[file]) {
                return _archiveChains[file].then(function () { return loadArchive(id); });
            }
            // 读通道失败返回 __readFailed 哨兵——消费方（read_early_history /
            // 清图引用收集器）不得把「拿不到」当「无归档」，否则挨个谎报「尚无归档」
            // 或在清图时按不完整引用集删文件。
            // 交互读取为损坏原文留副本。图片扫描只读，解析失败时返回哨兵。
            var version = !scan && _captureFileVersion(file);
            return _readTextTri(file).then(async function (res) {
                if (version && res.status === 'ok') res.expectedVersion = await version;
                if (!scan && !_archivePending[file] && !_loadedOriginals[file] && res.status !== 'failed') {
                    _loadedOriginals[file] = res;
                }
                if (res.status === 'missing') return null;
                if (res.status !== 'ok') return _readFailedSentinel();
                try {
                    var parsed = JSON.parse(res.text);
                    return Array.isArray(parsed.messages) ? parsed.messages : (scan ? SESSION_READ_FAILED : null);
                } catch (_) {
                    if (scan) return SESSION_READ_FAILED;
                    console.warn('[SessionStore] 会话归档 JSON 损坏（已留副本，按无归档处理）: ' + file);
                    try { _preserveCorrupt(file, res.text).catch(function () {}); } catch (_) {}
                    return null;
                }
            });
        }

        // 清空会话时一并清归档──
        // 病灶：clearConversation 清掉消息/统计/计划后，<sid>.archive.json（上下文
        // 压缩丢弃的早期消息副本）仍在盘上，read_early_history 会把「已清空对话」的
        // 旧内容原样读回（清空确认文案明说「删除对话记录…不可恢复」，归档属于对话
        // 记录的一部分）。deleteSession 一直有清归档文件，本入口补上清空路径的同款。
        // 排进 _archiveChains 同一条链：与在途 saveArchive（读-改-写）串行——否则
        // 在途追加会在删除后把文件复活；同时作废该文件的待合并 pending 批次。
        function clearArchive(id, guard) {
            if (!fs) return Promise.resolve(false);
            return _queueArchive(id, null, true, guard);
        }

        return {
            init: init,
            whenReady: whenReady,
            isReady: isReady,
            // 索引读失败保护态对外可见——清图引用收集器在枚举会话前先查，
            // 为真即整轮 fail-closed（哨兵态下 listSessions() 为空，枚举不到任何会话，
            // 零 task 会返回空引用集，清扫据此会删掉仍被旧会话引用的图）。
            isIndexReadFailed: function () { return _indexReadFailed; },
            getSessionsDir: function () { return sessionsDir; },
            canScanImages: function () {
                return _ready && !_pendingSave && !Object.keys(_retryMessages).length && !Object.keys(_archivePending).length &&
                    !Object.keys(_deletions).length && !Object.keys(_failedDeletes).length;
            },
            listSessions: listSessions,
            getSession: getSession,
            isDeleted: function (id) { return _deletedIds[id] === true; },
            getLastActiveId: getLastActiveId,
            createSession: createSession,
            // 团队会话落点：按**显式 id** 落空会话（id 由 binder 生成，三条 lane 共用一个；
            // controller.adoptSession 第 1 步的能力探测名单见 controller._ENSURE_API_NAMES）
            ensureSession: ensureSession,
            prepareRemoval: prepareRemoval,
            deleteSession: deleteSession,
            renameSession: renameSession,
            // 会话级 goal：读写索引条目的 goal 字段（与 title 同层）
            setGoal: setGoal,
            getGoal: getGoal,
            updateLastActive: updateLastActive,
            save: save,
            load: load,
            flush: flush,
            flushForMigration: flushForMigration,
            getWriteRevision: function () { return _writeRevision; },
            // 收口：卸载专用同步兜底（canvasIndex beforeunload 钩子调用）
            flushSync: flushSync,
            // 卸载专用——把挂起的防抖快照同步落盘（bootstrap beforeunload 调用）
            flushSyncNow: flushSyncNow,
            saveNow: saveNow,
            appendTo: appendTo,
            hasBackgroundAppends: function (id) { return !!_backgroundAppends[id]; },
            saveTokenStats: saveTokenStats,
            loadTokenStats: loadTokenStats,
            savePlan: savePlan,
            loadPlan: loadPlan,
            saveArchive: saveArchive,
            loadArchive: loadArchive,
            // 清空对话时清归档（apiActions.clearConversation 调用）
            clearArchive: clearArchive
        };
    }

    // 解析旧版 localStorage 会话数据为 UI 形态消息数组。
    // 旧值有两个写入方：外层 context.js persist() 写 {messages:[{role,text,...}]}，
    // 内层会话账本 save()（持久化已并入本文件 sessionStore.js）写 {conversationId,messages:[{role,content,...}],tokenStats}，
    // 二者都是「带 messages 数组的对象」（也容忍直接是数组的未来形态）。
    // 返回 null 表示数据形态无法识别（调用方应视为失败，保留旧键以便重试），
    // 返回数组（可为空）表示解析成功。
    function parseLegacyMessages(raw) {
        if (!raw) return null;
        var parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (_) {
            return null;
        }
        var arr = Array.isArray(parsed) ? parsed
            : (parsed && Array.isArray(parsed.messages) ? parsed.messages : null);
        if (!arr) return null;
        var out = [];
        for (var i = 0; i < arr.length; i++) {
            var m = arr[i];
            if (!m || typeof m !== 'object') continue;
            out.push({
                role: m.role || 'assistant',
                // 内层 cm 的 LLM 形态用 content，外层 UI 形态用 text
                text: m.text || m.content || '',
                detail: m.detail || null,
                toolCalls: Array.isArray(m.toolCalls) ? m.toolCalls
                    : (Array.isArray(m.tool_calls) ? m.tool_calls : null),
                toolCallId: m.toolCallId || m.tool_call_id || null,
                toolName: m.toolName || m.name || null,
                reasoningContent: m.reasoningContent || m.reasoning_content || '',
                createdAt: m.createdAt || Date.now()
            });
        }
        return out;
    }

    global.AEEngine = global.AEEngine || {};
    global.AEEngine.createSessionStore = createSessionStore;
    global.AEEngine.collectChatImgRefs = collectChatImgRefs;
    global.AEEngine.parseLegacySessionMessages = parseLegacyMessages;
})(window);
