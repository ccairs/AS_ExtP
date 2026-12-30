// 素材引用库的丢失素材重定位：路径映射、同名匹配、递归目录扫描。
// 本文件只产出「条目 → 新路径」计划，不写索引；落盘由 refStore.relinkBatch 统一完成。
(function (global) {
    global.AEAssetsShared = global.AEAssetsShared || {};

    // 仅防 junction/挂载循环的深度护栏；realpath 不可用时用目录数兜底，正常素材树远达不到
    var SAFETY_MAX_DEPTH = 256;
    var FALLBACK_MAX_DIRS = 200000;

    // ── 路径归一化 ──
    // 分隔符统一为 /；压缩重复斜杠但保留 UNC 前缀（//server/share）。
    function _fwd(p) {
        var s = String(p == null ? '' : p).replace(/\\/g, '/');
        var unc = s.indexOf('//') === 0;
        s = s.replace(/\/{2,}/g, '/');
        if (unc) s = '/' + s;
        return s;
    }

    function _lower(p) { return _fwd(p).toLowerCase(); }

    // 目录路径去尾部斜杠；盘符根（E:/）与 POSIX 根（/）保留成合法根形态
    function _normalizeDir(p) {
        var s = _fwd(p);
        if (/^[A-Za-z]:\/+$/.test(s)) return s.slice(0, 2) + '/';
        if (/^\/+$/.test(s)) return '/';
        return s.replace(/\/+$/, '');
    }

    function dirName(p) {
        var s = _fwd(p);
        var i = s.lastIndexOf('/');
        if (i < 0) return '';
        if (i === 0) return '/';
        return s.slice(0, i);
    }

    function fileName(p) {
        var s = _fwd(p);
        var i = s.lastIndexOf('/');
        return i < 0 ? s : s.slice(i + 1);
    }

    function joinPath(dir, relative) {
        var d = _fwd(dir);
        var r = _fwd(relative).replace(/^\/+/, '');
        var root = d === '/';
        d = d.replace(/\/+$/, '');
        if (!d) return root ? '/' + r : r;
        if (!r) return d;
        return d + '/' + r;
    }

    // p 在 dir 之下的相对路径（分隔符已归一）；不在其下返回 ''。
    function _relativeUnder(p, dir) {
        var path = _fwd(p);
        var base = _fwd(dir);
        if (base === '/') return path.charAt(0) === '/' ? path.slice(1) : '';
        if (path.length <= base.length || path.charAt(base.length) !== '/') return '';
        return path.slice(base.length + 1);
    }

    // 盘符路径拆成「盘符 + 目录段」；非盘符路径（POSIX/UNC）返回 null，不做根提升。
    function _driveParts(dir) {
        var m = /^([A-Za-z]:)\/(.*)$/.exec(_fwd(dir));
        if (!m) return null;
        return {
            drive: m[1],
            segs: m[2].split('/').filter(function (x) { return !!x; })
        };
    }

    // 锚点新旧目录的尾部共同段 → 推断整体迁移的根：旧根与新根各向上退掉共同段。
    // 共同段耗尽一侧（只剩盘符）时返回 null，避免把整个盘当作迁移根。
    function _liftRoots(oldDir, newDir) {
        var a = _driveParts(oldDir);
        var b = _driveParts(newDir);
        if (!a || !b || !a.segs.length || !b.segs.length) return null;
        var n = 0;
        while (n < a.segs.length && n < b.segs.length &&
            a.segs[a.segs.length - 1 - n].toLowerCase() === b.segs[b.segs.length - 1 - n].toLowerCase()) n++;
        if (!n || n >= a.segs.length || n >= b.segs.length) return null;
        return {
            oldRoot: a.drive + '/' + a.segs.slice(0, a.segs.length - n).join('/'),
            newRoot: b.drive + '/' + b.segs.slice(0, b.segs.length - n).join('/')
        };
    }

    // 旧目录到新目录的前缀映射：命中同目录或其后代时返回改写后的路径。
    // 锚点新旧路径尾部目录重合时把映射根上提到共同段之上，同源工程的其它子目录也能跟着迁移；
    // 候选路径仍须经调用方存在性校验。anchor 自身标 forced，由调用方直接采信。
    function mapByDirectory(items, oldPath, newPath) {
        var oldDir = dirName(oldPath);
        var newDir = dirName(newPath);
        var target = _fwd(newPath);
        if (!oldDir || !newDir || !target) return [];
        var lifted = _liftRoots(oldDir, newDir);
        var oldRoot = lifted ? lifted.oldRoot : oldDir;
        var newRoot = lifted ? lifted.newRoot : newDir;
        var oldKey = _lower(oldPath);
        var oldRootKey = _lower(oldRoot);
        var rootDir = oldRoot === '/';
        var out = [];
        var list = Array.isArray(items) ? items : [];
        for (var i = 0; i < list.length; i++) {
            var it = list[i];
            if (!it || !it.originalPath) continue;
            var p = _fwd(it.originalPath);
            var lp = _lower(p);
            if (lp === oldKey) {
                out.push({ item: it, path: target, forced: true });
                continue;
            }
            var under = rootDir ? (lp.charAt(0) === '/') : (lp.indexOf(oldRootKey + '/') === 0);
            if (!under) continue;
            out.push({
                item: it,
                path: joinPath(newRoot, _relativeUnder(p, oldRoot)),
                forced: false
            });
        }
        return out;
    }

    // 同名文件候选评分：旧路径尾部目录段与新路径的重合数优先，其次文件大小相同。
    function _suffixScore(oldPath, newPath) {
        var a = _lower(dirName(oldPath)).split('/').filter(function (x) { return !!x; });
        var b = _lower(dirName(newPath)).split('/').filter(function (x) { return !!x; });
        var n = 0;
        while (a.length && b.length) {
            var tailA = a[a.length - 1];
            var tailB = b[b.length - 1];
            if (!tailA || !tailB || tailA !== tailB) break;
            n++;
            a.pop();
            b.pop();
        }
        return n;
    }

    function _candidateScore(item, entry) {
        var score = _suffixScore(item.originalPath, entry.path) * 10;
        var want = Number(item.size) || 0;
        var got = Number(entry.size) || 0;
        if (want > 0 && got > 0 && want === got) score += 5;
        return score;
    }

    // 从目录清单中按文件名匹配。同名多候选时按路径尾部重合度/大小选唯一最优；
    // 仍并列则记为 ambiguous，不猜。claimed 中的路径已被其他条目占用。
    function matchListing(items, entries, opts) {
        opts = opts || {};
        var claimed = opts.claimed || {};
        var byName = Object.create(null);
        var list = Array.isArray(entries) ? entries : [];
        for (var i = 0; i < list.length; i++) {
            var ent = list[i];
            if (!ent || !ent.path) continue;
            var key = _lower(fileName(ent.path));
            if (!key) continue;
            if (!byName[key]) byName[key] = [];
            byName[key].push({ path: _fwd(ent.path), size: Number(ent.size) || 0 });
        }
        var matches = [];
        var ambiguous = [];
        var unmatched = [];
        // 双向唯一才自动关联。每个候选的最高分由全部同名条目共同决定。
        var leaders = new Map();
        var rows = [];
        (Array.isArray(items) ? items : []).forEach(function (it) {
            if (!it) return;
            var pool = it.originalPath && byName[_lower(fileName(it.originalPath))];
            if (!pool) {
                unmatched.push({ item: it, reason: 'not-found' });
                return;
            }
            var scored = [];
            pool.forEach(function (entry) {
                var key = _lower(entry.path);
                if (claimed[key]) return;
                var score = _candidateScore(it, entry);
                var leader = leaders.get(key);
                if (!leader || score > leader.score) leaders.set(key, { item: it, score: score });
                else if (score === leader.score) leader.item = null;
                scored.push({ path: entry.path, size: entry.size, score: score });
            });
            scored.sort(function (x, y) {
                return y.score - x.score || y.size - x.size || (x.path < y.path ? -1 : (x.path > y.path ? 1 : 0));
            });
            rows.push({ item: it, candidates: scored });
        });
        var pending = [];
        rows.forEach(function (row) {
            var first = row.candidates[0];
            var second = row.candidates[1];
            if (opts.reviewOnly || !first || (second && second.score === first.score)
                    || leaders.get(_lower(first.path)).item !== row.item) {
                pending.push(row);
                return;
            }
            matches.push({ item: row.item, path: first.path, size: first.size, how: 'name' });
            claimed[_lower(first.path)] = true;
        });
        pending.forEach(function (row) {
            var free = row.candidates.filter(function (c) { return !claimed[_lower(c.path)]; });
            if (!free.length) unmatched.push({ item: row.item, reason: 'claimed' });
            else ambiguous.push({ item: row.item, count: free.length, candidates: free });
        });
        return { matches: matches, ambiguous: ambiguous, unmatched: unmatched };
    }

    function _toEntry(name, size) {
        return { path: name, size: Number(size) || 0 };
    }

    function _listFiles(AEFS, dir, onError) {
        if (!AEFS) return Promise.resolve([]);
        if (typeof AEFS.listFilesWithSize === 'function') {
            var p = null;
            try { p = AEFS.listFilesWithSize(dir); } catch (_) { p = null; }
            if (p && typeof p.then === 'function') {
                return p.then(function (rows) {
                    if (!Array.isArray(rows)) return _listFilesByName(AEFS, dir, onError);
                    var out = [];
                    for (var i = 0; i < rows.length; i++) {
                        var r = rows[i];
                        var nm = (typeof r === 'string') ? r : (r && (r.name || r.path));
                        if (!nm) continue;
                        out.push(_toEntry(joinPath(dir, nm), r && typeof r === 'object' ? r.size : 0));
                    }
                    return out;
                }, function () { return _listFilesByName(AEFS, dir, onError); });
            }
        }
        return _listFilesByName(AEFS, dir, onError);
    }

    // Result 版的失败分档：NOT_FOUND 是真空目录，不计入读取错误；其余失败计入
    function _namesFromResult(res, onError) {
        if (Array.isArray(res)) return res;
        if (!res || res.ok !== true) {
            var code = res && res.error && res.error.code;
            if (code !== 'NOT_FOUND' && typeof onError === 'function') onError();
            return [];
        }
        return Array.isArray(res.data) ? res.data : [];
    }

    function _listFilesByName(AEFS, dir, onError) {
        var resultFn = AEFS && AEFS.listFilesResult;
        if (typeof resultFn === 'function') {
            var rp = null;
            try { rp = resultFn.call(AEFS, dir, { quiet: true }); } catch (_) { rp = null; }
            if (rp && typeof rp.then === 'function') {
                return rp.then(function (res) {
                    var names = _namesFromResult(res, onError);
                    var out = [];
                    for (var i = 0; i < names.length; i++) {
                        var nm = names[i];
                        if (nm && typeof nm === 'object') nm = nm.name || nm.path;
                        if (nm) out.push(_toEntry(joinPath(dir, nm), 0));
                    }
                    return out;
                }, function () {
                    if (typeof onError === 'function') onError();
                    return [];
                });
            }
        }
        var fn = AEFS && (AEFS.listFilesAsync || AEFS.listFiles);
        if (typeof fn !== 'function') return Promise.resolve([]);
        var p = null;
        try { p = fn.call(AEFS, dir); } catch (_) { p = null; }
        if (!p || typeof p.then !== 'function') return Promise.resolve([]);
        return p.then(function (names) {
            if (!Array.isArray(names)) return [];
            var out = [];
            for (var i = 0; i < names.length; i++) {
                var nm = names[i];
                if (nm && typeof nm === 'object') nm = nm.name || nm.path;
                if (nm) out.push(_toEntry(joinPath(dir, nm), 0));
            }
            return out;
        }, function () {
            if (typeof onError === 'function') onError();
            return [];
        });
    }

    function _listDirs(AEFS, dir, onError) {
        var resultFn = AEFS && AEFS.listDirsResult;
        if (typeof resultFn === 'function') {
            var rp = null;
            try { rp = resultFn.call(AEFS, dir, { quiet: true }); } catch (_) { rp = null; }
            if (rp && typeof rp.then === 'function') {
                return rp.then(function (res) {
                    return _namesFromResult(res, onError);
                }, function () {
                    if (typeof onError === 'function') onError();
                    return [];
                });
            }
        }
        var fn = AEFS && (AEFS.listDirsAsync || AEFS.listDirs);
        if (typeof fn !== 'function') return Promise.resolve([]);
        var p = null;
        try { p = fn.call(AEFS, dir); } catch (_) { p = null; }
        if (!p || typeof p.then !== 'function') return Promise.resolve([]);
        return p.then(function (names) {
            return Array.isArray(names) ? names : [];
        }, function () {
            if (typeof onError === 'function') onError();
            return [];
        });
    }

    // 递归扫描目录树，返回 { entries:[{path,size}], dirs, truncated, cancelled, errors }。
    // 默认不设深度/目录数/文件数上限：扫描到队列清空或用户停止为止；opts.maxDepth/maxDirs/maxFiles
    // 仅供调用方显式限制。isCancelled / shouldStop 每层检查，waitIfPaused 返回 Promise 时暂停推进。
    function scanFolder(AEFS, root, opts) {
        opts = opts || {};
        var maxDepth = (typeof opts.maxDepth === 'number' && opts.maxDepth >= 0) ? opts.maxDepth : Infinity;
        var maxDirs = (typeof opts.maxDirs === 'number' && opts.maxDirs > 0) ? opts.maxDirs : null;
        var maxFiles = (typeof opts.maxFiles === 'number' && opts.maxFiles > 0) ? opts.maxFiles : Infinity;
        var wantedNames = opts.wantedNames || null;
        var rootDir = _normalizeDir(root);
        var result = { entries: [], dirs: 0, truncated: false, cancelled: false, errors: 0 };
        if (!rootDir) { result.errors = 1; return Promise.resolve(result); }
        var head = 0;
        var queue = [{ dir: rootDir, depth: 0 }];
        var visited = {};
        var stopped = false;   // 仅在显式上限/安全护栏触发时停止
        var realpathReady = false;
        var realpathBroken = false;

        function _dirLimit() {
            if (maxDirs) return maxDirs;
            // realpath 可用时靠真实路径去重；不可用（桥离线/旧桥/单目录探测失败）时
            // 用目录数兜底，避免分叉 junction 把 BFS 队列指数放大
            return (realpathReady && !realpathBroken) ? Infinity : FALLBACK_MAX_DIRS;
        }

        function _cancel() {
            return typeof opts.isCancelled === 'function' && !!opts.isCancelled();
        }
        function _stop() {
            return typeof opts.shouldStop === 'function' && !!opts.shouldStop();
        }
        function _bumpError() { result.errors++; }
        function _wait() {
            return typeof opts.waitIfPaused === 'function'
                ? Promise.resolve(opts.waitIfPaused())
                : Promise.resolve();
        }

        // 深目录用真实路径去重，防 junction 循环；浅目录用规范化路径（少一次往返）
        function _nodeKey(node) {
            var pathKey = _lower(node.dir);
            if (node.depth < 8 || !AEFS || typeof AEFS.realpathAsync !== 'function') {
                return Promise.resolve(pathKey);
            }
            return Promise.resolve(AEFS.realpathAsync(node.dir)).then(function (rp) {
                if (!rp) { realpathBroken = true; return pathKey; }
                return 'rp:' + _lower(rp);
            }, function () { realpathBroken = true; return pathKey; });
        }

        function step() {
            if (_cancel()) { result.cancelled = true; return result; }
            if (_stop()) return result;
            return _wait().then(function () {
                if (_cancel()) { result.cancelled = true; return result; }
                if (head >= queue.length) return result;
                var node = queue[head];
                queue[head++] = null;
                return _nodeKey(node).then(function (nodeKey) {
                    if (visited[nodeKey]) return step();
                    visited[nodeKey] = true;
                    result.dirs++;
                    if (result.dirs > _dirLimit()) { result.truncated = true; stopped = true; return result; }
                    if (node.depth > SAFETY_MAX_DEPTH) { result.truncated = true; stopped = true; return result; }
                    return _listFiles(AEFS, node.dir, _bumpError).then(function (files) {
                        for (var i = 0; i < files.length; i++) {
                            if (wantedNames) {
                                var nameKey = _lower(fileName(files[i].path));
                                if (!wantedNames[nameKey]) continue;
                            }
                            if (result.entries.length >= maxFiles) { result.truncated = true; stopped = true; return; }
                            result.entries.push(files[i]);
                        }
                        if (_cancel()) { result.cancelled = true; return; }
                        return _listDirs(AEFS, node.dir, _bumpError).then(function (dirs) {
                            if (node.depth >= maxDepth) {
                                if (dirs.length) result.truncated = true;
                                return;
                            }
                            for (var d = 0; d < dirs.length; d++) {
                                var nm = dirs[d];
                                if (nm && typeof nm === 'object') nm = nm.name || nm.path;
                                if (!nm) continue;
                                queue.push({ dir: joinPath(node.dir, nm), depth: node.depth + 1 });
                            }
                        });
                    }).catch(function () {
                        result.errors++;
                    }).then(function () {
                        if (typeof opts.onProgress === 'function') {
                            try { opts.onProgress({ dirs: result.dirs, files: result.entries.length, dir: node.dir }); } catch (_) {}
                        }
                        if (stopped) return result;
                        return step();
                    });
                });
            });
        }
        var probe = (AEFS && typeof AEFS.realpathAsync === 'function')
            ? Promise.resolve(AEFS.realpathAsync(rootDir)).then(function (rp) {
                realpathReady = !!rp;
            }, function () {
                realpathReady = false;
            })
            : Promise.resolve();
        return probe.then(function () { return step(); });
    }

    // 单个文件选择后的续扫：只列新文件所在目录（AE 的「同目录自动查找」语义）。
    function _listOneDir(AEFS, dir) {
        return _listFiles(AEFS, dir).catch(function () { return []; });
    }

    // 未核验的路径不可参与同名补齐。
    async function _existsAll(AEFS, paths) {
        if (!paths.length || !AEFS) return [];
        if (typeof AEFS.existsBatch === 'function') {
            try {
                var arr = await AEFS.existsBatch(paths, { preserveUnknown: true });
                return Array.isArray(arr) ? arr : [];
            } catch (_) { return []; }
        }
        var out = [];
        for (var i = 0; i < paths.length; i++) {
            try {
                if (typeof AEFS.existsResult === 'function') {
                    var r = await AEFS.existsResult(paths[i]);
                    if (r.ok) out[i] = true;
                    else if (r.error && r.error.code === 'NOT_FOUND') out[i] = false;
                } else if (typeof AEFS.exists === 'function' && await AEFS.exists(paths[i])) out[i] = true;
            } catch (_) { out[i] = null; }
        }
        return out;
    }

    function createRefRelinker(opts) {
        opts = opts || {};
        var AEFS = opts.AEFS || global.AEFS;

        // 选中一个丢失文件后：先按旧目录到新目录映射整棵同源目录，再在新文件所在目录按同名补齐。
        function planByAnchor(items, oldPath, newPath, hooks) {
            hooks = hooks || {};
            var mapped = mapByDirectory(items, oldPath, newPath);
            var probe = [];
            for (var i = 0; i < mapped.length; i++) {
                if (!mapped[i].forced) probe.push(mapped[i].path);
            }
            return _existsAll(AEFS, probe).then(function (oks) {
                var matches = [];
                var claimed = {};
                var probeIdx = 0;
                var mappedFailed = {};
                var unknown = [];
                var used = {};
                for (var m = 0; m < mapped.length; m++) {
                    var cand = mapped[m];
                    var ok = cand.forced;
                    if (!cand.forced) ok = oks[probeIdx++];
                    if (typeof ok !== 'boolean') {
                        used[cand.item.id] = true;
                        unknown.push({ item: cand.item, reason: 'unverified', expectedPath: cand.path });
                        continue;
                    }
                    if (!ok) {
                        if (cand.item && cand.item.id != null) mappedFailed[String(cand.item.id)] = cand.path;
                        continue;
                    }
                    matches.push({ item: cand.item, path: cand.path, how: cand.forced ? 'anchor' : 'dir' });
                    claimed[_lower(cand.path)] = true;
                }
                matches.forEach(function (x) { used[x.item.id] = true; });
                var rest = [];
                var all = Array.isArray(items) ? items : [];
                for (var r = 0; r < all.length; r++) {
                    if (all[r] && !used[all[r].id]) rest.push(all[r]);
                }
                return _listOneDir(AEFS, dirName(newPath)).then(function (entries) {
                    var scan = matchListing(rest, entries, { claimed: claimed });
                    var merged = matches.concat(scan.matches);
                    var finalAmbiguous = scan.ambiguous;
                    var unmatched = (scan.unmatched || []).map(function (u) {
                        var key = u.item && u.item.id != null ? String(u.item.id) : '';
                        if (key && mappedFailed[key]) {
                            return { item: u.item, reason: 'mapped-missing', expectedPath: mappedFailed[key] };
                        }
                        return u;
                    });
                    return { matches: merged, ambiguous: finalAmbiguous, unmatched: unknown.concat(unmatched), cancelled: false, truncated: false };
                });
            });
        }

        // 选中一个目录：递归搜索，按同名匹配全部丢失条目。
        function planByFolder(items, root, hooks) {
            hooks = hooks || {};
            var wanted = {};
            var list = Array.isArray(items) ? items : [];
            for (var i = 0; i < list.length; i++) {
                if (list[i] && list[i].originalPath) wanted[_lower(fileName(list[i].originalPath))] = true;
            }
            hooks = {
                isCancelled: hooks.isCancelled,
                shouldStop: hooks.shouldStop,
                waitIfPaused: hooks.waitIfPaused,
                onProgress: hooks.onProgress,
                wantedNames: wanted
            };
            return scanFolder(AEFS, root, hooks).then(function (scan) {
                if (scan.cancelled) {
                    return { matches: [], ambiguous: [], cancelled: true, truncated: scan.truncated };
                }
                var r = matchListing(items, scan.entries, { reviewOnly: !!(scan.errors || scan.truncated) });
                return {
                    matches: r.matches,
                    ambiguous: r.ambiguous,
                    unmatched: r.unmatched || [],
                    cancelled: false,
                    truncated: !!scan.truncated,
                    errors: scan.errors,
                    scannedFiles: scan.entries.length,
                    scannedDirs: scan.dirs
                };
            });
        }

        return { planByAnchor: planByAnchor, planByFolder: planByFolder };
    }

    global.AEAssetsShared.refRelinkDirName = dirName;
    global.AEAssetsShared.refRelinkMapByDirectory = mapByDirectory;
    global.AEAssetsShared.refRelinkMatchListing = matchListing;
    global.AEAssetsShared.refRelinkScanFolder = scanFolder;
    global.AEAssetsShared.createRefRelinker = createRefRelinker;
})(window);
