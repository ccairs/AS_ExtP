(function (global) {
    global.AEAssetsShared = global.AEAssetsShared || {};

    var NS = 'project-assets';

    // 索引字段 sourceName 的固定源文：落盘值与界面语言无关（t() 只在显示侧查询；
    // 旧数据可能是任何语言的同值文本，读侧不比较、不迁移）。
    var SOURCE_NAME_PROJECT = '工程';
    var SOURCE_NAME_BUNDLE = '工程包';

    function _norm(f) { return String(f || '').replace(/^\/+|\/+$/g, ''); }
    // 归档态判定（热路径内联判据；语义与 AEAssetsShared.isArchived 一致）
    function _isArch(it) { return !!(it && it.archived); }
    function _genId() { return 'pa_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10); }
    function _now() { return new Date().toISOString(); }

    // 纯函数：aep 文件名 → 基名（去 .aep）
    function assetBaseName(fileName) {
        return String(fileName || '').replace(/\.aep$/i, '');
    }

    // ── 共享目录检测：拖入 / 孤儿标准化 / 垃圾检测三处共用 ──
    // 规则：AE 打包标准 = 1 .aep + 1 资产文件夹 + txt报告（非.aep忽略）
    //   只有 .aep（N个）      → projects，N 个独立工程
    //   只有子文件夹           → container，递归深入
    //   1 .aep + 1 子文件夹    → projects，1 个工程包（子文件夹是资产）
    //   1 .aep + 多子文件夹    → invalid（非标准 AE 打包结构）
    //   N≥2 .aep + 子文件夹    → invalid（多个工程争资产）
    // 整理依赖完整的文件和子目录清单。读取失败时不把目录当成仅含主文件的工程。
    async function _projectEntries(io, dir, which, checked) {
        if (checked && typeof io[which + 'Result'] === 'function') {
            var result = await io[which + 'Result'](dir, { quiet: true });
            return result && result.ok === true && Array.isArray(result.data) ? result.data : null;
        }
        var names = await (io[which + 'Async'] ? io[which + 'Async'](dir) : io[which](dir));
        return Array.isArray(names) ? names : null;
    }

    async function classifyDir(AEFS, dirPath, checked) {
        var files, subDirs;
        try {
            files = await _projectEntries(AEFS, dirPath, 'listFiles', checked);
            subDirs = await _projectEntries(AEFS, dirPath, 'listDirs', checked);
        } catch (_) { return { type: 'unavailable' }; }
        if (!files || !subDirs) return { type: 'unavailable' };
        var aeps = files.filter(function (file) { return /\.aep$/i.test(file); });

        if (aeps.length === 0 && subDirs.length === 0) {
            return { type: 'empty' };
        }
        if (aeps.length === 0) {
            return { type: 'container', subDirs: subDirs };
        }
        if (subDirs.length === 0) {
            return { type: 'projects', projects: aeps.map(function (fn) { return { name: fn, hasAssets: false }; }) };
        }
        if (aeps.length === 1 && subDirs.length === 1) {
            return { type: 'projects', projects: [{ name: aeps[0], hasAssets: true, assetDir: subDirs[0] }] };
        }
        return { type: 'invalid', reason: AEI18n.t('结构非标准 AE 打包（应为 1 .aep + 1 资产文件夹）') };
    }

    // 递归遍历：projects → onProject(dirPath, project)；invalid → onInvalid(dirPath, reason)；container → 递归；empty → 跳过
    // onProgress 在本目录处理完成后才触发（"已检查 N 个目录"计完整处理的目录），
    // isCancelled 每层入口检查——取消只中止尚未开始的目录，正在处理的目录（含其 onProject）
    // 先跑完，取消时已发现的工程不丢失。
    async function walkDir(AEFS, dirPath, callbacks) {
        var onProject = callbacks.onProject || function () {};
        var onInvalid = callbacks.onInvalid || function () {};
        var onProgress = callbacks.onProgress || null;
        // isCancelled() 可选：返回 true 时中止遍历（每层入口检查，递归调用自然短路）
        var isCancelled = callbacks.isCancelled || null;
        if (isCancelled && isCancelled()) return;
        var cls = await classifyDir(AEFS, dirPath, callbacks.checked);
        if (cls.type === 'projects') {
            for (var i = 0; i < cls.projects.length; i++) {
                await onProject(dirPath, cls.projects[i]);
            }
        } else if (cls.type === 'container') {
            for (var d = 0; d < cls.subDirs.length; d++) {
                if (isCancelled && isCancelled()) break;
                await walkDir(AEFS, dirPath + '/' + cls.subDirs[d], callbacks);
            }
        } else if (cls.type === 'invalid') {
            await onInvalid(dirPath, cls.reason);
        }
        if (onProgress) onProgress();
    }

    // 判断目录树里是否包含至少一个合法工程（垃圾检测用）
    async function hasValidProject(AEFS, dirPath) {
        var cls = await classifyDir(AEFS, dirPath);
        if (cls.type === 'projects') return true;
        if (cls.type === 'container') {
            for (var d = 0; d < cls.subDirs.length; d++) {
                if (await hasValidProject(AEFS, dirPath + '/' + cls.subDirs[d])) return true;
            }
        }
        return false;
    }

    var TRASH_PREFIX = '___trash__';

    function _projectSegment(name) {
        if (typeof name !== 'string' || !name || /[\\/:]|[. ]$/.test(name)) return false;
        var key = name.toLowerCase();
        return key !== (global.AEAssetsShared.ARCHIVE_DIR_NAME || '___archive__') && !key.startsWith(TRASH_PREFIX) &&
            !/^index\.json(?:\.|$)|^\.folders\.json(?:\.|$)|\.(?:part|bak)$|\.recovery-/i.test(name);
    }

    function invalidProjectName(name) {
        var invalid = global.AEAssetsShared.invalidNameSeg;
        var reason = invalid && invalid(name, true);
        return reason || (_projectSegment(name) ? null : AEI18n.t('名称非法'));
    }

    global.AEAssetsShared.invalidProjectName = invalidProjectName;
    global.AEAssetsShared.assetBaseName = assetBaseName;
    global.AEAssetsShared.classifyDir = classifyDir;
    global.AEAssetsShared.walkDir = walkDir;
    global.AEAssetsShared.hasValidProject = hasValidProject;

    // opts: { AEFS, dataDir, hostApi }
    function createProjectAssetStore(opts) {
        opts = opts || {};
        var _AEFS = opts.AEFS || global.AEFS;
        var dataDir = opts.dataDir || (global.AEShared && global.AEShared.getDataDir ? global.AEShared.getDataDir().dir : '');
        var _base = String(dataDir).replace(/\\/g, '/').replace(/\/+$/, '') + '/assets/' + NS;
        // 垃圾区：所有垃圾统一移入 _base/___trash__/ 文件夹内（跨目录无法原子 rename，copy+delete 实现 move）。
        // TRASH_PREFIX 为旧方案的就地改名前缀，遗留带前缀条目会被垃圾检测并入垃圾区文件夹。
        var TRASH_DIR = TRASH_PREFIX;
        // 归档区（删除=归档）：与垃圾区同层的系统目录。
        // 结构性排除点：标准化 ①②④ 不碰、垃圾检测不列、_discoverOrphans 类扫描不存在于本库。
        var ARCHIVE_DIR = global.AEAssetsShared.ARCHIVE_DIR_NAME;
        var _items = [];
        // 上次清扫留痕：{ at, deleted, failed, kept }——UI 归档面板头部展示
        var _lastSweep = null;
        var _indexPath = _base + '/index.json';
        // 预览帧协作件：落盘 / 删除 / 回收统一走 previewStore（两库同形，见该文件头）。
        // 落点是**库外**独立根 <dataDir>/assets/previews/project-assets/<id>/preview.jpg——
        // 不写进条目目录，因为 classifyDir 判「1 .aep + 多子目录 → invalid」，预览子目录会让
        // 条目被当垃圾移走；写条目目录根部虽可行，但与预设库形成两套路径/两套生命周期。
        // 懒解析：manifest 里 previewStore.js 先于本文件加载，生产环境必然可用；只加载本文件
        // 的沙箱里可能缺失，此时预览相关动作降级为 no-op 并 warn 一次（不静默）。预览是附加物，
        // 缺它不该让素材库主功能构造失败。
        var _preview = null;
        var _previewWarned = false;
        function _previewStore() {
            if (_preview) return _preview;
            var SH = global.AEAssetsShared;
            if (!SH || typeof SH.createPreviewStore !== 'function') {
                if (!_previewWarned) {
                    _previewWarned = true;
                    console.warn('[projectAssetStore] previewStore 未加载：预览帧删除/回收降级为 no-op');
                }
                return null;
            }
            _preview = SH.createPreviewStore({ AEFS: _AEFS, dataDir: dataDir, lib: 'project-assets' });
            return _preview;
        }
        // 保留的来源和中断后待核对的副本不参与重复导入或残留清理。
        var _migratedSources = [];
        var _indexUncertain = false;
        var _garbageScans = new WeakMap();
        // 标准化阶段非法文件名 toast 会话级去重——每次 load 都跑 _standardize，
        // 同一非法文件名无去重会持续弹 toast 轰炸（键为 .aep 完整路径）
        var _stdToastShown = {};
        var _fm = global.AEAssetsShared.createFolderStoreMixin({
            AEFS: _AEFS,
            foldersPath: _base + '/.folders.json',
            logTag: '[projectAssetStore]',
            // 空文件夹判定的批量数据源：listEmptyFolders 用它一次扫描建"含条目文件夹集合"
            // （旧路径对每条文件夹记录全量扫 _items，万级条目下是秒级；折叠/展开都会触发）。
            // list() 已排除归档条目，与 hasEntries 口径一致。
            listEntries: function () { return list(); },
            // 空文件夹判定：其下有条目（含子层级）的文件夹不是空文件夹（防 removeFolder 假空校验）
            // 归档条目不算条目（归档整夹后原虚拟文件夹应自然消失/可被 removeFolder 清理）
            // 注：注入 listEntries 后本函数只作兼容回退（未注入时的旧路径）。
            hasEntries: function (fp) {
                var n = String(fp || '').replace(/^\/+|\/+$/g, '');
                return _items.some(function (x) {
                    if (_isArch(x)) return false;
                    var f = String(x.folder || '').replace(/^\/+|\/+$/g, '');
                    return f === n || (n.length > 0 && f.indexOf(n + '/') === 0);
                });
            }
        });
        var _folders = _fm._folders;

        // 写串行化：共享 index.json，并发写会互相覆盖丢数据
        var _writes = global.AEAssetsShared.createWriteQueue();
        function _serialized(fn) {
            return _writes(function () {
                if (_indexUncertain) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                return fn();
            });
        }

        function getBaseDir() { return _base; }
        // list() 默认排除归档条目（归档区对常规读路径/UI 树不可见；
        // 归档条目经 listArchive() 或 getById() 访问）
        function list() { return _items.filter(function (x) { return !_isArch(x); }); }
        function getLastSweep() { return _lastSweep; }

        function listArchive() { return _items.filter(function (x) { return _isArch(x); }).slice(); }

        // 归档区内未登记项（盘上有、索引无）：不删、不自动登记，仅报告（fail-safe 可见性）
        async function listUnregisteredArchive() {
            var out = [];
            var archiveDir = _archiveDirPath();
            var files = [];
            try { files = await _AEFS.listFilesAsync(archiveDir); } catch (_) { return out; }
            var subDirs = [];
            try { subDirs = await _AEFS.listDirsAsync(archiveDir); } catch (_) { subDirs = []; }
            var all = (files || []).concat(subDirs || []);
            for (var i = 0; i < all.length; i++) {
                var p = archiveDir + '/' + all[i];
                var known = _items.some(function (x) { return x.targetFolder === p || x.aepPath === p; });
                if (!known) out.push(p);
            }
            return out;
        }
        function getById(id) {
            for (var i = 0; i < _items.length; i++) {
                if (_items[i].id === id) return _items[i];
            }
            return null;
        }

        async function load() {
            return _writes.load(_loadInner);
        }
        async function _loadInner() {
            _garbageScans = new WeakMap();
            // 三态读取（单点助手 readManifestThreeState）——读失败
            // （CHANNEL_FAILURE/REJECTED）时中止本次加载：旧路径把读失败折叠为空索引，
            // 随后 _standardize 重建落盘 + _flushIndex 覆盖 index.json，用户维护的
            // notes 等元数据永久丢失（且此分支无 .corrupt.bak 保护）。
            // NOT_FOUND（真没有）/ok('')（空文件）按空重建，与旧 readFile null
            // 折叠口径逐字等价。
            var rs = await global.AEAssetsShared.readManifestThreeState(_AEFS, _indexPath);
            if (rs.state === 'failed') {
                throw new Error(AEI18n.t('工程素材库 index.json 读取失败(') + rs.code + (rs.channel ? '@' + rs.channel : '') + AEI18n.t(')，已中止加载以防覆盖'));
            }
            var raw = rs.raw;
            var canCleanPreviews = !!raw && await global.AEAssetsShared.canCleanPreviews(_AEFS, _indexPath);
            var pendingCopy = null;
            if (raw == null) { _items = []; _migratedSources = []; }
            else {
                try {
                    var data = JSON.parse(raw);
                    if (!data || !Array.isArray(data.items)) throw new Error('Invalid asset manifest');
                    _items = data.items;
                    _migratedSources = Array.isArray(data && data.migratedSources) ? data.migratedSources : [];
                    pendingCopy = data.pendingCopy;
                } catch (e) {
                    canCleanPreviews = false;
                    if (!await global.AEAssetsShared.backupCorruptFile(_AEFS, _indexPath)) {
                        throw new Error(AEI18n.t('素材清单损坏，无法备份，已暂停写入') + ' ' + _indexPath);
                    }
                    console.warn('[Assets] 已备份损坏的清单:', _indexPath);
                    _items = [];
                    _migratedSources = [];
                }
            }
            _indexUncertain = false;
            var stdStats = await _standardize(raw, pendingCopy);
            await _fm.loadFolders();
            // 预览回收：保留集合 = 当前索引持有的全部 id（存活 ∪ 已归档——归档→恢复往返
            // 期间条目仍在 _items 里带 archived 标志，预览必须留着）。
            // 兜住所有删除挂点够不到的角落：崩溃中断的删除、cleanMissing、missing 分支的
            // 归档、addMeta 覆盖旧 id、_dedupById 重发 id、索引损坏后重建。
            try {
                var _pvGc = canCleanPreviews && _previewStore();
                if (_pvGc) {
                    var _keepIds = [];
                    for (var _pi = 0; _pi < _items.length; _pi++) _keepIds.push(_items[_pi].id);
                    await _pvGc.gc(_keepIds, _indexPath, _items);
                }
            } catch (_) {}
            return stdStats;
        }

        async function _flushIndex(options, pendingCopy) {
            if (_indexUncertain) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
            var content = JSON.stringify({ version: 1, items: _items, migratedSources: _migratedSources, pendingCopy: pendingCopy }, null, 2);
            var ok = await global.AEAssetsShared.atomicWriteJson(_AEFS, _indexPath, content, options);
            if (!ok && options && options.expectedVersion && options.expectedContent !== content) {
                var SH = global.AEAssetsShared;
                var check = await SH.readManifestThreeState(_AEFS, _indexPath);
                ok = check.state === 'ok' && check.raw === content && SH.assetCleanupActive(_AEFS, dataDir);
                if (ok && options.onPublished) options.onPublished(await SH.assetVersion(_AEFS, _indexPath));
                if (!ok && (check.state !== 'ok' || check.raw !== options.expectedContent)) _indexUncertain = true;
            }
            if (!ok) { console.warn('[projectAssetStore] 写 index.json 失败'); throw new Error(AEI18n.t('写入 index.json 失败')); }
            if (options && options.onPublished) return content;
        }

        // 同 id 去重：发现重复时给其余条目重新分配 id（不删除数据）
        function _dedupById() {
            var byId = Object.create(null);
            for (var i = 0; i < _items.length; i++) {
                var m = _items[i];
                (byId[m.id] = byId[m.id] || []).push(m);
            }
            var ids = Object.keys(byId);
            if (ids.length === _items.length) return;   // 无冲突，零额外 I/O
            var changed = false;
            for (var k = 0; k < ids.length; k++) {
                var group = byId[ids[k]];
                if (group.length === 1) continue;
                console.warn('[projectAssetStore] 检测到重复 id ' + ids[k] + '，重新分配');
                for (var g = 1; g < group.length; g++) {
                    group[g].id = _genId();
                    changed = true;
                }
            }
            return changed;
        }

        function _pathKey(p) {
            return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        }

        function _projectName(name) { return !invalidProjectName(name); }

        function _projectDir(dir) {
            var parent = _pathKey(_base) + '/';
            var key = _pathKey(dir);
            return key.startsWith(parent) && key.slice(parent.length).split('/').every(_projectSegment);
        }

        function _canAlign(item) {
            if (!item || _isArch(item) || !_projectSegment(item.name) || !_projectDir(item.targetFolder) ||
                !_projectSegment(_baseNameFromFile(item.aepPath)) || !/\.aep$/i.test(item.aepPath)) return false;
            var folder = _pathKey(item.targetFolder);
            return folder === _pathKey(_base + '/' + _baseNameFromFile(item.targetFolder)) &&
                _pathKey(item.aepPath) === folder + '/' + _pathKey(_baseNameFromFile(item.aepPath)) &&
                !(global.AEAssetsShared.invalidNameSeg && global.AEAssetsShared.invalidNameSeg(item.name));
        }

        function _projectOccupied(path, exclude) {
            var key = _pathKey(path);
            return _items.some(function (other) {
                if (other === exclude) return false;
                return [other.targetFolder, other.aepPath].some(function (p) {
                    var otherKey = _pathKey(p);
                    return otherKey && (otherKey === key || otherKey.startsWith(key + '/') || key.startsWith(otherKey + '/'));
                });
            });
        }

        // 实体目录只能对应一个条目，虚拟分类不参与磁盘路径判断。
        function _ownsProject(it) {
            var dir = it.targetFolder, path = it.aepPath;
            if ((!_isArch(it) && !_projectName(it.name)) || !/\.aep$/i.test(path) || _projectOccupied(dir || path, it)) return false;
            if (dir && _pathKey(path) !== _pathKey(dir) + '/' + _pathKey(_baseNameFromFile(path))) return false;
            if (_isArch(it)) {
                var root = _pathKey(_archiveDirPath()) + '/';
                var key = _pathKey(dir || path);
                return key.startsWith(root) && _projectSegment(key.slice(root.length)) &&
                    _projectSegment(_baseNameFromFile(path));
            }
            if (dir) return _projectDir(dir) && _projectDir(path);
            return !_inProjectAssets(path) || _projectDir(path);
        }

        async function _looseProjectReady(dir, dest) {
            if (dir !== _base) {
                var children = await _projectEntries(_AEFS, dir, 'listDirs', true);
                if (!children || children.length) return false;
            }
            if (!dest) return true;
            var parent = dest.slice(0, dest.lastIndexOf('/'));
            var subdirs = await _projectEntries(_AEFS, parent, 'listDirs', true);
            var files = await _AEFS.listFilesWithSize(parent, { fileVersion: true });
            return subdirs && !subdirs.length && Array.isArray(files) && files.length === 1 &&
                files[0].name === _baseNameFromFile(dest);
        }

        // 新位置排他创建。索引写入失败或任一副本变化时保留两边的文件。
        async function _stageProjectMove(dir, file, target, bundle, active, reserve) {
            var SH = global.AEAssetsShared;
            var path = dir + '/' + file, dest = target + '/' + file;
            if (_pathKey(path) === _pathKey(dest) || !active()) return null;
            var source = await SH.snapshotAssetFiles(_AEFS, path, bundle && dir);
            if (!source || !source.files.length || !active()) return null;
            if (bundle) {
                if (source.dirs.filter(function (p) { return p.slice(dir.length + 1).split('/').length === 1 && p !== dir; }).length !== 1) return null;
                if (source.dirs.some(function (p) { return !_projectDir(p); }) ||
                    source.files.some(function (f) { return !_projectSegment(_baseNameFromFile(f.path)) ||
                        (/\.aep$/i.test(f.path) && _pathKey(f.path) !== _pathKey(path)); })) return null;
                if (!await reserve(source) || !active()) return null;
                if (await _AEFS.copyDirAsync(dir, target, { strict: true }) !== true) return null;
            } else {
                if (!await _looseProjectReady(dir) || !active() || !await reserve(source) || !active() ||
                    await _AEFS.copyFileAsync(path, dest, { strict: true, newParent: true }) !== true ||
                    !await _looseProjectReady(dir, dest)) return null;
            }
            var copy = await SH.snapshotAssetFiles(_AEFS, dest, bundle && target);
            if (!active()) return null;
            return _matchCopies(source, copy, dir, target, path, dest, bundle);
        }

        function _matchCopies(source, copy, dir, target, path, dest, bundle) {
            if (!copy || source.files.length !== copy.files.length || source.dirs.length !== copy.dirs.length) return null;
            var dirs = new Set(copy.dirs);
            if (source.dirs.some(function (d) { return !dirs.has(target + d.slice(dir.length)); })) return null;
            var versions = new Map();
            for (var f of copy.files) versions.set(f.path, f.version);
            for (var original of source.files) {
                var to = target + original.path.slice(dir.length);
                if (!versions.has(to)) return null;
                original.copy = { path: to, version: versions.get(to) };
            }
            return { source: source, copy: copy, path: path, dest: dest, dir: dir, bundle: bundle, target: target };
        }

        function _copyGuard(file, manifestVersion) {
            return { path: file.copy.path, version: file.copy.version,
                manifest: _indexPath, manifestVersion: manifestVersion };
        }

        async function _verifyProjectCopy(move, manifestVersion, active) {
            for (var f of move.source.files) {
                if (!active() || await _AEFS.realpathAsync(f.path, {
                    fileVersion: true, expectedVersion: f.version, verifyCopy: _copyGuard(f, manifestVersion)
                }) !== f.version) return false;
            }
            return active() && await global.AEAssetsShared.assetVersion(_AEFS, _indexPath) === manifestVersion;
        }

        async function _finishProjectMove(move, scope) {
            var SH = global.AEAssetsShared;
            if (!move.bundle && !move.trash && !move.archive && !await _looseProjectReady(move.dir, move.dest)) return false;
            var source = await SH.snapshotAssetFiles(_AEFS, move.path, move.bundle && move.dir);
            var copy = await SH.snapshotAssetFiles(_AEFS, move.dest, move.bundle && move.target);
            if (!source || !copy || source.version !== move.source.version || copy.version !== move.copy.version) return false;
            // 素材先于主工程处理。Bridge 在移除原件前同时复核副本与索引。
            for (var f of move.source.files) {
                if (await SH.assetVersion(_AEFS, f.copy.path) !== f.copy.version || !await scope.current() ||
                    await _AEFS.deleteFile(f.path, { strict: true, expectedVersion: f.version,
                        copiedTo: _copyGuard(f, scope.writeOptions.expectedVersion) }) !== true) return false;
                if (move.archive) move.deleted++;
            }
            for (var dir of move.source.dirs) {
                if (!await scope.current() || await _AEFS.rmdir(dir, { strict: true }) !== true) return false;
            }
            return true;
        }

        // 整理期间的每次索引写入都以前一次读取或发布的内容为准。
        async function _standardize(raw, interrupted) {
            var SH = global.AEAssetsShared, panelIo = global.AEFS;
            var stdImported = 0, stdAligned = 0, loadError = null;
            var lastVersion = raw != null ? await SH.assetVersion(_AEFS, _indexPath) : null;
            async function publishedScope() {
                var scope = await SH.prepareManifestCleanup(_AEFS, dataDir, _indexPath, _items);
                if (!scope || scope.writeOptions.expectedContent !== raw ||
                    (lastVersion && lastVersion !== scope.writeOptions.expectedVersion)) {
                    loadError = new Error(AEI18n.t('写入 index.json 失败'));
                    return null;
                }
                return scope;
            }
            function active() {
                return !loadError && global.AEFS === panelIo && SH.assetCleanupActive(_AEFS, dataDir);
            }
            async function publish(pendingCopy) {
                if (!active()) return false;
                var opts = raw == null ? { exclusive: true } : { atomic: true, expectedContent: raw };
                if (lastVersion) opts.expectedVersion = lastVersion;
                var published = null;
                opts.onPublished = function (v) { published = v; };
                try {
                    raw = await _flushIndex(opts, pendingCopy);
                    lastVersion = published;
                    return true;
                } catch (e) {
                    loadError = e;
                    return false;
                }
            }

            var changed = _dedupById();
            var retained = new Set();
            // 上次在复制和登记之间中断。未登记的副本可能不完整，保留它并从已核实的来源重新入库。
            if (interrupted && _projectDir(interrupted.source) && _projectDir(interrupted.destination) &&
                _pathKey(interrupted.source) !== _pathKey(interrupted.destination) &&
                /\.aep$/i.test(interrupted.source) && _baseNameFromFile(interrupted.source) === _baseNameFromFile(interrupted.destination)) {
                var from = interrupted.source, to = interrupted.destination;
                var sourceState = await _probePathState(from), targetState = await _probePathState(to);
                if (sourceState === 'unknown' || targetState === 'unknown') throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                if (sourceState === 'exists' && targetState === 'exists') {
                    var folder = interrupted.bundle && from.slice(0, from.lastIndexOf('/'));
                    var stamp = await SH.archiveVersion(_AEFS, from, folder);
                    if (!stamp) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                    retained.add(_pathKey(from));
                    retained.add(_pathKey(to));
                    if (stamp === interrupted.sourceVersion) _migratedSources.push(to);
                }
                changed = true;
            }
            if (_migratedSources.length) {
                var validSources = [];
                for (var oldSource of _migratedSources) {
                    var state = await _probePathState(oldSource);
                    if (state !== 'gone') validSources.push(oldSource);
                }
                if (validSources.length !== _migratedSources.length) {
                    _migratedSources = validSources;
                    changed = true;
                }
            }
            if (changed) await publish();

            var indexed = new Set(_migratedSources.map(_pathKey));
            var itemByAepPath = new Map(), pending = [];
            for (var record of _items) {
                if (!record.aepPath) continue;
                var key = _pathKey(record.aepPath);
                if (itemByAepPath.has(key) || _isArch(record)) indexed.add(key);
                itemByAepPath.set(key, record);
            }
            async function adopt(dir, project) {
                var path = dir + '/' + project.name, key = _pathKey(path);
                if (indexed.has(key) || (dir !== _base && !_projectDir(dir))) return;
                for (var ancestor = _pathKey(dir); ancestor.length > _pathKey(_base).length; ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))) {
                    if (indexed.has(ancestor)) return;
                }
                var name = assetBaseName(project.name);
                if (SH.invalidNameSeg && SH.invalidNameSeg(name)) {
                    if (!_stdToastShown[key]) {
                        _stdToastShown[key] = true;
                        if (typeof AEToast !== 'undefined') AEToast.warn(AEI18n.t('文件「') + project.name + AEI18n.t('」含受限字符，无法自动处理，请手动移除或重命名'), { autoHideMs: 5000 });
                    }
                    return;
                }
                if (!_projectSegment(name) || !active()) return;
                var target = await _ensureUniqueDir(name, dir);
                if (!target || !active()) return;
                var existing = itemByAepPath.get(key);
                var dest = target + '/' + project.name;
                var destKey = _pathKey(dest), move = null;
                if (key === destKey && existing) return;
                if (indexed.has(destKey) || (destKey !== key && itemByAepPath.has(destKey))) return;
                pending.length = 0;
                var keepSource = retained.has(key);
                if (key !== destKey) {
                    var state = await SH.manifestState(_AEFS, _indexPath);
                    if (state === 'unknown') return;
                    if (state === 'backup') keepSource = true;
                    var reserved = false, reserveVersion;
                    var reserve = async function (source) {
                        if (!await publish({ source: path, destination: dest, bundle: project.hasAssets, sourceVersion: source.version })) return false;
                        reserveVersion = await SH.assetVersion(_AEFS, _indexPath);
                        var read = await SH.readManifestThreeState(_AEFS, _indexPath);
                        if (!reserveVersion || read.raw !== raw || (lastVersion && reserveVersion !== lastVersion)) {
                            loadError = new Error(AEI18n.t('写入 index.json 失败'));
                            return false;
                        }
                        reserved = true;
                        return true;
                    };
                    try {
                        move = await _stageProjectMove(dir, project.name, target, project.hasAssets, active, reserve);
                        if (move && !await _verifyProjectCopy(move, reserveVersion, active)) move = null;
                    } catch (e) { move = null; console.warn('[projectAssetStore] 复制工程失败: ' + path, e); }
                    if (!move || !active()) {
                        if (reserved && active()) {
                            var copyState = await _probePathState(dest);
                            if (copyState === 'gone') await publish();
                            else loadError = new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                        }
                        return;
                    }
                }
                var meta = existing ? Object.assign({}, existing) : _mkMeta({ name: name, aepPath: dest });
                meta.aepPath = dest;
                meta.targetFolder = target;
                meta.sourceType = project.hasAssets ? 'bundle' : 'import';
                meta.sourceName = project.hasAssets ? SOURCE_NAME_BUNDLE : SOURCE_NAME_PROJECT;
                var pos = existing ? _items.indexOf(existing) : _items.length;
                _items[pos] = meta;
                // 条目与来源一起登记，写入回执丢失时亦不会重复导入。
                if (move) _migratedSources.push(path);
                if (!await publish()) {
                    if (move) _migratedSources.pop();
                    if (existing) _items[pos] = existing;
                    else _items.pop();
                    return;
                }
                if (!existing) stdImported++;
                indexed.add(key);
                indexed.add(destKey);
                itemByAepPath.set(destKey, meta);
                if (!move || keepSource || !active()) return;
                var scope = await publishedScope();
                if (!scope || !active()) return;
                var removed = false;
                try { removed = await _finishProjectMove(move, scope); }
                catch (e) { console.warn('[projectAssetStore] 保留来源工程: ' + path, e); }
                if (!active()) return;
                if (!await scope.current()) {
                    loadError = new Error(AEI18n.t('写入 index.json 失败'));
                } else if (removed) {
                    _migratedSources.pop();
                    await publish();
                }
            }

            // 根级工程只复制主文件。子目录按实际扫描到的工程包结构处理。
            var rootFiles = [];
            try { rootFiles = await _AEFS.listFilesAsync(_base); } catch (_) {}
            for (var rootFile of rootFiles) {
                if (/\.aep$/i.test(rootFile)) await adopt(_base, { name: rootFile, hasAssets: false });
            }
            var topDirs = [];
            try { topDirs = await _AEFS.listDirsAsync(_base); } catch (_) {}
            var scanDirs = (topDirs || []).filter(_projectSegment);
            async function verifiedProjectPath(name) {
                var dir = _base + '/' + name;
                var file = name + '.aep';
                var key = _pathKey(dir + '/' + file);
                var item = itemByAepPath.get(key);
                if (!item || _pathKey(item.targetFolder) !== _pathKey(dir) || _pathKey(item.name) !== _pathKey(name)) return null;
                if (SH.invalidNameSeg && SH.invalidNameSeg(name)) return null;
                var cls = await classifyDir(_AEFS, dir, true);
                return cls.type === 'projects' && cls.projects.length === 1 && _pathKey(cls.projects[0].name) === _pathKey(file) ? key : null;
            }
            for (var d = 0; d < scanDirs.length; d++) {
                if (!pending.length) pending = await Promise.all(scanDirs.slice(d, d + 4).map(verifiedProjectPath));
                var verified = pending.shift();
                if (verified) {
                    indexed.add(verified);
                    continue;
                }
                await SH.walkDir(_AEFS, _base + '/' + scanDirs[d], {
                    checked: true,
                    onProject: adopt,
                    onInvalid: function (dir, reason) {
                        console.warn('[projectAssetStore] 非法结构: ' + dir + ' — ' + reason);
                    }
                });
            }

            // 自动对齐只处理索引和主工程一一对应的目录。写入冲突后不按路径反向改名。
            for (var item of _items) {
                if (!active() || !_canAlign(item)) continue;
                var actualFolder = _baseNameFromFile(item.targetFolder);
                var actualName = _baseNameFromFile(item.aepPath);
                var folderDiffers = _pathKey(actualFolder) !== _pathKey(item.name);
                if (!folderDiffers && _pathKey(actualName) === _pathKey(item.name + '.aep')) continue;
                var folderKey = _pathKey(item.targetFolder);
                if (_items.some(function (other) {
                    return other !== item && (_pathKey(other.targetFolder) === folderKey ||
                        _pathKey(other.aepPath).startsWith(folderKey + '/'));
                })) continue;
                var desired = item.name;
                if (folderDiffers) {
                    var occupied = await _probePathState(_base + '/' + item.name);
                    if (!active() || occupied === 'unknown') continue;
                    if (occupied === 'exists') desired = actualFolder;
                }
                if (!await SH.canCleanPreviews(_AEFS, _indexPath)) continue;
                var scope = await publishedScope();
                if (!scope || !active()) continue;
                try {
                    await _renameInner(item.id, desired, scope, publish);
                    if (folderDiffers) stdAligned++;
                    if (_pathKey(actualName) !== _pathKey(desired + '.aep')) stdAligned++;
                } catch (e) {
                    if (_indexUncertain) throw e;
                    if (loadError) break;
                }
            }
            if (loadError) throw loadError;
            if (lastVersion && active() && await SH.assetVersion(_AEFS, _indexPath) !== lastVersion) {
                throw new Error(AEI18n.t('写入 index.json 失败'));
            }
            return { imported: stdImported, aligned: stdAligned };
        }

        // 找一个 _base 下不冲突的目录名。excludePath 跳过自身（已在根级的情况）
        async function _ensureUniqueDir(baseName, excludePath) {
            var candidate = _base + '/' + baseName;
            var exclFwd = _pathKey(excludePath);
            var idx = 0;
            while (idx < 1000) {
                if (_pathKey(candidate) === exclFwd) return excludePath;
                var state = await _probePathState(candidate);
                if (state === 'unknown') return null;
                if (state === 'gone') return candidate;
                idx++;
                candidate = _base + '/' + baseName + '_' + idx;
            }
            console.warn('[projectAssetStore] _ensureUniqueDir 超过 1000 次冲突，放弃: ' + baseName);
            return null;
        }

        // 清理范围只限于这次列出、经过确认且没有被索引引用的顶层条目。
        async function listGarbage(options) {
            function unavailable() {
                if (options && options.requireVerified) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                return [];
            }
            var SH = global.AEAssetsShared;
            var scope = await SH.prepareManifestCleanup(_AEFS, dataDir, _indexPath, _items);
            if (!scope) return unavailable();
            var candidates = [], targets = new Map();
            var keep = new Set();
            function protect(p) {
                var root = _pathKey(_base) + '/';
                var key = _pathKey(p);
                if (key.startsWith(root)) keep.add(key.slice(root.length).split('/')[0]);
            }
            _migratedSources.forEach(protect);
            _items.forEach(function (it) { protect(it.aepPath); protect(it.targetFolder); });
            var names = await _projectEntries(_AEFS, _base, 'listDirs', true);
            var files = await _projectEntries(_AEFS, _base, 'listFiles', true);
            if (!names || !files) return unavailable();
            var incomplete = false;
            async function collect(name, folder) {
                var key = _pathKey(name);
                if (keep.has(key) || !key || /[\\/:]|[. ]$/.test(name)) return;
                var legacy = key.startsWith(TRASH_PREFIX) && key !== TRASH_DIR;
                if (!_projectSegment(legacy ? name.slice(TRASH_PREFIX.length) : name)) return;
                if (!folder && !legacy && /\.aep$/i.test(name)) return;
                var path = _base + '/' + name;
                var snap = await SH.snapshotAssetFiles(_AEFS, folder ? null : path, folder && path);
                if (!snap) { incomplete = true; return; }
                if (!snap.files.length) return;
                if (folder && (snap.dirs.some(function (dir) {
                    return dir !== path && !_projectSegment(_baseNameFromFile(dir));
                }) || snap.files.some(function (f) {
                    return !_projectSegment(_baseNameFromFile(f.path)) || (!legacy && /\.aep$/i.test(f.path));
                }))) return;
                targets.set(path, { folder: folder, version: snap.version });
                candidates.push(path);
            }
            for (var dir of names) await collect(dir, true);
            for (var file of files) await collect(file, false);
            if ((incomplete && options && options.requireVerified) || !await scope.current()) return unavailable();
            _garbageScans.set(candidates, { scope: scope, targets: targets });
            return candidates;
        }

        async function cleanGarbage(paths, onProgress) {
            if (!Array.isArray(paths)) return { cleaned: 0, failed: [] };
            var scan = _garbageScans.get(paths);
            _garbageScans.delete(paths);
            var selected = paths.slice();
            if (!scan) return { cleaned: 0, failed: selected };
            return _serialized(async function () {
                var cleaned = 0, failed = [];
                var trash = _base + '/' + TRASH_DIR;
                for (var i = 0; i < selected.length; i++) {
                    var path = selected[i], entry = scan.targets.get(path);
                    scan.targets.delete(path);
                    try {
                        if (entry && await _moveGarbage(path, entry, trash, scan.scope)) cleaned++;
                        else failed.push(path + AEI18n.t(' (移动失败)'));
                    } catch (e) {
                        failed.push(path + ' (' + (e && e.message ? e.message : e) + ')');
                    }
                    if (onProgress) onProgress(i + 1, selected.length);
                }
                return { cleaned: cleaned, failed: failed };
            });
        }

        async function _moveGarbage(path, entry, trash, scope) {
            var SH = global.AEAssetsShared;
            if (!_inProjectAssets(path) || !await scope.current() || !await SH.canCleanPreviews(_AEFS, _indexPath)) return false;
            var folder = entry.folder;
            var source = await SH.snapshotAssetFiles(_AEFS, folder ? null : path, folder && path);
            if (!source || source.version !== entry.version || !scope.active() || await _AEFS.mkdirAsync(trash) !== true) return false;
            var dest = trash + '/' + Date.now() + '_' + _baseNameFromFile(path);
            if (!await scope.current()) return false;
            var copied = folder ? await _AEFS.copyDirAsync(path, dest, { strict: true }) :
                await _AEFS.copyFileAsync(path, dest, { strict: true });
            if (copied !== true) return false;
            var copy = await SH.snapshotAssetFiles(_AEFS, folder ? null : dest, folder && dest);
            var move = _matchCopies(source, copy, path, dest, folder ? null : path, folder ? null : dest, folder);
            if (!move || !await SH.canCleanPreviews(_AEFS, _indexPath)) return false;
            move.trash = true;
            return _finishProjectMove(move, scope);
        }

        async function addMeta(o) { return _serialized(function () { return _addMetaInner(o); }); }
        // 构造 meta 对象（不 push、不落盘）。单条 addMeta 与批量 addMetaBatch 共用。
        function _mkMeta(o) {
            var name = o.name || assetBaseName(_baseNameFromFile(o.aepPath));
            if (!_projectName(name) || (o.targetFolder && !_projectDir(o.targetFolder)) ||
                (_inProjectAssets(o.aepPath) && !_projectDir(o.aepPath))) {
                throw new Error(AEI18n.t('名称非法'));
            }
            var meta = {
                id: _genId(),
                name: name,
                folder: _norm(o.folder || ''),
                aepPath: o.aepPath,
                targetFolder: o.targetFolder || '',
                sourceType: o.sourceType || 'import',
                sourceName: o.sourceName || '',
                originalProject: o.originalProject || '',
                size: o.size || 0,
                exportTime: o.exportTime || _now(),
                notes: o.notes || ''
            };
            return meta;
        }

        // 预览帧落盘：把面板侧已缩好的小图（o.previewSource = { blob, time }）写到该条目的
        // 预览目录，并把 { file, time } 记进 meta。按生成的 id 写，故与 addMeta 同一步完成
        // ——不产生第二次索引写。失败只 warn 一行，条目不写 previewFrame（预览是附加物）。
        // _standardize 不碰该字段（它只重算 aepPath/targetFolder/name/sourceType）。
        async function _attachPreview(meta, o) {
            if (!o || !o.previewSource) return;
            var pv = _previewStore();
            if (!pv) return;
            try {
                var pf = await pv.savePrepared(o.previewSource, meta.id);
                if (pf) meta.previewFrame = pf;
            } catch (_) {}
        }
        async function _addMetaInner(o) {
            o = o || {};
            var meta = _mkMeta(o);
            var aepPath = o.aepPath || '';
            var replaced = [];
            if (aepPath) {
                for (var i = _items.length - 1; i >= 0; i--) {
                    if (_pathKey(_items[i].aepPath) === _pathKey(aepPath)) {
                        console.log('[projectAssetStore] addMeta 覆盖旧条目: ' + _items[i].name + ' (' + _items[i].id + ')');
                        replaced.push({ idx: i, item: _items.splice(i, 1)[0] });
                    }
                }
            }
            await _attachPreview(meta, o);
            _items.push(meta);
            try { await _flushIndex(); }
            catch (e) {
                var popIdx = _items.indexOf(meta);
                if (popIdx !== -1) _items.splice(popIdx, 1);
                // 恢复被覆盖删除的旧条目（倒序收集 idx 递减，倒序遍历 = idx 递增顺序插回），
                // 否则内存与磁盘旧索引不一致，旧条目在本次会话中丢失
                for (var r = replaced.length - 1; r >= 0; r--) _items.splice(replaced[r].idx, 0, replaced[r].item);
                throw e;
            }
            return meta;
        }

        // 批量导入：循环内只改内存，末尾一次 flush（替代逐条 addMeta 的 N 次全量重写）。
        // 保持 _serialized 原子性 + 失败回滚（flush 失败移除本次新增项）。
        // 约定：批量场景均为新增（aepPath 唯一），不做覆盖旧条目；与单条 addMeta 的回滚语义对齐。
        async function addMetaBatch(metas) {
            if (!Array.isArray(metas) || !metas.length) return [];
            return _serialized(function () {
                var added = [];
                for (var i = 0; i < metas.length; i++) {
                    added.push(_mkMeta(metas[i]));
                }
                // 预览帧：整批共用同一张已缩好的小图（同一合成），逐条目按各自 id 写一份
                // ——故缩图只做一次、写盘 N 次
                return metas.reduce(function (chain, o, idx) {
                    return chain.then(function () { return _attachPreview(added[idx], o); });
                }, Promise.resolve()).then(function () {
                    for (var p = 0; p < added.length; p++) _items.push(added[p]);
                    return _flushIndex();
                }).then(function () {
                    return added;
                }).catch(function (e) {
                    for (var j = 0; j < added.length; j++) {
                        var idx = _items.indexOf(added[j]);
                        if (idx !== -1) _items.splice(idx, 1);
                    }
                    throw e;
                });
            });
        }

        function _baseNameFromFile(p) {
            var s = String(p || '').replace(/\\/g, '/');
            var i = s.lastIndexOf('/');
            return i >= 0 ? s.slice(i + 1) : s;
        }

        // 纵深防御：路径必须在数据目录的 project-assets 内（_base 子路径）
        // 仅检查含 /project-assets/ 段不够——索引被篡改后 targetFolder 可指向其他位置的
        // project-assets 目录（如 C:/.../scripts/project-assets/evil），必须以 _base 为前缀。
        function _inProjectAssets(p) {
            var fwd = String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/+/g, '/');
            // 纵深防御：拒 .. 和 . 段（不依赖 AEFS _checkPath 做唯一防线）
            // . 段会绕过下方根保护比较（"a/./b" !== "a/b"），须在此一并拒绝
            if (fwd.indexOf('/../') !== -1) return false;
            if (fwd.indexOf('/./') !== -1) return false;
            var len = fwd.length;
            if (len >= 3 && fwd.lastIndexOf('/..') === len - 3) return false;
            if (len >= 2 && fwd.lastIndexOf('/.') === len - 2) return false;
            // 必须在 _base（数据目录的 project-assets）内，防索引篡改后指向其他 project-assets 目录
            var baseFwd = String(_base).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            return fwd.indexOf(baseFwd + '/') === 0 || fwd === baseFwd;
        }

        // 回执不明时，只有相同工程确实从原位置移到目标位置才继续。
        async function _renameProjectPath(directory, from, to, align) {
            try {
                var method = directory ? 'renameDir' : 'renameFile';
                if (await _AEFS[method](from, to, { align: align }) === true) return true;
            } catch (_) {}
            var after = directory ? to + '/' + align.project : to;
            var version = await global.AEAssetsShared.assetVersion(_AEFS, after);
            if (!_sameRenamedProject(align.expectedVersion, version)) return false;
            if (_pathKey(from) !== _pathKey(to)) return await _probePathState(from) === 'gone';
            var parent = to.slice(0, to.lastIndexOf('/'));
            var names = await _projectEntries(_AEFS, parent, directory ? 'listDirs' : 'listFiles', true);
            return !!names && names.includes(_baseNameFromFile(to)) && !names.includes(_baseNameFromFile(from));
        }

        async function rename(id, newName) {
            return _serialized(function () { return _renameInner(id, newName); });
        }
        async function _renameInner(id, newName, scope, publish) {
            var old = getById(id);
            if (!old) throw new Error(AEI18n.t('条目不存在: ') + id);
            if (_isArch(old)) throw new Error(AEI18n.t('条目已归档，不能重命名（请先 restore 恢复）: ') + id);
            if (!_projectName(newName)) throw new Error(AEI18n.t('名称非法'));
            var saved = Object.assign({}, old);
            var dir = old.targetFolder;
            if (!dir || (_baseNameFromFile(dir) === newName && _baseNameFromFile(old.aepPath) === newName + '.aep')) {
                old.name = newName;
                try {
                    if (publish) { if (!await publish()) throw new Error(AEI18n.t('写入 index.json 失败')); }
                    else await _flushIndex();
                } catch (e) { old.name = saved.name; throw e; }
                return;
            }
            if (!_canAlign(old) || !_ownsProject(old)) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
            var target = _base + '/' + newName;
            var dest = target + '/' + newName + '.aep';
            if (_projectOccupied(target, old)) throw new Error(AEI18n.t('已存在同名条目: ') + newName);
            var missing = old.missing && await _probePathState(old.aepPath) !== 'exists';
            if (_pathKey(dir) !== _pathKey(target)) {
                var state = await _probePathState(target);
                if (state === 'exists') throw new Error(AEI18n.t('已存在同名目录: ') + newName);
                if (!missing && state !== 'gone') throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
            }
            var actual = _baseNameFromFile(old.aepPath);
            var afterDir = target + '/' + actual;
            var renamedDir = false, renamedFile = false;
            var SH = global.AEAssetsShared;
            var align;
            try {
                if (!missing) {
                    // 包内可能已有另存的增量版本。先查原目录，再由 Bridge 排他提交。
                    if (_pathKey(afterDir) !== _pathKey(dest) &&
                        await _probePathState(dir + '/' + newName + '.aep') !== 'gone') {
                        throw new Error(AEI18n.t('已存在同名条目: ') + newName);
                    }
                    scope = scope || await SH.prepareManifestCleanup(_AEFS, dataDir, _indexPath, _items);
                    var version = await SH.assetVersion(_AEFS, old.aepPath);
                    if (!scope || !version || !await scope.current()) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
                    align = { project: actual, expectedVersion: version, manifestVersion: scope.writeOptions.expectedVersion };
                    if (dir !== target) {
                        renamedDir = await _renameProjectPath(true, dir, target, align);
                        if (!renamedDir) throw new Error(AEI18n.t('文件夹改名失败'));
                    }
                    if (afterDir !== dest) {
                        renamedFile = await scope.current() && await _renameProjectPath(false, afterDir, dest, align);
                        if (!renamedFile) throw new Error(AEI18n.t('aep 文件改名失败'));
                    }
                    old.missing = false;
                }
                old.name = newName;
                old.targetFolder = target;
                old.aepPath = dest;
                if (publish) { if (!await publish()) throw new Error(AEI18n.t('写入 index.json 失败')); }
                else await _flushIndex(scope && scope.writeOptions);
            } catch (e) {
                Object.assign(old, saved);
                if (!('missing' in saved)) delete old.missing;
                // 反向改名同样核验身份，不覆盖并发新建的同名文件。
                if ((renamedDir || renamedFile) && !_indexUncertain && await scope.current()) {
                    try {
                        if (renamedFile) {
                            var current = await SH.assetVersion(_AEFS, dest);
                            if (!_sameRenamedProject(version, current)) throw e;
                            var back = { project: newName + '.aep', expectedVersion: current, manifestVersion: align.manifestVersion };
                            if (!await _renameProjectPath(false, dest, afterDir, back)) throw e;
                        }
                        var rollback = await SH.assetVersion(_AEFS, afterDir);
                        if (renamedDir && _sameRenamedProject(version, rollback)) {
                            align.expectedVersion = rollback;
                            await _renameProjectPath(true, target, dir, align);
                        }
                    } catch (_) {}
                }
                if (align && !_sameRenamedProject(version, await SH.assetVersion(_AEFS, saved.aepPath))) {
                    _indexUncertain = true;
                    throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描') + ' ' + dir + ' / ' + target);
                }
                throw e;
            }
        }

        // 硬链接改名会改变 ctime，设备、文件标识、创建时间、大小和 mtime 应保持一致。
        function _sameRenamedProject(before, after) {
            return !!after && (before === after || (/^\d+(?::\d+){5}$/.test(before) &&
                before.slice(0, before.lastIndexOf(':')) === after.slice(0, after.lastIndexOf(':'))));
        }

        // 内部：删实体文件夹，返回 { failures }。不碰 _items，不调 _flushIndex。
        // remove / removeFolder 共用，批量删时只需一次 flush。
        async function _removeEntity(m) {
            if (!m.targetFolder && !_inProjectAssets(m.aepPath)) return { success: true, failures: [] };
            if (!_ownsProject(m)) return { success: false, failures: [m.targetFolder || m.aepPath] };
            var failures = [];
            var success = true;
            if (m.targetFolder) {
                var result = await _removeDir(m.targetFolder);
                if (!result.success) {
                    success = false;
                    failures = result.failures.slice();
                }
            } else {
                // 无 targetFolder（不应该发生，标准化保证所有工程都套文件夹）
                try {
                    var ok = await _AEFS.deleteFile(m.aepPath);
                    if (ok !== true) failures.push(m.aepPath);
                } catch (e) { failures.push(m.aepPath); }
            }
            return { success: success && !failures.length, failures: failures };
        }

        async function remove(id) {
            return _serialized(function () { return _removeInner(id); });
        }
        async function _removeInner(id) {
            var found = false;
            for (var i = 0; i < _items.length; i++) {
                if (_items[i].id === id) {
                    found = true;
                    var m = _items[i];
                    // 归档条目的 targetFolder/aepPath 指向归档区：物理删除=绕过归档语义的永久清理，
                    // 且会绕过归档区路径判据；归档件清理由 restore / purgeArchive 承接
                    if (_isArch(m)) throw new Error(AEI18n.t('条目已归档，不能直接删除（请用 restore 恢复或从归档区永久清理）: ') + id);
                    if (!m.missing) {
                        // 正常删除：删实体文件夹（含 .aep + 资产）
                        var result = await _removeEntity(m);
                        // 用户取消删除时 result.success 为 false，不应继续删索引
                        if (!result.success) {
                            if (result.failures.length) {
                                throw new Error(AEI18n.t('删除失败: ') + result.failures.join(', '));
                            }
                            // 用户取消 AEFS 内部确认弹窗：抛 CANCELLED 让调用方静默处理，
                            // 避免误显示"已删除"成功 toast（也不显示错误 toast）。
                            var _ce2 = new Error('USER_CANCELLED');
                            _ce2.code = 'CANCELLED';
                            throw _ce2;
                        }
                    } else if (m.targetFolder) {
                        // missing：.aep 已不存在，只删索引。残留目录由"检测垃圾"功能清理。
                    }
                    var delIdx = _items.indexOf(m);
                    if (delIdx !== -1) _items.splice(delIdx, 1);
                    try { await _flushIndex(); }
                    catch (e) {
                        _items.splice(delIdx, 0, m);
                        throw e;
                    }
                    var pv = _previewStore();
                    if (pv) { try { await pv.deleteOne(m.id, _indexPath, _items); } catch (_) {} }
                    break;
                }
            }
            // 找不到 id 须拒绝：静默 resolve 会被调用方（bootstrap _wrap）当作成功 → LLM 假成功
            if (!found) throw new Error(AEI18n.t('条目不存在: ') + id);
        }

        // 递归清 collectFiles 产物目录。返回 { success, failures, deleted }——failures 为删除失败的文件/目录路径列表，
        // deleted 为**实际已删除**的文件数 + 目录数（递归累加）。归档/恢复的失败分支靠它区分
        // 「源一点没动」与「源已被部分删除（不可逆）」——后者若再删 dst 副本，已从源删掉的文件就永久消失
        // （skipRecycle 走物理删除，不进回收站）。其余调用方（cleanGarbage/_removeEntity 等）只消费 success，语义不变。
        // 入口做 project-assets 命名空间纵深防御，与 AEFS _safeForDelete 形成双层兜底。
        // opts.skipRecycle=true：跳过 removeDirRecursive（回收站/确认弹窗协议），直接走逐文件物理删除回退链。
        // 用于移入垃圾区后的源目录清理——内容已完整复制进垃圾区，无需回收站二次保护。
        async function _removeDir(dirPath, opts) {
            opts = opts || {};
            if (!_inProjectAssets(dirPath)) {
                console.warn('[projectAssetStore] _removeDir 拒非 project-assets 路径: ' + dirPath);
                return { success: false, failures: [dirPath], deleted: 0 };
            }
            // 纵深防御：禁止递归删 project-assets 根目录本身。targetFolder 正常应为 _base/<name>（或更深），
            // 绝不能是 _base——否则会递归清空整个命名空间下所有素材。每文件删除虽走 AEFS._depthOk，
            // 但顶层补一道断言，防路径构造 bug/空名产生浅层路径。
            var baseFwd = String(_base).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            var dirFwd = String(dirPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            if (dirFwd === baseFwd) {
                console.warn('[projectAssetStore] _removeDir 拒删 project-assets 根: ' + dirPath);
                return { success: false, failures: [dirPath], deleted: 0 };
            }
            // 优先使用递归删除（Bridge 一次 rmSync，大批量删除性能优化）
            if (!opts.skipRecycle) {
                try {
                    var recOk = await _AEFS.removeDirRecursive(dirPath);
                    // 一次 rmSync 无从计数——deleted 只为失败分支「是否已发生不可逆删除」服务，
                    // success=true 时调用方不看 deleted，故置 0 不误导
                    if (recOk) return { success: true, failures: [], deleted: 0 };
                } catch (e) {
                    // 用户取消弹窗 → 终止删除（不可回退到逐个 deleteFile 物理删除，否则违背用户意图）
                    if (e && e.code === 'CANCELLED') return { success: false, failures: [], deleted: 0 };
                    // 其他异常继续走回退
                }
            }
            // 回退：逐个删除文件 + 子目录 + rmdir
            var failures = [];
            var deleted = 0;
            var files = [];
            try { files = await _AEFS.listFilesAsync(dirPath); } catch (_) { files = []; }
            for (var i = 0; i < files.length; i++) {
                var fp = dirPath + '/' + files[i];
                try {
                    var ok = await _AEFS.deleteFile(fp);
                    if (!ok) failures.push(fp); else deleted++;
                } catch (_) { failures.push(fp); }
            }
            var subDirs = [];
            try { subDirs = await _AEFS.listDirsAsync(dirPath); } catch (_) { subDirs = []; }
            for (var d = 0; d < subDirs.length; d++) {
                var subResult = await _removeDir(dirPath + '/' + subDirs[d], opts);
                // 递归累加：子目录内已删文件/目录 + 子目录自身（其 rmdir 成功已计入 subResult.deleted）
                deleted += (subResult && subResult.deleted) || 0;
                if (!subResult.success) {
                    failures = failures.concat(subResult.failures);
                }
            }
            try {
                var rmOk = await _AEFS.rmdir(dirPath);
                if (!rmOk) failures.push(dirPath + ' (rmdir)'); else deleted++;
            } catch (_) { failures.push(dirPath + ' (rmdir)'); }
            return { success: failures.length === 0, failures: failures, deleted: deleted };
        }

        async function move(id, folder) {
            return _serialized(function () { return _moveInner(id, folder); });
        }
        async function _moveInner(id, folder) {
            var found = false;
            for (var i = 0; i < _items.length; i++) {
                if (_items[i].id === id) {
                    found = true;
                    var saved = _items[i].folder;
                    _items[i].folder = _norm(folder || '');
                    try { await _flushIndex(); }
                    catch (e) { _items[i].folder = saved; throw e; }
                    break;
                }
            }
            if (!found) throw new Error(AEI18n.t('条目不存在: ') + id);
        }

        // 批量移动条目到虚拟文件夹。契约与 presetStore.moveBatch 对齐（见
        // 下文）：
        //   · 返回成功条数；未知 / 陈旧 id 静默跳过，不中断整批（同批重复 id 只算一次）
        //   · 批内索引写**恰好 1 次**——逐条 move 是 N 次全量落盘，那才是"卡"的根因
        //   · 写盘失败**回滚全部内存后抛**（本库 move 只改 folder 字段、无文件系统操作，
        //     可整体回滚；预设库物理文件已搬走故只 flush 已完成部分，两库差异是有意的）
        //   · onProgress 语义 = 每完成一个耗时步骤回调一次。本库批内只有收尾一次索引写，
        //     没有可报告的中间步骤 → **不回调**。故 UI 侧不会为短操作建瞬态进度卡片
        //     （对齐「避免短操作出现瞬态 UI 闪烁」的既有原则）。
        async function moveBatch(ids, targetFolder, onProgress) {
            var list = Array.isArray(ids) ? ids.slice() : [];
            return _serialized(function () {
                var tf = _norm(targetFolder || '');
                var saved = [];
                var moved = 0;
                var seen = {};
                for (var i = 0; i < list.length; i++) {
                    var id = list[i];
                    if (seen[id]) continue;
                    seen[id] = true;
                    var hit = null;
                    for (var j = 0; j < _items.length; j++) {
                        if (_items[j].id === id) { hit = _items[j]; break; }
                    }
                    if (!hit) continue;
                    saved.push({ item: hit, folder: hit.folder });
                    hit.folder = tf;
                    moved++;
                }
                if (!moved) return 0;
                return _flushIndex().then(function () {
                    return moved;
                }, function (e) {
                    for (var k = 0; k < saved.length; k++) saved[k].item.folder = saved[k].folder;
                    throw e;
                });
            });
        }

        // ── 虚拟文件夹操作（改 folder 字段 + 回写 index.json）──

        function createFolder(folder) {
            return _serialized(function () { return _fm.createFolder(folder); });
        }
        var listEmptyFolders = _fm.listEmptyFolders;

        // 删除空虚拟文件夹：复用 folderStoreMixin.deleteEmptyFolder（带写串行化），
        // 语义与 refStore 一致（仅删 .folders.json 虚拟记录，不动物理目录/条目）
        function deleteEmptyFolder(folder) {
            return _serialized(function () { return _fm.deleteEmptyFolder(folder); });
        }

        // 重命名虚拟文件夹：改所有匹配前缀的条目 folder + 空文件夹路径 → 回写 index.json
        async function renameFolder(oldPath, newPath) {
            return _serialized(function () { return _renameFolderInner(oldPath, newPath); });
        }
        // 目标占用检测（对齐视图层 _moveFolder 的 口径，收口三个
        // 旁路——行内重命名/批量拖拽/LLM 入口均绕过视图层直达 store）——'a' 改名为
        // 已存在的 'b' 时两文件夹条目静默合并、无提示无撤销。oldN 子树条目随迁移不算
        // 占用；newN 为空（移到根）是既有语义（条目平铺根级不冲突），跳过检测。
        // 单条（_renameFolderInner）与批量（renameFoldersBatch）共用，防两处判据漂移。
        function _checkFolderRenameTarget(oldN, newN) {
            if (oldN && newN && newN.indexOf(oldN + '/') === 0) {
                throw new Error(AEI18n.t('不能重命名到自身子路径下: ') + newN);
            }
            if (!newN) return;
            for (var gi = 0; gi < _items.length; gi++) {
                var gf = _norm(_items[gi].folder);
                if (gf === oldN || (oldN && gf.indexOf(oldN + '/') === 0)) continue;
                if (gf === newN || gf.indexOf(newN + '/') === 0) {
                    throw new Error(AEI18n.t('目标文件夹已存在: ') + newN);
                }
            }
            if (_fm.listEmptyFolders().indexOf(newN) !== -1) {
                throw new Error(AEI18n.t('目标文件夹已存在: ') + newN);
            }
        }

        // 改 oldN 子树下条目的 folder 前缀 → newN；返回快照供回滚。
        // 注意与 refStore 的同名辅助**语义不同**（本库不把 oldN==='' 当"全部条目"）——
        // 是既存差异，此处按本库原语义抽取，不顺手统一。
        function _rewriteFolderPrefix(oldN, newN) {
            var saved = [];
            for (var i = 0; i < _items.length; i++) {
                var f = _norm(_items[i].folder);
                if (f === oldN || (oldN.length > 0 && f.indexOf(oldN + '/') === 0)) {
                    saved.push({ item: _items[i], folder: _items[i].folder });
                }
            }
            for (var j = 0; j < saved.length; j++) {
                var item = saved[j].item;
                var fj = _norm(item.folder);
                if (fj === oldN) item.folder = newN;
                else if (fj.indexOf(oldN + '/') === 0) item.folder = _norm(newN + '/' + fj.slice(oldN.length + 1));
            }
            return saved;
        }

        async function _renameFolderInner(oldPath, newPath) {
            var oldN = _norm(oldPath), newN = _norm(newPath);
            // 同名重命名（含归一化后相等，如 'a/'→'a'）是无操作——须在
            // 占用检测前早退：'a' 是已记录空文件夹时必在 listEmptyFolders() 中，会被
            // 自己的占用检测误抛「目标文件夹已存在」（对齐 presetStore.js 同名早退）。
            if (oldN === newN) return;
            _checkFolderRenameTarget(oldN, newN);
            var saved = _rewriteFolderPrefix(oldN, newN);
            // 一次性写回 index.json
            try { await _flushIndex(); }
            catch (e) {
                // 回滚全部内存
                for (var r = 0; r < saved.length; r++) {
                    saved[r].item.folder = saved[r].folder;
                }
                throw e;
            }
            try { await _fm.syncFoldersOnRename(oldN, newN); }
            catch (fmErr) {
                // index.json 写成功后，.folders.json 同步失败不应让整体报"重命名失败"：
                // 空文件夹记录的内存态已由 mixin 回滚与磁盘一致，降级 warn 防树与数据矛盾
                console.warn('[projStore] 重命名后同步 .folders.json 失败: ' + (fmErr && fmErr.message ? fmErr.message : fmErr));
            }
        }

        // 批量重命名虚拟文件夹。契约与 presetStore.renameFoldersBatch 对齐：
        //   · 返回 { done, failed }；逐 job 失败**不中断整批**，计入 failed，可选 job.onError(err)
        //   · 收尾索引写 1 次，失败**上抛**（吞错会让 UI 报"已移动 N 个"假成功）
        //   · 占用检测与单条同源（_checkFolderRenameTarget），防两处判据漂移
        //   · onProgress(done, failed, total)：本库批内只有收尾一次索引写，无中间耗时步骤 →
        //     仅在收尾回调一次（UI 侧按「首次回调时建卡片」不会为它建卡片）
        async function renameFoldersBatch(jobs, onProgress) {
            var list = Array.isArray(jobs) ? jobs.slice() : [];
            return _serialized(function () {
                var done = 0, failed = 0;
                var savedAll = [];
                var synced = [];
                for (var i = 0; i < list.length; i++) {
                    var job = list[i] || {};
                    var oldN = _norm(job.src), newN = _norm(job.dst);
                    try {
                        if (oldN !== newN) {
                            _checkFolderRenameTarget(oldN, newN);
                            savedAll = savedAll.concat(_rewriteFolderPrefix(oldN, newN));
                            synced.push({ oldN: oldN, newN: newN });
                        }
                        done++;
                    } catch (err) {
                        failed++;
                        if (job.onError) { try { job.onError(err); } catch (_) {} }
                    }
                }
                if (!done) {
                    if (onProgress) onProgress(0, failed, list.length);
                    return { done: done, failed: failed };
                }
                return _flushIndex().then(function () {
                    // .folders.json 同步：与单条同款降级——index.json 写成功后，同步失败只 warn
                    // （串行 await，确保返回时 .folders.json 已落定，调用方随后的刷新看到一致态）
                    var syncChain = Promise.resolve();
                    for (var s = 0; s < synced.length; s++) {
                        (function (jb) {
                            syncChain = syncChain.then(function () {
                                return Promise.resolve()
                                    .then(function () { return _fm.syncFoldersOnRename(jb.oldN, jb.newN); })
                                    .catch(function (fmErr) {
                                        console.warn('[projStore] 重命名后同步 .folders.json 失败: ' + (fmErr && fmErr.message ? fmErr.message : fmErr));
                                    });
                            });
                        })(synced[s]);
                    }
                    return syncChain.then(function () {
                        if (onProgress) onProgress(done, failed, list.length);
                        return { done: done, failed: failed };
                    });
                }, function (e) {
                    // 索引落盘失败：回滚全部内存后抛（批内已成功的部分也回滚——纯内存可整体回滚）。
                    // 快照形状是 {item, folder}（对象引用，本库辅助的既有形状），不是 {idx, folder}
                    for (var k = 0; k < savedAll.length; k++) {
                        savedAll[k].item.folder = savedAll[k].folder;
                    }
                    throw e;
                });
            });
        }

        // 删除虚拟文件夹：keepItems=true 清 folder 字段；keepItems=false 删所有匹配条目
        // onProgress(done, total) 可选：keepItems=false 逐条删除实体时驱动进度卡片
        // isCancelled() 可选：返回 true 时中止后续删除（用户点进度卡片「取消」）
        // 返回：keepItems=false 时返回实际删除的条目数；keepItems=true 返回 0
        async function removeFolder(folderPath, keepItems, onProgress, isCancelled) {
            return _serialized(function () { return _removeFolderInner(folderPath, keepItems, onProgress, isCancelled); });
        }
        async function _removeFolderInner(folderPath, keepItems, onProgress, isCancelled) {
            var fN = _norm(folderPath);
            var result = 0;
            function _under(f, prefix) {
                if (f === prefix) return true;
                if (prefix.length > 0 && f.indexOf(prefix + '/') === 0) return true;
                return false;
            }
            if (keepItems) {
                // 归档条目的 folder 只是归档面板分组（恢复目标 archivedFrom 是绝对路径，不随之改变），
                // 随「保留条目」一并移到根组；无物理动作
                var saved = [];
                for (var i = 0; i < _items.length; i++) {
                    if (_under(_norm(_items[i].folder), fN)) {
                        saved.push({ item: _items[i], folder: _items[i].folder });
                    }
                }
                for (var j = 0; j < saved.length; j++) {
                    saved[j].item.folder = '';
                }
                try { await _flushIndex(); }
                catch (e) {
                    for (var r = 0; r < saved.length; r++) {
                        saved[r].item.folder = saved[r].folder;
                    }
                    throw e;
                }
                result = 0;
            } else {
                // 删文件夹内的所有条目（含实体文件），批量处理只写一次 index.json。
                // 归档条目的 targetFolder/aepPath 指向归档区：物理文件不随目录删除，单独走
                // _deleteArchivedPackages（skipRecycle + 归档区路径复核，与 purgeArchive 同口径）；
                // 文件夹被永久删除时其归档件一并清理
                var toRemove = [];
                var archivedUnder = [];
                for (var m = 0; m < _items.length; m++) {
                    if (!_under(_norm(_items[m].folder), fN)) continue;
                    if (_isArch(_items[m])) archivedUnder.push(_items[m]);
                    else toRemove.push(_items[m]);
                }
                var allFailures = [];
                var cancelled = false;
                var entityFailed = [];   // 实体删除彻底失败的条目（磁盘删除失败，如 .aep 被占用）：保留索引，防下次 load 重新索引"复活"
                for (var n = 0; n < toRemove.length; n++) {
                    // 用户点进度卡片「取消」：中止后续删除
                    if (isCancelled && isCancelled()) { cancelled = true; break; }
                    // missing 条目：实体已不存在，跳过实体删除只删索引（对齐单条 remove 的
                    // missing 语义）——否则 _removeEntity 删已消失目录走失败链，该条目
                    // 永久滞留索引，重试删除同一文件夹永远失败
                    if (toRemove[n].missing) {
                        if (onProgress) onProgress(n + 1, toRemove.length);
                        continue;
                    }
                    var r = await _removeEntity(toRemove[n]);
                    if (onProgress) onProgress(n + 1, toRemove.length);
                    if (!r.success) {
                        // 用户取消删除：终止后续删除，不删任何索引
                        if (!r.failures.length) {
                            cancelled = true;
                            break;
                        }
                    }
                    if (r.failures.length) {
                        allFailures = allFailures.concat(r.failures);
                        entityFailed.push(toRemove[n]);
                    }
                }
                if (cancelled) {
                    // 用户取消（进度卡片「取消」按钮或 AEFS 内部确认弹窗）：抛 CANCELLED 让共享调用方（folderViewMixin）处理，
                    // 避免用户取消时误显示"已删除"成功 toast（也不显示错误 toast）。
                    var _ce = new Error('USER_CANCELLED');
                    _ce.code = 'CANCELLED';
                    throw _ce;
                }
                // 批量 splice + 单次 flush（只 splice 实体删除成功的条目；失败条目保留索引，
                // 语义对齐单条 remove()：failures 非空时抛错保留索引）
                var failedSet = {};
                for (var fe = 0; fe < entityFailed.length; fe++) failedSet[entityFailed[fe].id] = true;
                var removed = [];
                for (var p = 0; p < toRemove.length; p++) {
                    if (failedSet[toRemove[p].id]) continue;
                    var idx = _items.indexOf(toRemove[p]);
                    if (idx !== -1) { _items.splice(idx, 1); removed.push({ item: toRemove[p], idx: idx }); }
                }
                try { await _flushIndex(); }
                catch (e) {
                    // 回滚内存
                    for (var q = removed.length - 1; q >= 0; q--) {
                        _items.splice(removed[q].idx, 0, removed[q].item);
                    }
                    throw e;
                }
                var pv = _previewStore();
                if (pv) {
                    for (var entry of removed) {
                        try { await pv.deleteOne(entry.item.id, _indexPath, _items); } catch (_) {}
                    }
                }
                // 归档包永久清理：文件夹被永久删除后，归档条目的"原位置"已不存在；失败如实并入回执
                var archPurged = { deleted: 0, failed: [], flushError: '', flushCode: '' };
                if (archivedUnder.length) {
                    try { archPurged = await _deleteArchivedPackages(archivedUnder, true); }
                    catch (e2) {
                        // 物理删除已完成、索引落盘失败：_deleteArchivedPackages 把真实结果挂在
                        // e.partial，按其结果合并（未挂时按内存是否已 splice 兜底），逐条原因保留
                        var flushMsg = (e2 && e2.message) || String(e2);
                        var partial = e2 && e2.partial;
                        if (partial) {
                            archPurged = {
                                deleted: partial.deleted || 0,
                                failed: (partial.failed || []).slice(),
                                flushError: flushMsg,
                                flushCode: (e2 && e2.code) || ''
                            };
                        } else {
                            var goneCount = 0, stillIndexed = [];
                            for (var au = 0; au < archivedUnder.length; au++) {
                                if (_items.indexOf(archivedUnder[au]) === -1) goneCount++;
                                else stillIndexed.push(archivedUnder[au]);
                            }
                            archPurged = {
                                deleted: goneCount,
                                failed: stillIndexed.map(function (x) {
                                    return { id: x.id, name: x.name, path: x.targetFolder || x.aepPath, error: flushMsg };
                                }),
                                flushError: flushMsg,
                                flushCode: (e2 && e2.code) || ''
                            };
                        }
                    }
                }
                var archFailed = archPurged.failed || [];
                if (allFailures.length || archFailed.length || archPurged.flushError) {
                    // 部分实体删除失败如实抛错（对齐单条 remove 的 failures 抛错语义；调用方
                    // folderViewMixin catch 后走「删除失败」错误 toast）——若仅 console.warn 后
                    // 正常 resolve，UI 误报「已删除文件夹」成功 toast。成功条目已 splice+flush 保留
                    // 删除效果；失败条目保留索引与磁盘文件（防下次 load 重新索引"复活"），可重试。
                    // 落盘失败单独成句，避免与部分失败计数自相矛盾。
                    var errParts = [];
                    if (allFailures.length || archFailed.length) {
                        var failedPaths = allFailures.concat(archFailed.map(function (f) {
                            return (f.name || '') + ' ' + (f.path || f.id || '') + (f.error ? '（' + f.error + '）' : '');
                        }));
                        errParts.push(AEI18n.t('部分删除失败（成功 ') + (removed.length + (archPurged.deleted || 0)) + AEI18n.t(' 个，失败 ') + (allFailures.length + archFailed.length) + AEI18n.t(' 个）: ') + failedPaths.join(', '));
                    }
                    if (archPurged.flushError) errParts.push(archPurged.flushError);
                    var delErr = new Error(errParts.join((typeof AEI18n.punct === 'function') ? AEI18n.punct('；', '; ') : '；'));
                    if (archPurged.flushCode) delErr.code = archPurged.flushCode;
                    throw delErr;
                }
                result = removed.length + (archPurged.deleted || 0);
            }
            _fm.syncFoldersOnRemove(fN, _under);
            return result;
        }

        async function setMissing(id, missing) {
            return _serialized(function () { return _setMissingInner(id, missing); });
        }
        async function _setMissingInner(id, missing) {
            var found = false;
            for (var i = 0; i < _items.length; i++) {
                if (_items[i].id === id) {
                    found = true;
                    var saved = _items[i].missing;
                    _items[i].missing = !!missing;
                    try { await _flushIndex(); }
                    catch (e) { _items[i].missing = saved; throw e; }
                    break;
                }
            }
            if (!found) throw new Error(AEI18n.t('条目不存在: ') + id);
        }

        function listMissing() {
            // 归档条目不参与 missing 面（生命周期归归档清扫管）
            return _items.filter(function (x) { return !!x.missing && !_isArch(x); }).slice();
        }
        async function scanMissing() { return _serialized(function () { return _scanMissingInner(); }); }
        async function _scanMissingInner() {
            return global.AEAssetsShared.scanAssetPaths(_AEFS, _items, 'aepPath', _flushIndex);
        }
        async function cleanMissing(ids) { return _serialized(function () { return _cleanMissingInner(ids); }); }
        async function _cleanMissingInner(ids) {
            var probe = await global.AEAssetsShared.probeAssets(_AEFS, _items, 'aepPath', ids, true);
            var removed = [];
            for (var i = _items.length - 1; i >= 0; i--) {
                if (probe.states.get(_items[i]) === false) {
                    removed.push({ item: _items[i], idx: i });
                    _items.splice(i, 1);
                }
            }
            if (removed.length === 0) return { cleaned: 0, unknownIds: probe.unknownIds };
            try { await _flushIndex(); }
            catch (e) {
                // 回滚：removed 是倒序收集的（idx 递减），倒序遍历 = idx 递增顺序插回
                for (var r = removed.length - 1; r >= 0; r--) _items.splice(removed[r].idx, 0, removed[r].item);
                throw e;
            }
            return { cleaned: removed.length, unknownIds: probe.unknownIds };
        }

        async function updateMeta(id, patch) {
            return _serialized(function () { return _updateMetaInner(id, patch); });
        }
        async function _updateMetaInner(id, patch) {
            var found = false;
            for (var i = 0; i < _items.length; i++) {
                if (_items[i].id === id) {
                    found = true;
                    var savedNotes = _items[i].notes;
                    var savedPreview = _items[i].previewFrame;
                    if (patch.notes !== undefined) _items[i].notes = String(patch.notes || '');
                    // 预览帧白名单字段（面板侧抓帧写入；传空值 = 清除）
                    if (patch.previewFrame !== undefined) {
                        if (patch.previewFrame && patch.previewFrame.file) {
                            _items[i].previewFrame = { file: String(patch.previewFrame.file), time: Number(patch.previewFrame.time) || 0 };
                        } else {
                            delete _items[i].previewFrame;
                        }
                    }
                    try { await _flushIndex(); }
                    catch (e) {
                        _items[i].notes = savedNotes;
                        _items[i].previewFrame = savedPreview;
                        throw e;
                    }
                    break;
                }
            }
            if (!found) throw new Error(AEI18n.t('条目不存在: ') + id);
        }

        // 手工重生成预览：详情区「重新截取」把 AE 当前画面抓一帧
        // 覆盖旧预览。prepared 由面板侧抓帧+缩图产出（captureCurrentFrame → preparePreviewFrame）。
        // **落盘成功才写索引**：savePrepared 失败（含 prepared 为空）时旧图与旧索引原样保留，
        // 两态不出现「索引指新时间、图还是旧的」错位。与 presetStore 同形。
        async function regeneratePreview(id, prepared) {
            var pv = _previewStore();
            if (!pv) throw new Error(AEI18n.t('previewStore 未加载'));
            var pf = await pv.savePrepared(prepared, id);
            if (!pf) throw new Error(AEI18n.t('预览写盘失败'));
            await updateMeta(id, { previewFrame: pf });
            return pf;
        }

        // ════════════════════════════════════════════════════════
        //  归档（物理目录：整包移入 <base>/___archive__/<stamp>_<名>/）
        //  删除=归档；archivedFrom 记录原 targetFolder；7 天后清扫物理删。
        // ════════════════════════════════════════════════════════
        function _archiveDirPath() { return _base + '/' + ARCHIVE_DIR; }

        async function _availableProjectPath(root, stem, ext, it, start, planned) {
            if (!_projectName(stem)) return null;
            for (var n = 0; n < 1000; n++) {
                var path = root + '/' + stem + (n ? '_' + (start + n - 1) : '') + ext;
                if (_projectOccupied(path, it) || (planned && planned.has(_pathKey(path)))) continue;
                var state = await _probePathState(path);
                if (state === 'unknown') return null;
                if (state === 'gone') return path;
            }
            return null;
        }

        async function _resolveRestoreTarget(it, planned) {
            if (!it.targetFolder) return _availableProjectPath(_base, it.name, '.aep', it, 1, planned);
            var from = String(it.archivedFrom || '').replace(/\\/g, '/').replace(/\/+$/, '');
            if (_projectDir(from) && !planned.has(_pathKey(from)) && !_projectOccupied(from, it) &&
                await _probePathState(from.slice(0, from.lastIndexOf('/'))) === 'exists' &&
                await _probePathState(from) === 'gone') return from;
            return _availableProjectPath(_base, it.name, '', it, 1, planned);
        }

        async function _stageArchiveMove(it, target, scope) {
            var SH = global.AEAssetsShared;
            var bundle = !!it.targetFolder;
            var dir = it.targetFolder || it.aepPath;
            var dest = bundle ? target + '/' + _baseNameFromFile(it.aepPath) : target;
            var a = _pathKey(dir), b = _pathKey(target);
            if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) return null;
            var source = await SH.snapshotAssetFiles(_AEFS, it.aepPath, it.targetFolder);
            if (!source || !source.files.length || !await scope.current()) return null;
            if (_isArch(it) && it.archiveVersion && it.archiveVersion !== source.version) return null;
            var ok = bundle ? await _AEFS.copyDirAsync(dir, target, { strict: true })
                : await _AEFS.copyFileAsync(dir, target, { strict: true });
            if (ok !== true || !scope.active()) return null;
            var copy = await SH.snapshotAssetFiles(_AEFS, dest, bundle && target);
            var move = _matchCopies(source, copy, dir, target, it.aepPath, dest, bundle);
            if (!move || !await scope.current()) return null;
            var now = await SH.snapshotAssetFiles(_AEFS, it.aepPath, it.targetFolder);
            if (now && now.version === source.version) {
                if (!await _verifyProjectCopy(move, scope.writeOptions.expectedVersion, scope.active)) return null;
            } else if (await _probePathState(dir) !== 'gone') return null;
            move.archive = true;
            move.deleted = 0;
            return move;
        }

        function _archiveRecord(it, move, restoring, ts) {
            var record = Object.assign({}, it, {
                targetFolder: move.bundle ? move.target : '',
                aepPath: move.dest, archived: !restoring
            });
            if (restoring) {
                if (!_projectName(record.name)) record.name = _baseNameFromFile(move.target);
                delete record.archivedAt;
                delete record.archiveVersion;
                delete record.archivedFrom;
            } else {
                record.archivedFrom = it.targetFolder || '';
                record.archivedAt = ts;
                record.archiveVersion = move.copy.version;
            }
            return record;
        }

        async function _publishArchiveMoves(changes, scope, reservations, released) {
            var previous = _items, saved = _migratedSources;
            if (!scope || !await scope.current()) throw new Error(AEI18n.t('文件状态未确认或已变化，请重新扫描'));
            var protectedPaths = new Map(saved.map(function (p) { return [_pathKey(p), p]; }));
            // 普通库中未完成复制或清理的文件不能被扫描器当作新工程收编。
            if (reservations) reservations.forEach(function (p) { protectedPaths.set(_pathKey(p), p); });
            if (released) released.forEach(function (p) { protectedPaths.delete(_pathKey(p)); });
            changes.forEach(function (after, before) {
                if (!after) return;
                if (_isArch(after)) {
                    var path = before.targetFolder || before.aepPath;
                    protectedPaths.set(_pathKey(path), path);
                } else protectedPaths.delete(_pathKey(after.targetFolder || after.aepPath));
            });
            _migratedSources = Array.from(protectedPaths.values());
            _items = previous.map(function (it) { return changes.has(it) ? changes.get(it) : it; }).filter(Boolean);
            try { await _flushIndex(scope.writeOptions); }
            catch (e) { _items = previous; _migratedSources = saved; throw e; }
            return global.AEAssetsShared.prepareManifestCleanup(_AEFS, dataDir, _indexPath, _items);
        }

        async function _settleArchiveMove(move, scope) {
            var SH = global.AEAssetsShared;
            if (!scope || !await scope.current()) return 'unknown';
            try {
                if (await _finishProjectMove(move, scope)) return 'ok';
            } catch (_) {}
            // 删除回执可能丢失。两边都能确认且原件完整时才允许清理这次创建的副本。
            if (!await scope.current()) return 'unknown';
            var copy = await SH.snapshotAssetFiles(_AEFS, move.dest, move.bundle && move.target);
            var source = await SH.snapshotAssetFiles(_AEFS, move.path, move.bundle && move.dir);
            var intact = source && source.version === move.source.version;
            if (!copy || copy.version !== move.copy.version) return intact ? 'changed' : 'unknown';
            if (await _probePathState(move.dir) === 'gone') return 'gone';
            if (intact) return 'intact';
            // 删除回执可能丢失。主工程仍在不能证明包内素材完整。
            var missing = 0;
            for (var f of move.source.files) {
                var state = await _probePathState(f.path);
                if (state === 'unknown') return 'unknown';
                if (state === 'gone') missing++;
            }
            move.deleted = Math.max(move.deleted, missing);
            if (move.deleted) return 'partial';
            return source ? 'changed' : 'unknown';
        }

        async function _undoArchiveCopy(move, scope) {
            var back = _matchCopies(move.copy, move.source, move.target, move.dir, move.dest, move.path, move.bundle);
            if (!back || !scope) return false;
            back.archive = true;
            back.deleted = 0;
            try { return await _finishProjectMove(back, scope); } catch (_) { return false; }
        }

        async function archive(ids, nowMs) { return _serialized(function () { return _archiveInner(ids, nowMs); }); }
        async function _archiveInner(ids, nowMs) { return _transferProjects(ids, false, nowMs); }
        async function restore(ids) { return _serialized(function () { return _restoreInner(ids); }); }
        async function _restoreInner(ids) { return _transferProjects(ids, true); }

        async function _transferProjects(ids, restoring, nowMs) {
            var SH = global.AEAssetsShared;
            var list = new Set(Array.isArray(ids) ? ids : [ids]);
            var ts = new Date(nowMs == null ? Date.now() : nowMs).toISOString();
            var stamp = SH.archiveStamp(nowMs);
            var archiveDir = _archiveDirPath();
            var res = restoring ? { restored: [], failures: [] } : { archived: [], missing: [], failures: [] };
            var scope = await SH.prepareManifestCleanup(_AEFS, dataDir, _indexPath, _items);
            var probe = restoring ? null : await SH.probeAssets(_AEFS, _items, 'aepPath', Array.from(list), true);
            var changes = new Map(), staged = [], revert = new Map();
            var planned = new Set(), jobs = [], released = [];
            var dirReady = false;
            var conflict = AEI18n.t('文件状态未确认或已变化，请重新扫描');
            function fail(it, msg) { res.failures.push({ id: it.id, name: it.name, error: msg || conflict }); }
            for (var id of list) {
                var it = getById(id);
                if (!it) { fail({ id: id }, AEI18n.t('条目不存在')); continue; }
                if (_isArch(it) !== restoring) {
                    fail(it, restoring ? AEI18n.t('条目未归档') : AEI18n.t('条目已是归档态'));
                    continue;
                }
                if (restoring && !_projectName(it.name) && (!it.targetFolder || !_projectDir(it.archivedFrom))) {
                    fail(it, AEI18n.t('恢复目标越界或名称非法，已拒绝'));
                    continue;
                }
                if (!scope || !await scope.current() || !_ownsProject(it)) { fail(it); continue; }
                if (!restoring && it.missing) {
                    if (probe.states.get(it) !== false) { fail(it); continue; }
                    changes.set(it, null);
                    res.missing.push({ id: it.id, name: it.name });
                    continue;
                }
                var target;
                try {
                    if (restoring) target = await _resolveRestoreTarget(it, planned);
                    else {
                        if (!dirReady) dirReady = await _AEFS.mkdirAsync(archiveDir) === true;
                        if (!dirReady) { fail(it, AEI18n.t('归档区创建失败')); continue; }
                        var stem = it.targetFolder ? it.name : _baseNameFromFile(it.aepPath).slice(0, -4);
                        target = await _availableProjectPath(archiveDir, stamp + '_' + stem, it.targetFolder ? '' : '.aep', it, 2, planned);
                    }
                } catch (_) { target = null; }
                if (!target) { fail(it); continue; }
                planned.add(_pathKey(target));
                jobs.push({ it: it, target: target });
            }
            if (restoring && jobs.length) {
                var reserved = jobs.map(function (j) { return j.target; });
                scope = await _publishArchiveMoves(new Map(), scope, reserved);
            }
            for (var plan of jobs) {
                it = plan.it;
                var move = null;
                try { if (scope) move = await _stageArchiveMove(it, plan.target, scope); } catch (_) {}
                if (!move) {
                    if (restoring && await _probePathState(it.targetFolder || it.aepPath) === 'gone') {
                        fail(it, AEI18n.t('归档副本已丢失（疑被外部清理），无法恢复: ') + (it.targetFolder || it.aepPath));
                    } else fail(it);
                    continue;
                }
                changes.set(it, _archiveRecord(it, move, restoring, ts));
                staged.push({ it: it, move: move });
            }
            if (!changes.size) return res;
            // 先原子发布整批索引，再清理已核对的源版本。写入失败时不动原件。
            scope = await _publishArchiveMoves(changes, scope);
            for (var job of staged) {
                var m = job.move, original = job.it;
                job.state = await _settleArchiveMove(m, scope);
                if (job.state === 'intact' || (job.state === 'changed' && !m.deleted)) {
                    revert.set(changes.get(original), original);
                    continue;
                }
                if (job.state === 'gone') fail(original, AEI18n.t('删除通道回报失败但源已不存在，已按移动完成处理，副本保留'));
                else if (job.state === 'partial') {
                    var remaining = m.source.files.length - m.deleted;
                    fail(original, restoring
                        ? AEI18n.t('归档副本仅部分删除（残留 ') + remaining + AEI18n.t(' 项）；已恢复到新位置')
                        : AEI18n.t('原目录仅部分删除（残留 ') + remaining + AEI18n.t(' 项，源已不可逆变更）；归档副本已保留'));
                } else if (job.state !== 'ok') { fail(original); continue; }
                if (!restoring && (job.state === 'ok' || job.state === 'gone')) released.push(m.dir);
                var receipt = { id: original.id, name: original.name, folder: original.folder };
                if (restoring) { receipt.to = m.target; res.restored.push(receipt); }
                else { receipt.archivePath = m.target; res.archived.push(receipt); }
            }
            if (revert.size) {
                scope = await _publishArchiveMoves(revert, scope, null, released);
                for (var item of staged) {
                    if (!revert.has(changes.get(item.it))) continue;
                    if (item.state !== 'intact' || !await _undoArchiveCopy(item.move, scope)) fail(item.it);
                    else fail(item.it, restoring ? AEI18n.t('归档副本清理失败（已回滚，保持归档态）')
                        : item.move.bundle ? AEI18n.t('原目录删除失败（已回滚，原位置保留）') : AEI18n.t('原文件删除失败（已回滚，原位置保留）'));
                }
            }
            if (!revert.size && released.length && scope && await scope.current()) {
                // 清理标记失败时，加载器仍会在确认原路径不存在后清理。
                try { await _publishArchiveMoves(new Map(), scope, null, released); } catch (_) {}
            }
            return res;
        }

        async function archiveFolder(folder, nowMs) { return _serialized(function () { return _archiveFolderInner(folder, nowMs); }); }
        async function _archiveFolderInner(folder, nowMs) {
            var SH = global.AEAssetsShared;
            var fN = _norm(folder);
            if (!fN) throw new Error(AEI18n.t('不能归档根目录（请指定子文件夹）'));
            var ids = [];
            for (var i = 0; i < _items.length; i++) {
                if (_isArch(_items[i])) continue;   // 已归档条目不参与展开、时钟不被重置
                if (SH.folderUnder(_items[i].folder, fN)) ids.push(_items[i].id);
            }
            if (!ids.length) throw new Error(AEI18n.t('文件夹不存在或没有可归档的条目（空文件夹请用 removeFolder）'));
            if (ids.length > SH.ARCHIVE_MAX_FOLDER) {
                throw new Error(AEI18n.t('本次展开 ') + ids.length + AEI18n.t(' 条，超过单次上限 ') + SH.ARCHIVE_MAX_FOLDER + AEI18n.t('，请分批'));
            }
            var res = await _archiveInner(ids, nowMs);
            if (res.failures.length) { res.folderRecordsRemoved = []; return res; }
            // 记录移除失败不得让整个整夹归档报错（条目已归档成功）：软降级为回执附注
            try { res.folderRecordsRemoved = await _fm.removeFolderRecords(fN); }
            catch (e) {
                res.folderRecordsRemoved = [];
                res.folderRecordsError = (e && e.message ? e.message : String(e));
            }
            return res;
        }

        async function restoreFolder(folder) { return _serialized(function () { return _restoreFolderInner(folder); }); }
        async function _restoreFolderInner(folder) {
            var SH = global.AEAssetsShared;
            var fN = _norm(folder);
            // 空串 = 根级：只恢复 folder==='' 的归档条目——面板「（根）」组按钮需要；
            // 非空走前缀递归（含子层）。恢复是安全操作，无需像 archiveFolder 那样拒绝根。
            var isRoot = (fN === '');
            var ids = [];
            for (var i = 0; i < _items.length; i++) {
                if (!_isArch(_items[i])) continue;
                var inScope = isRoot ? (_norm(_items[i].folder) === '') : SH.folderUnder(_items[i].folder, fN);
                if (inScope) ids.push(_items[i].id);
            }
            if (!ids.length) {
                throw new Error(isRoot ? AEI18n.t('根级没有归档条目') : AEI18n.t('该文件夹下没有归档条目（空文件夹请用 createFolder 创建）'));
            }
            return _restoreInner(ids);
        }

        // 落盘失败处理（物理库共用）：文件已搬移/已删除 ⇒ **绝不回滚内存**
        // ——回滚会造成「索引说在原地、磁盘说在归档区」的三方分裂：条目显示活跃但文件失踪
        // （下次 scanMissing 标 missing），归档件成"未登记"孤儿且永不被清扫认领。
        // 重试一次（瞬时故障）；仍失败则保留与磁盘一致的内存态并抛错，等下次任意成功写入
        // （含下次 load 的收尾 _flushIndex）补齐——错误码 FLUSH_FAILED_AFTER_MOVE 便于上层如实措辞。
        async function _flushAfterMove(tailMsg, options) {
            try { await _flushIndex(options); return; }
            catch (e1) {
                try { await _flushIndex(options); return; }
                catch (e2) {
                    var err = new Error(AEI18n.t('磁盘状态已变更但索引落盘失败（') + (e2 && e2.message ? e2.message : e2)
                        + AEI18n.t('）：本次操作已生效，索引将在下次成功写入时补齐；')
                        + (tailMsg || AEI18n.t('若在补齐前重启面板，归档件会显示为「未登记」（文件仍在 ___archive__ 内，可手工恢复）')));
                    err.code = 'FLUSH_FAILED_AFTER_MOVE';
                    throw err;
                }
            }
        }



        // 删除回包丢失时的存在性三态校验：AEFS.existsAsync 是
        // 两态折叠——通道故障/拒绝也会返回 false，"拿不到"被当成"已删"，索引条目被移除
        // 而归档文件仍滞留磁盘（面板里该包消失、UI 无法再恢复；文件成无人认领的孤儿）。
        // 只有 existsResult 的 NOT_FOUND 是权威"真不存在"才放行"已删除"；通道故障/
        // 拒绝/超时一律按"仍未删除"处理（宁可下次清扫重试，不可移除索引）。旧 mock/
        // 旧版 AEFS 无 existsResult 时回退 existsAsync 两态（保持逐分支等价）。
        // 存在性三态：'exists' / 'gone'（权威 NOT_FOUND）/ 'unknown'（通道故障、拒绝、旧接口不可判）
        async function _probePathState(p) {
            if (typeof _AEFS.existsResult === 'function') {
                var r = null;
                try { r = await _AEFS.existsResult(p); } catch (_) { return 'unknown'; }
                if (r && r.ok === true) return 'exists';
                if (r && r.ok === false && r.error && r.error.code === 'NOT_FOUND') return 'gone';
                return 'unknown';
            }
            try {
                var alive = await _AEFS.existsAsync(p);
                return alive ? 'exists' : 'gone';
            } catch (_) { return 'unknown'; }
        }

        async function _probePathGone(p) {
            return (await _probePathState(p)) === 'gone';
        }

        // 目录包"真不存在"复核：exists 单判据在瞬态故障（离线共享/权限拒绝）下会误判；
        // 追加父目录列表交叉校验——列表可读且仍含该目录 ⇒ 仍存在；列表不可读 ⇒ 不敢判 gone。
        // 必须用三态 listDirsResult：listDirsAsync 会把 NOT_FOUND/CHANNEL_FAILURE/REJECTED
        // 统一折叠成 []，无法区分"空目录"与"读不到"。
        async function _probeArchiveDirGone(dirPath) {
            if (!(await _probePathGone(dirPath))) return false;
            var fwd = String(dirPath).replace(/\\/g, '/').replace(/\/+$/, '');
            var slash = fwd.lastIndexOf('/');
            if (slash < 0) return false;
            var parent = fwd.slice(0, slash), leaf = fwd.slice(slash + 1);
            if (typeof _AEFS.listDirsResult !== 'function') return false;   // 旧 AEFS 无三态：保守
            var r = null;
            try { r = await _AEFS.listDirsResult(parent); } catch (_) { return false; }
            if (r && r.ok === false && r.error && r.error.code === 'NOT_FOUND') return true;   // 父目录不存在 ⇒ 目录必不存在
            if (!r || r.ok !== true || !Array.isArray(r.data)) return false;   // 列表不可读：按仍存在
            return r.data.indexOf(leaf) === -1;
        }

        // 删除核（sweep 与 purgeArchive 共用）：物理删归档包 + 删索引。
        // 第三道防线在此复核：只删位于本库 ___archive__ 下的路径（篡改索引 ⇒ 跳过计入 failed）。
        async function _deleteArchivedPackages(targets, automatic, prepared) {
            if (!targets.length) return { deleted: 0, failed: [] };
            var SH = global.AEAssetsShared;
            var cleanup = await SH.prepareArchiveCleanup(_AEFS, dataDir, _base, _items, prepared);
            var del = [];
            var failed = [];
            for (var j = 0; j < targets.length; j++) {
                var it = targets[j];
                var p = it.targetFolder || it.aepPath;
                if (!_inProjectAssets(p) || !SH.underArchiveDir(_base, p)) {
                    failed.push({ id: it.id, name: it.name, path: p, error: AEI18n.t('路径不在归档区，跳过') });
                    continue;
                }
                if (!cleanup || !cleanup.owns(it)) {
                    failed.push({ id: it.id, name: it.name, path: p, error: AEI18n.t('未能核对归档记录或文件版本，已跳过清理。') });
                    continue;
                }
                var okOne = false;
                try { okOne = await cleanup.remove(it, automatic); } catch (_) {}
                if (!okOne) {
                    okOne = it.targetFolder ? await _probeArchiveDirGone(it.targetFolder) : await _probePathGone(it.aepPath);
                }
                if (!okOne) { failed.push({ id: it.id, name: it.name, path: p, error: AEI18n.t('归档包删除失败') }); continue; }
                del.push(it);
            }
            if (del.length && !await cleanup.current()) {
                for (var entry of del) failed.push({ id: entry.id, name: entry.name, error: AEI18n.t('未能核对归档记录或文件版本，已跳过清理。') });
                return { deleted: 0, failed: failed };
            }
            var undo = [];
            for (var k = 0; k < del.length; k++) {
                var idx = _items.indexOf(del[k]);
                _items.splice(idx, 1);
                undo.push({ kind: 'drop', it: del[k], idx: idx });
            }
            if (undo.length) {
                try { await _flushAfterMove(AEI18n.t('若在补齐前重启面板，归档区可能仍显示这些条目（物理文件已删除，重新清理即可）'), cleanup.writeOptions); }   // 不回滚：物理状态已变更（见 _flushAfterMove 注释）
                catch (e) {
                    // 物理删除已完成、索引未落盘：把部分结果挂在错误上，调用方据真实结果合并回执
                    e.partial = { deleted: del.length, failed: failed };
                    throw e;
                }
            }
            // 索引移除已落盘 → 连带删预览目录（仅对物理删除成功的目标；失败项保留预览等下次）
            var _pvDel = _previewStore();
            if (_pvDel) {
                for (var pd = 0; pd < del.length; pd++) {
                    try { await _pvDel.deleteOne(del[pd].id, _indexPath, _items); } catch (_) {}
                }
            }
            if (del.length) {
                // 归档目录已空 → best-effort rmdir（失败忽略）
                try {
                    var leftF = await _AEFS.listFilesAsync(_archiveDirPath());
                    var leftD = await _AEFS.listDirsAsync(_archiveDirPath());
                    if ((leftF || []).length === 0 && (leftD || []).length === 0) {
                        try { if (cleanup.active()) await _AEFS.rmdir(_archiveDirPath(), { strict: true }); } catch (_) {}
                    }
                } catch (_) {}
            }
            return { deleted: del.length, failed: failed };
        }

        // 7 天清扫：物理删过期归档包（跳过回收站）+ 删索引
        async function sweepArchive(nowMs) { return _serialized(function () { return _sweepArchiveInner(nowMs); }); }
        async function _sweepArchiveInner(nowMs) {
            var SH = global.AEAssetsShared;
            var t = nowMs == null ? Date.now() : nowMs;
            var kept = 0;
            var expired = [];
            for (var i = 0; i < _items.length; i++) {
                if (!_isArch(_items[i])) continue;
                if (SH.archiveExpiredAt(_items[i], t)) expired.push(_items[i]);
                else kept++;
            }
            var r = await _deleteArchivedPackages(expired, true);
            _lastSweep = { at: new Date(t).toISOString(), deleted: r.deleted, failed: r.failed.length, kept: kept };
            return { deleted: r.deleted, failed: r.failed, kept: kept };
        }

        // 立即清理（仅 UI 归档区面板；LLM 面无此 mode）：
        // 不做 TTL 判定——用户显式点击即视为确认永久清理。
        // opts.ids 指定条目 / opts.folder 指定原文件夹（递归）/ 都不给 = 清空整个归档区。
        async function purgeArchive(opts) { return _serialized(function () { return _purgeArchiveInner(opts); }); }
        async function _purgeArchiveInner(opts) {
            opts = opts || {};
            var fN = _norm(opts.folder || '');
            var ids = Array.isArray(opts.ids) ? opts.ids : null;
            var targets = [];
            for (var i = 0; i < _items.length; i++) {
                if (!_isArch(_items[i])) continue;
                if (ids) { if (ids.indexOf(_items[i].id) === -1) continue; }
                else if (fN !== '' && !global.AEAssetsShared.folderUnder(_items[i].folder, fN)) continue;
                targets.push(_items[i]);
            }
            return _deleteArchivedPackages(targets, false, opts.prepared);
        }

        return {
            getBaseDir: getBaseDir,
            list: list,
            load: load,
            addMeta: addMeta,
            addMetaBatch: addMetaBatch,
            rename: rename,
            remove: remove,
            move: move,
            moveBatch: moveBatch,
            renameFolder: renameFolder,
            renameFoldersBatch: renameFoldersBatch,
            removeFolder: removeFolder,
            setMissing: setMissing,
            listMissing: listMissing,
            scanMissing: scanMissing,
            cleanMissing: cleanMissing,
            updateMeta: updateMeta,
            regeneratePreview: regeneratePreview,
            listGarbage: listGarbage,
            cleanGarbage: cleanGarbage,
            // 空虚拟文件夹
            createFolder: createFolder,
            deleteEmptyFolder: deleteEmptyFolder,
            listEmptyFolders: listEmptyFolders,
            // 备注 / 查找 / 归档（删除=归档）
            getById: getById,
            listArchive: listArchive,
            getLastSweep: getLastSweep,
            archive: archive,
            restore: restore,
            archiveFolder: archiveFolder,
            restoreFolder: restoreFolder,
            sweepArchive: sweepArchive,
            prepareArchivePurge: function (ids) {
                return _serialized(function () {
                    return global.AEAssetsShared.prepareArchivePurge(_AEFS, dataDir, _base, _items, ids);
                });
            },
            purgeArchive: purgeArchive,
            listUnregisteredArchive: listUnregisteredArchive
        };
    }

    global.AEAssetsShared.createProjectAssetStore = createProjectAssetStore;
})(window);
