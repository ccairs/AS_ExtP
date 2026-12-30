(function (global) {
    global.AEAssetsShared = global.AEAssetsShared || {};

    function _norm(f) { return String(f || '').replace(/^\/+|\/+$/g, ''); }

    async function atomicWriteJson(AEFS, filePath, content, options) {
        try { return await AEFS.writeFile(filePath, content, options || { atomic: true }) === true; }
        catch (_) { return false; }
    }

    // 固定备份名只用于首次备份。重名时排他创建独立副本。
    async function backupCorruptFile(AEFS, filePath) {
        if (!AEFS || typeof AEFS.copyFile !== 'function') return false;
        try {
            if (await AEFS.copyFile(filePath, filePath + '.corrupt.bak', { strict: true }) === true) return true;
            var suffix = Date.now() + '-' + Math.random().toString(36).slice(2);
            return await AEFS.copyFile(filePath, filePath + '.corrupt-' + suffix + '.bak', { strict: true }) === true;
        } catch (_) { return false; }
    }

    // ── 清单三态读取（readFileResult 消费方单点）──
    // 清单类 JSON 读取统一走这里：presetStore/projectAssetStore 的 index.json
    // （接线）、refStore 的 refs.json 与本文件 _loadFoldersInner 的
    // .folders.json（接线）。注入的 AEFS 带
    // readFileResult（真实 AEFS）时三态直判：
    //   ok          → { state: 'ok', raw: text }     读得（含空文件 ok('')）
    //   NOT_FOUND   → { state: 'missing', raw: null } 真没有（首次启动，空重建合法）
    //   其他失败    → { state: 'failed', code, channel, message }
    //                 拿不到（CHANNEL_FAILURE）/不该读（REJECTED）——调用方必须中止
    //                 「按空重建 + 覆盖落盘」链：旧路径把读失败折叠为空索引，随后孤儿
    //                 重建 + _flushIndex 覆盖 index.json，用户维护的 notes 等元数据
    //                 永久丢失，且该分支无 .corrupt.bak 保护。
    // 旧式 fs（无 readFileResult，测试 mock/旧 AEFS）回退 readFile：null 按空重建
    // （真没有/拿不到不可分，旧行为逐字保持），异常原样上抛（load 中止，旧行为）。
    function readManifestThreeState(AEFS, filePath) {
        if (AEFS && typeof AEFS.readFileResult === 'function') {
            return AEFS.readFileResult(filePath).then(null, function () {
                // readFileResult 自身 reject（通道异常冒泡）同按拿不到处理
                return { ok: false, error: { code: 'CHANNEL_FAILURE', message: AEI18n.t('readFileResult 通道异常'), channel: null } };
            }).then(function (r) {
                if (r && r.ok === true) return { state: 'ok', raw: r.data };
                if (r && r.error && r.error.code === 'NOT_FOUND') return { state: 'missing', raw: null };
                return {
                    state: 'failed',
                    code: (r && r.error && r.error.code) || 'CHANNEL_FAILURE',
                    message: (r && r.error && r.error.message) || '',
                    channel: (r && r.error && r.error.channel) || null
                };
            });
        }
        return AEFS.readFile(filePath).then(function (raw) {
            // raw 可为 null（不存在/通道失败折叠态）——调用方 !raw 分支按空重建，
            // 与 readFile 直读行为逐字等价
            return { state: 'ok', raw: raw };
        });
    }

    // ── 归档（删除=归档，7 天后自动物理清理）──
    // 三库共用的常量与纯函数。归档区固定落在各库自己的 <base>/___archive__/ 下
    // （沿用 ___ 系统目录前缀，与 projectAssetStore 的 ___trash__ 同风格）。
    // 归档条目一律保留在索引中（archived/archivedAt），恢复即清标记——不引入
    // 文件夹级归档注册表：条目的 folder 字段本身就是恢复目标。
    var ARCHIVE_DIR_NAME = '___archive__';
    var ARCHIVE_TTL_MS = 7 * 24 * 3600 * 1000;

    // 'YYYYMMDD-HHmmss'（人类可读、可排序、与 cleanGarbage 的时间戳前缀同构）
    function archiveStamp(nowMs) {
        var d = new Date(nowMs == null ? Date.now() : nowMs);
        function p2(n) { return n < 10 ? '0' + n : String(n); }
        return String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate())
            + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    }

    // 名称段安全网：store 层用，防索引被篡改后拼出穿越路径。
    // 与 treeView.invalidNameSeg（入口校验，规则更全）分工：这里是"永远在"的兜底，
    // 不做 % / 控制字符 / DOS 名等入口级规则，只保路径语义安全（分隔符、. / ..、空）。
    function badNameSeg(name) {
        var s = String(name == null ? '' : name);
        if (!s) return AEI18n.t('名称为空');
        if (s.indexOf('/') !== -1 || s.indexOf('\\') !== -1) return AEI18n.t('名称不能含路径分隔符');
        if (s === '.' || s === '..') return AEI18n.t('名称不能为 . 或 ..');
        return null;
    }

    // 文件夹前缀匹配（'' = 根，匹配所有）：f === prefix 或 f 在 prefix 之下
    function folderUnder(f, prefix) {
        var a = _norm(f), b = _norm(prefix);
        if (b === '') return true;
        return a === b || a.indexOf(b + '/') === 0;
    }

    // 归档条目判定 + 剩余毫秒（无效/缺失 archivedAt 一律按"未过期"处理：宁留不误删）
    function isArchived(it) { return !!(it && it.archived); }
    function archiveExpiredAt(it, nowMs) {
        if (!isArchived(it)) return false;
        var t = Date.parse(it.archivedAt);
        if (isNaN(t)) return false;
        return (nowMs - t) >= ARCHIVE_TTL_MS;
    }

    // 路径是否位于 <base>/___archive__/ 之下（清扫第三道防线：只删自己写进去的东西）
    function underArchiveDir(base, p) {
        var b = String(base || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        var f = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        if (!b || !f) return false;
        return f.indexOf(b + '/' + ARCHIVE_DIR_NAME + '/') === 0;
    }

    // 各清单独立串行，目录迁移统一等待所有清单及文件夹的写入。
    var pendingWrites = new Set();
    var writeRevision = 0;
    var activeTransfers = 0;

    // 文件探测、批量复制、宿主对话框均可能先于索引入队，切换视图后仍要保护整个操作。
    function trackAssetTransfer(operation) {
        activeTransfers++;
        writeRevision++;
        operation.then(function () { activeTransfers--; }, function (err) {
            activeTransfers--;
            console.warn('[Assets] 操作失败:', err);
            if (global.AEToast) global.AEToast.error(AEI18n.t('操作失败'));
        });
    }

    function assetCleanupActive(io, dataDir) {
        if (!io || !dataDir || (global.AEFS !== undefined && global.AEFS !== io)) return false;
        var shared = global.AEShared;
        if (!shared || typeof shared.getDataDir !== 'function') return !global.AEFS && !!io;
        function key(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }
        try {
            var info = shared.getDataDir();
            return !!(info && info.dir && !info.fallback && key(info.dir) === key(dataDir));
        } catch (_) { return false; }
    }

    function archiveKey(p) {
        return typeof p === 'string' ? p.replace(/\\/g, '/').toLowerCase() : '';
    }

    // 归档件是归档区的直接子项。工程包只认自身目录中的主工程，不能和其他登记共用路径。
    function ownsArchive(base, items, it) {
        if (!it || it.archived !== true || !Number.isFinite(Date.parse(it.archivedAt)) ||
            typeof it.id !== 'string' || !/^[\w-]+$/.test(it.id)) return false;
        var preset = /\/presets$/i.test(base);
        if (preset ? (it.aepPath || it.targetFolder) : it.ffxPath) return false;
        var path = archiveKey(preset ? it.ffxPath : it.targetFolder || it.aepPath);
        var parent = archiveKey(base) + '/' + ARCHIVE_DIR_NAME + '/';
        if (!path.startsWith(parent) || !/^\d{8}-\d{6}_[^/\\:]+$/.test(path.slice(parent.length)) || /[. ]$/.test(path)) return false;
        if (preset ? !/\.ffx$/.test(path) : !it.targetFolder && !/\.aep$/.test(path)) return false;
        if (!preset && it.targetFolder) {
            var aep = archiveKey(it.aepPath);
            if (!aep.startsWith(path + '/') || !/^[^/\\:]+\.aep$/.test(aep.slice(path.length + 1))) return false;
        }
        return !items.some(function (other) {
            if (other === it) return false;
            if (!other || typeof other.id !== 'string' || other.id.toLowerCase() === it.id.toLowerCase()) return true;
            return [other.ffxPath, other.targetFolder, other.aepPath].some(function (p) {
                var key = archiveKey(p).replace(/\/+$/, '');
                return key && (key === path || key.startsWith(path + '/') || path.startsWith(key + '/'));
            });
        });
    }

    async function assetVersion(io, file) {
        try {
            var v = await io.realpathAsync(file, { fileVersion: true });
            return typeof v === 'string' && v ? v : null;
        } catch (_) { return null; }
    }

    // 单个文件按版本核对，工程包按相对路径和文件版本清单的摘要核对。
    async function archiveSnapshot(io, file, folder) {
        try {
            if (!folder) {
                var version = await assetVersion(io, file);
                return version && { version: version, files: [{ path: file, version: version }], dirs: [] };
            }
            var dirs = [folder], files = [], entries = [], seen = new Set();
            var primary = null;
            for (var i = 0; i < dirs.length; i++) {
                var dir = dirs[i];
                var list = await io.listFilesWithSize(dir, { fileVersion: true });
                var children = await io.listDirsResult(dir, { quiet: true });
                if (!Array.isArray(list) || !children || children.ok !== true || !Array.isArray(children.data)) return null;
                for (var child of children.data) {
                    if (typeof child !== 'string' || !child || /[\\/:]|[. ]$/.test(child)) return null;
                    var sub = dir + '/' + child;
                    if (seen.has(archiveKey(sub))) return null;
                    seen.add(archiveKey(sub));
                    entries.push(JSON.stringify([sub.slice(folder.length)]));
                    dirs.push(sub);
                }
                for (var f of list) {
                    if (!f || typeof f.name !== 'string' || !f.name || /[\\/:]|[. ]$/.test(f.name) ||
                        typeof f.fileVersion !== 'string' || !f.fileVersion) return null;
                    var path = dir + '/' + f.name;
                    if (seen.has(archiveKey(path))) return null;
                    seen.add(archiveKey(path));
                    entries.push(JSON.stringify([path.slice(folder.length), f.fileVersion]));
                    var target = { path: path, version: f.fileVersion };
                    if (archiveKey(path) === archiveKey(file)) primary = target;
                    else files.push(target);
                }
            }
            if (!primary && (file !== null || !files.length)) {
                return files.length ? null : { version: 'empty:' + JSON.stringify(entries.sort()), files: [], dirs: dirs.reverse() };
            }
            if (primary) files.push(primary);
            var bytes = new TextEncoder().encode(JSON.stringify(entries.sort()));
            var digest = await global.crypto.subtle.digest('SHA-256', bytes);
            var stamp = Array.from(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
            return { version: stamp, files: files, dirs: dirs.reverse() };
        } catch (_) { return null; }
    }

    async function archiveVersion(io, file, folder) {
        var snapshot = await archiveSnapshot(io, file, folder);
        return snapshot && snapshot.files.length ? snapshot.version : null;
    }

    async function prepareManifestCleanup(io, dataDir, manifest, items) {
        var panelIo = global.AEFS;
        function active() { return global.AEFS === panelIo && assetCleanupActive(io, dataDir); }
        if (!active() || !await canCleanPreviews(io, manifest)) return null;
        var version = await assetVersion(io, manifest);
        if (!version) return null;
        var read;
        try {
            read = await readManifestThreeState(io, manifest);
            if (read.state !== 'ok' || JSON.stringify(JSON.parse(read.raw).items) !== JSON.stringify(items)) return null;
        } catch (_) { return null; }
        async function current() {
            return active() && await assetVersion(io, manifest) === version && active();
        }
        return {
            current: current, active: active,
            writeOptions: { atomic: true, expectedVersion: version, expectedContent: read.raw }
        };
    }

    // 手动清理把确认范围限定在弹窗前已经核实的版本。
    async function prepareArchivePurge(io, dataDir, base, items, ids) {
        var scope = await prepareManifestCleanup(io, dataDir, base + '/index.json', items);
        if (!scope) return null;
        var versions = new Map(), unverified = 0;
        for (var it of items) {
            if (!it.archived || (ids && !ids.includes(it.id)) || !ownsArchive(base, items, it)) continue;
            var snapshot = await archiveSnapshot(io, it.ffxPath || it.aepPath, it.targetFolder);
            if (snapshot && snapshot.files.length && snapshot.version !== it.archiveVersion) unverified++;
            versions.set(it.id, snapshot && snapshot.version);
        }
        if (!await scope.current()) return null;
        return { versions: versions, current: scope.current, unverified: unverified };
    }

    async function prepareArchiveCleanup(io, dataDir, base, items, prepared) {
        var scope = await prepareManifestCleanup(io, dataDir, base + '/index.json', items);
        if (!scope || (prepared && !await prepared.current())) return null;
        scope.owns = function (it) {
            return ownsArchive(base, items, it) && (!prepared || prepared.versions.has(it.id));
        };
        scope.remove = async function (it, automatic) {
            var snapshot = await archiveSnapshot(io, it.ffxPath || it.aepPath, it.targetFolder);
            if (!snapshot) return false;
            // 自动清理要求归档时的版本与当前文件一致。没有版本的旧归档保留供手动核对。
            if (automatic && (!it.archiveVersion || snapshot.version !== it.archiveVersion)) return false;
            if (prepared && snapshot.version !== prepared.versions.get(it.id)) return false;
            for (var f of snapshot.files) {
                if (!await scope.current() ||
                    await io.deleteFile(f.path, { strict: true, expectedVersion: f.version }) !== true) return false;
            }
            for (var dir of snapshot.dirs) {
                if (!await scope.current() || await io.rmdir(dir, { strict: true }) !== true) return false;
            }
            return true;
        };
        return scope;
    }

    // 索引旁有损坏备份时可以发现并复制工程，所有来源与预览都需保留。
    async function manifestState(AEFS, manifest) {
        var pos = manifest.lastIndexOf('/');
        var dir = manifest.slice(0, pos), prefix = manifest.slice(pos + 1).toLowerCase() + '.';
        try {
            var names;
            if (AEFS.listFilesResult) {
                var list = await AEFS.listFilesResult(dir);
                if (!list || list.ok !== true) return 'unknown';
                names = list.data;
            } else names = await AEFS.listFiles(dir);
            if (!Array.isArray(names)) return 'unknown';
            var state = 'clean';
            for (var n of names) {
                if (typeof n !== 'string') return 'unknown';
                if (!n.toLowerCase().startsWith(prefix)) continue;
                if (!/^corrupt(?:-\d+-[a-z0-9]+)?\.bak$/i.test(n.slice(prefix.length))) return 'unknown';
                state = 'backup';
            }
            return state;
        } catch (_) { return 'unknown'; }
    }

    async function canCleanPreviews(AEFS, manifest) {
        return await manifestState(AEFS, manifest) === 'clean';
    }

    function createWriteQueue() {
        var tail = Promise.resolve();
        var loadError = null;
        function enqueue(fn, loading) {
            var operation = tail.then(function () {
                if (!loading && loadError) throw loadError;
                return fn();
            });
            pendingWrites.add(operation);
            writeRevision++;
            function settled() { pendingWrites.delete(operation); }
            tail = operation.then(function () {
                if (loading) loadError = null;
                settled();
            }, function (err) {
                if (loading) loadError = err || new Error('Manifest load failed');
                settled();
            });
            return operation;
        }
        // 读失败后仅允许重新加载，成功后再处理后续写入。
        enqueue.load = function (fn) { return enqueue(fn, true); };
        return enqueue;
    }

    async function flushForMigration() {
        if (activeTransfers) return false;
        try {
            while (pendingWrites.size) await Promise.all(pendingWrites);
        } catch (_) { return false; }
        if (activeTransfers) return false;
        var revision = writeRevision;
        return function () { return writeRevision === revision; };
    }

    // opts: { AEFS, foldersPath, logTag }
    function createFolderStoreMixin(opts) {
        opts = opts || {};
        var _AEFS = opts.AEFS;
        var _foldersPath = opts.foldersPath || '';
        var _logTag = opts.logTag || '[store]';
        var _folders = [];
        // hasEntries(folderPath) → bool：由 store 注入，判定该文件夹下是否还有条目。
        // 未注入时 listEmptyFolders 退化为旧行为（返回全部显式创建记录）
        var _hasEntries = typeof opts.hasEntries === 'function' ? opts.hasEntries : null;
        // listEntries() → 条目数组（调用方保证已排除归档）：由 store 注入。
        // 注入后 listEmptyFolders 走**一次扫描**（O(条目数 + 文件夹记录数)），不再对每条
        // 文件夹记录全量扫条目（旧路径是 O(文件夹记录 × 条目数)：素材引用库 38759 条目
        // × 1842 条记录实测 2214ms，而折叠/展开每次都调它 → 左树点击卡 2.4s）。
        // 未注入时仍回退 hasEntries / 旧行为，单测与旧调用方不受影响。
        var _listEntries = typeof opts.listEntries === 'function' ? opts.listEntries : null;

        // 串行化：.folders.json 全局共享，并发写会互相覆盖丢数据
        var _serialized = createWriteQueue();

        async function _saveFolders() {
            var ok = await global.AEAssetsShared.atomicWriteJson(_AEFS, _foldersPath, JSON.stringify(_folders));
            if (!ok) throw new Error(AEI18n.t('写入 .folders.json 失败'));
        }

        async function loadFolders() {
            return _serialized.load(_loadFoldersInner);
        }
        async function _loadFoldersInner() {
            // 三态读取（单点助手 readManifestThreeState，本文件内单点直调）——
            // 读失败（CHANNEL_FAILURE/REJECTED）时 throw 且不清空 _folders（读前不清空：
            // 中止加载后内存仍持旧记录，下次 createFolder 等写入不会用「空+新」覆盖
            // .folders.json——旧路径把读失败折叠为空记录，下一次文件夹操作即覆盖，
            // 全部空文件夹记录丢失）。NOT_FOUND（真没有）/ok('')（空文件）按空重建
            // （首次启动语义）。旧式 fs 回退 readFile：null 按空（旧行为）；异常上抛
            // （旧路径此处曾吞异常折叠为空——与 index.json 读路径语义对齐，不再静默）。
            var rs = await readManifestThreeState(_AEFS, _foldersPath);
            if (rs.state === 'failed') {
                throw new Error(AEI18n.t('.folders.json 读取失败(') + rs.code + (rs.channel ? '@' + rs.channel : '') + AEI18n.t(')，已中止加载以防覆盖'));
            }
            var parsed = [];
            if (rs.raw != null) {
                try {
                    parsed = JSON.parse(rs.raw);
                    if (!Array.isArray(parsed)) throw new Error('Invalid folder manifest');
                } catch (e) {
                    if (!await backupCorruptFile(_AEFS, _foldersPath)) throw new Error(AEI18n.t('文件夹清单损坏，无法备份，已暂停写入'));
                    console.warn(_logTag + ' 已备份损坏的文件夹清单:', _foldersPath);
                    parsed = [];
                }
            }
            _folders.length = 0;
            _folders.push.apply(_folders, parsed);
        }

        // 空文件夹判定：_folders 是"显式创建过"的文件夹记录（条目移入不移除记录，供清空后仍显示），
        // 其下有条目的文件夹不是空文件夹，必须过滤——否则 removeFolder 安全校验会被假空文件夹骗过
        //
        // 性能口径：注入 listEntries 时先**一次**遍历条目，把每个条目所在文件夹
        // 及其全部祖先登记进集合（前缀已登记即剪枝，同层/上层不会重复），再拿记录去查。
        // 复杂度 O(条目数 + 记录数)，与记录数无关；语义与逐条 hasEntries 等价
        // （hasEntries(fp) ≡ fp 或其子路径上有非归档条目 ≡ 集合里查得到 fp）。
        function _nonEmptyFolderSet() {
            var set = Object.create(null);
            var items = _listEntries() || [];
            for (var i = 0; i < items.length; i++) {
                var f = _norm(items[i] && items[i].folder);
                while (f) {
                    if (set[f]) break;   // 自身或祖先已登记 ⇒ 再往上必然都登记过
                    set[f] = true;
                    var k = f.lastIndexOf('/');
                    f = k > 0 ? f.slice(0, k) : '';
                }
            }
            return set;
        }
        function listEmptyFolders() {
            if (typeof _listEntries === 'function') {
                var nonEmpty = _nonEmptyFolderSet();
                return _folders.filter(function (fp) {
                    var n = _norm(fp);
                    // 根（空路径）不作为可归档的空文件夹：与其下有/无条目无关，一律按非空处理
                    return n ? !nonEmpty[n] : false;
                });
            }
            if (typeof _hasEntries !== 'function') return _folders.slice();
            return _folders.filter(function (fp) { return !_hasEntries(fp); });
        }

        async function createFolder(folderPath) {
            return _serialized(function () { return _createFolderInner(folderPath); });
        }
        async function _createFolderInner(folderPath) {
            var fp = _norm(folderPath);
            if (!fp) return false;
            if (badReservedFolderSeg(fp)) return false;   // 不得建系统保留目录（归档区/垃圾区）
            if (_folders.indexOf(fp) !== -1) return true;
            _folders.push(fp);
            try { await _saveFolders(); }
            catch (e) { _folders.pop(); throw e; }
            return true;
        }

        // 删除空文件夹记录（仅供 LLM 工具调用：仅当 _folders 包含该路径时删记录）
        // 对齐 projectAssetStore.deleteEmptyFolder / presetStore.deleteEmptyFolder 语义
        // 注意：此方法只删 .folders.json 中的虚拟记录，不动物理目录、不动条目
        async function deleteEmptyFolder(folderPath) {
            return _serialized(function () { return _deleteEmptyFolderInner(folderPath); });
        }
        async function _deleteEmptyFolderInner(folderPath) {
            var fp = _norm(folderPath);
            if (!fp) return false;
            var idx = _folders.indexOf(fp);
            if (idx === -1) return false;
            var removed = _folders.splice(idx, 1)[0];
            try { await _saveFolders(); }
            catch (e) { _folders.splice(idx, 0, removed); throw e; }
            return true;
        }

        // 归档整夹：移除该路径（含子路径）的全部空文件夹记录（返回被移除的记录）。
        // 与 syncFoldersOnRemove 的差别：本方法 await + 写盘失败抛错（回滚内存），
        // 供工具回执如实报告"已移除文件夹记录"；syncFoldersOnRemove 是删除后的
        // fire-and-forget 顺带清理，语义不同不合并。
        async function removeFolderRecords(folderPath) {
            return _serialized(function () { return _removeFolderRecordsInner(folderPath); });
        }
        async function _removeFolderRecordsInner(folderPath) {
            var fN = _norm(folderPath);
            if (!fN) return [];   // 根路径不参与（调用方已拒绝根归档）
            var removed = [];
            var kept = _folders.filter(function (fp) {
                if (folderUnder(fp, fN)) { removed.push(_norm(fp)); return false; }
                return true;
            });
            if (!removed.length) return [];
            var saved = _folders.slice();
            _folders.length = 0;
            _folders.push.apply(_folders, kept);
            try { await _saveFolders(); }
            catch (e) {
                _folders.length = 0;
                _folders.push.apply(_folders, saved);
                throw e;
            }
            return removed;
        }

        // 重命名文件夹后同步 _folders：改名匹配的空文件夹路径 + 去重
        async function syncFoldersOnRename(oldN, newN) {
            return _serialized(function () { return _syncFoldersOnRenameInner(oldN, newN); });
        }
        async function _syncFoldersOnRenameInner(oldN, newN) {
            // 快照回滚（对齐 _deleteEmptyFolderInner）：先改内存再写盘，写盘失败必须还原内存，
            // 否则内存态与磁盘态分裂，后续任意成功写盘会把不一致状态固化
            var saved = _folders.slice();
            var oldNL = oldN.length;
            for (var i = 0; i < _folders.length; i++) {
                if (_folders[i] === oldN) _folders[i] = newN;
                else if (oldNL > 0 && _folders[i].indexOf(oldN + '/') === 0)
                    _folders[i] = _norm(newN + '/' + _folders[i].slice(oldNL + 1));
                else if (oldNL === 0)
                    // 根目录重命名：所有空文件夹统一前缀到 newN 下
                    _folders[i] = _norm(newN + '/' + _folders[i]);
            }
            var seen = {};
            var filtered = _folders.filter(function (fp) { if (seen[fp]) return false; seen[fp] = true; return true; });
            _folders.length = 0;
            _folders.push.apply(_folders, filtered);
            try { await _saveFolders(); }
            catch (e) {
                _folders.length = 0;
                _folders.push.apply(_folders, saved);
                throw e;
            }
        }

        // 删除文件夹后同步 _folders：移除匹配的空文件夹路径
        // _under: function(f, prefix) → bool，调用方传自己的 _under 实现
        function syncFoldersOnRemove(fN, _under) {
            // 通过 _serialized 排队确保写入顺序，但 fire-and-forget（调用方不 await）
            _serialized(function () { return _syncFoldersOnRemoveInner(fN, _under); }).catch(function (e) {
                console.warn(_logTag + ' 删除文件夹后同步 .folders.json 失败: ' + (e && e.message ? e.message : e));
            });
        }
        async function _syncFoldersOnRemoveInner(fN, _under) {
            var changed = false;
            var filtered = _folders.filter(function (fp) {
                if (_under(fp, fN)) { changed = true; return false; }
                return true;
            });
            if (changed) {
                // 快照回滚（对齐 _deleteEmptyFolderInner）：写盘失败还原内存，防内存态与磁盘态分裂
                var saved = _folders.slice();
                _folders.length = 0;
                _folders.push.apply(_folders, filtered);
                try { await _saveFolders(); }
                catch (e) {
                    _folders.length = 0;
                    _folders.push.apply(_folders, saved);
                    throw e;
                }
            }
        }

        return {
            _folders: _folders,
            loadFolders: loadFolders,
            _saveFolders: _saveFolders,
            createFolder: createFolder,
            listEmptyFolders: listEmptyFolders,
            deleteEmptyFolder: deleteEmptyFolder,
            removeFolderRecords: removeFolderRecords,
            syncFoldersOnRename: syncFoldersOnRename,
            syncFoldersOnRemove: syncFoldersOnRemove
        };
    }

    // 核验与后续索引操作在各库的同一写队列内运行。
    async function probeAssets(aefs, items, field, ids, missingOnly) {
        var scope = ids ? new Set(ids) : null;
        var targets = items.filter(function (it) {
            return !isArchived(it) && (!scope || scope.has(it.id)) && (!missingOnly || it.missing);
        });
        var states = new Map();
        var unknownIds = [];
        var paths = targets.map(function (it) { return it[field]; });
        var results;
        if (paths.length) {
            try { results = await aefs.existsBatch(paths, { preserveUnknown: true }); }
            catch (_) { results = null; }
        }
        targets.forEach(function (it, i) {
            var exists = Array.isArray(results) && paths[i] ? results[i] : null;
            if (typeof exists === 'boolean') states.set(it, exists);
            else unknownIds.push(it.id);
        });
        return { states: states, unknownIds: unknownIds };
    }

    async function scanAssetPaths(aefs, items, field, save) {
        var probe = await probeAssets(aefs, items, field);
        var changes = [];
        var missingCount = 0;
        probe.states.forEach(function (exists, it) {
            if (!exists) missingCount++;
            if (it.missing === !exists) return;
            changes.push({ item: it, prev: it.missing });
            it.missing = !exists;
        });
        if (changes.length) {
            try { await save(); }
            catch (err) {
                changes.forEach(function (p) { p.item.missing = p.prev; });
                throw err;
            }
        }
        return { missingCount: missingCount, changed: changes.length > 0, unknownIds: probe.unknownIds };
    }

    global.AEAssetsShared.probeAssets = probeAssets;
    global.AEAssetsShared.scanAssetPaths = scanAssetPaths;
    global.AEAssetsShared.createWriteQueue = createWriteQueue;
    global.AEAssetsShared.trackAssetTransfer = trackAssetTransfer;
    global.AEAssetsShared.flushForMigration = flushForMigration;
    global.AEAssetsShared.createFolderStoreMixin = createFolderStoreMixin;
    // 原子写/损坏备份助手导出——refStore/presetStore/projectAssetStore 复用
    // （本文件先于三个 store 加载，见 scripts.manifest.js 顺序）
    global.AEAssetsShared.atomicWriteJson = atomicWriteJson;
    global.AEAssetsShared.backupCorruptFile = backupCorruptFile;
    global.AEAssetsShared.manifestState = manifestState;
    global.AEAssetsShared.canCleanPreviews = canCleanPreviews;
    global.AEAssetsShared.prepareManifestCleanup = prepareManifestCleanup;
    global.AEAssetsShared.prepareArchivePurge = prepareArchivePurge;
    global.AEAssetsShared.archiveVersion = archiveVersion;
    global.AEAssetsShared.snapshotAssetFiles = archiveSnapshot;
    global.AEAssetsShared.assetVersion = assetVersion;
    global.AEAssetsShared.prepareArchiveCleanup = prepareArchiveCleanup;
    global.AEAssetsShared.assetCleanupActive = assetCleanupActive;
    // 三态读取助手导出——presetStore/projectAssetStore 复用
    global.AEAssetsShared.readManifestThreeState = readManifestThreeState;
    // 归档常量与纯函数（三 store 共用；导出供 bootstrap 回执与单测注入 now 使用）
    global.AEAssetsShared.ARCHIVE_DIR_NAME = ARCHIVE_DIR_NAME;
    global.AEAssetsShared.ARCHIVE_TTL_MS = ARCHIVE_TTL_MS;
    global.AEAssetsShared.archiveStamp = archiveStamp;
    global.AEAssetsShared.folderUnder = folderUnder;
    global.AEAssetsShared.badNameSeg = badNameSeg;
    global.AEAssetsShared.badReservedFolderSeg = badReservedFolderSeg;
    global.AEAssetsShared.isArchived = isArchived;
    global.AEAssetsShared.archiveExpiredAt = archiveExpiredAt;
    global.AEAssetsShared.underArchiveDir = underArchiveDir;
    // 系统保留目录段：归档区/垃圾区由系统管理——文件夹路径不得含这些段，
    // 否则与系统目录物理同路径（预设库是实体目录），或留下树上无法操作的虚拟文件夹。
    // 入口防线在 UI（invalidNameSeg(folderOnly)）与 LLM 工具（_reservedFolderGuard）；
    // 这里是 store 层兜底（任何新调用方都不会踩坑）。命中返回该段名，无则 null。
    function badReservedFolderSeg(folderPath) {
        var segs = String(folderPath == null ? '' : folderPath)
            .replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
            .split('/').filter(function (x) { return x !== ''; });
        for (var i = 0; i < segs.length; i++) {
            if (segs[i].toLowerCase() === ARCHIVE_DIR_NAME) return ARCHIVE_DIR_NAME;
            if (segs[i].toLowerCase().indexOf('___trash__') === 0) return segs[i];
        }
        return null;
    }

    // 归档批量的两级上限（bootstrap 入口校验 + store 兜底共用）
    global.AEAssetsShared.ARCHIVE_MAX_IDS = 200;
    global.AEAssetsShared.ARCHIVE_MAX_FOLDER = 1000;
})(window);
