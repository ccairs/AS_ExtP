// previewStore.js — 素材库预览图的缩图落盘、路径拼装、删除与载入期回收
//
// 位置与职责：预设库与工程素材库在保存入库时各截 1 帧当前合成画面（ae-tools 的
// getPreviewFrame 单帧路径），本模块把 AE 侧产出的全分辨率 PNG 缩成小图、写进预览根，
// 并把「路径拼装 / 删除 / 回收」三件事收在一处。两库同形——路径、删除、GC 走同一份
// 代码，只有库名不同，故落盘位置统一在库外的独立根目录：
//
//   <dataDir>/assets/previews/<lib>/<itemId>/preview.jpg      lib ∈ presets | project-assets | asset-refs
//
// 引用库（asset-refs）走同一条路径与同一份回收：它的封面不是 AE 截的，而是 Bridge
// ffmpeg 抽视频一帧（CEF 解不出画面的源在面板侧拿不到像素，见 ensureVideoCover），
// 落点、文件名、回收口径与另两库完全一致——一份代码覆盖三库。
//
// 为什么不放库内：
//   · 预设条目是共享真实目录树里的裸 .ffx 文件，没有 per-item 目录。做同目录兄弟文件
//     （foo.ffx + foo.jpg）要在 _moveInner / _renameInner / renameFoldersBatch 跨目录
//     路径三处补随迁逻辑，而预设库没有垃圾回收机制 → 孤儿 .jpg 永久残留；且「空文件夹」
//     判据只看 .ffx，孤儿 .jpg 会让目录被判空却 rmdir 不掉。
//   · 工程素材条目虽是目录，但把预览放进去受 classifyDir 结构判定约束——预览不得放
//     子目录（1 .aep + 多子目录 判 invalid，条目目录会被 cleanGarbage 移进垃圾区）。
//   两库统一放库外独立根，换来的是一份代码覆盖两库。
//
// 记录里只存文件名（item.previewFrame.file），不存绝对路径：数据目录迁移后无需改写索引。
(function (global) {
    'use strict';

    var PREVIEW_SUBDIR = 'previews';
    var PREVIEW_FILE = 'preview.jpg';
    // 缩图目标宽（px）。1080p 单帧 PNG 实测约 4.5MB，缩到 320px 宽 + JPEG 0.8 后
    // 单条目约 20–30KB。这一步不是优化而是必需：全分辨率 5MB 量级不能进永久目录。
    var MAX_WIDTH = 320;
    var JPEG_QUALITY = 0.8;
    // 允许的库名（白名单）：库名进路径，不接受调用方传任意串
    var LIBS = ['presets', 'project-assets', 'asset-refs'];
    // 条目 id 白名单：id 也进路径，且 deleteOne/gc 会按它 rmdir——含分隔符或 .. 的 id
    // 必须 fail-closed 拒绝，不能拼出根目录之外的路径（对齐仓库既有路径校验口径）
    var ID_RE = /^[A-Za-z0-9_-]+$/;

    function _fwd(p) { return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, ''); }

    // ── 纯函数：路径拼装 ──

    // 预览根：<dataDir>/assets/previews
    function previewRoot(dataDir) {
        var d = _fwd(dataDir);
        return d ? d + '/assets/' + PREVIEW_SUBDIR : '';
    }

    // 库级目录：<预览根>/<lib>
    function libDir(dataDir, lib) {
        var r = previewRoot(dataDir);
        var l = String(lib == null ? '' : lib);
        return (r && LIBS.indexOf(l) >= 0) ? r + '/' + l : '';
    }

    // 条目级目录：<预览根>/<lib>/<id>
    function itemDir(dataDir, lib, id) {
        var ld = libDir(dataDir, lib);
        var i = String(id == null ? '' : id).trim();
        return (ld && ID_RE.test(i)) ? ld + '/' + i : '';
    }

    // 引用库的版本随重新定位递增。未重新定位的条目沿用 id 目录。
    function refCoverId(id, revision) {
        if (!id || !Number.isSafeInteger(revision) || revision <= 0) return id;
        return String(id) + '--r' + revision;
    }

    // 条目预览图绝对路径。item 需带 id；带 previewFrame.file 时用它，否则用默认名。
    function buildPath(dataDir, lib, item) {
        var id = item && item.id;
        if (lib === 'asset-refs' && item) id = refCoverId(id, item.coverRevision);
        var dir = itemDir(dataDir, lib, id);
        if (!dir) return '';
        var f = (item && item.previewFrame && item.previewFrame.file) ? String(item.previewFrame.file) : PREVIEW_FILE;
        // 文件名同样不得含分隔符（记录可能被外部改写）
        if (!f || f.indexOf('/') >= 0 || f.indexOf('\\') >= 0 || f === '.' || f === '..') f = PREVIEW_FILE;
        return dir + '/' + f;
    }

    // 条目预览图的 file:// URL；无 previewFrame 或通道缺失时返回 ''
    function buildUrl(dataDir, lib, item) {
        if (!item || !item.previewFrame) return '';
        var p = buildPath(dataDir, lib, item);
        if (!p) return '';
        var toUrl = global.AEShared && global.AEShared.toFileUrl;
        return (typeof toUrl === 'function') ? toUrl(p) : '';
    }

    // 引用库无 previewFrame 字段，使用封面版本对应目录内的 preview.jpg。
    function coverUrlFor(dataDir, lib, item) {
        var p = buildPath(dataDir, lib, item);
        if (!p) return '';
        var toUrl = global.AEShared && global.AEShared.toFileUrl;
        return (typeof toUrl === 'function') ? toUrl(p) : '';
    }

    // ── 缩图（面板侧 canvas；AE 侧没有 canvas）──

    function loadImage(url, mkImage) {
        return new Promise(function (resolve, reject) {
            var im = mkImage();
            im.onload = function () { resolve(im); };
            im.onerror = function () { reject(new Error(AEI18n.t('预览帧加载失败'))); };
            im.src = url;
        });
    }

    function canvasToJpegBlob(canvas) {
        return new Promise(function (resolve, reject) {
            if (typeof canvas.toBlob !== 'function') { reject(new Error(AEI18n.t('canvas.toBlob 不可用'))); return; }
            canvas.toBlob(function (blob) {
                if (blob) resolve(blob);
                else reject(new Error(AEI18n.t('canvas.toBlob 返回空')));
            }, 'image/jpeg', JPEG_QUALITY);
        });
    }

    // base64 PNG → 等比缩到宽 ≤ MAX_WIDTH 的 JPEG Blob
    // deps: { createImage, createCanvas }（测试注入；默认用浏览器 DOM）
    function downscaleToJpeg(base64, mime, deps) {
        deps = deps || {};
        var mkImage = deps.createImage || function () { return new Image(); };
        var mkCanvas = deps.createCanvas || function (w, h) {
            var c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            return c;
        };
        var url = 'data:' + (mime || 'image/png') + ';base64,' + base64;
        return loadImage(url, mkImage).then(function (im) {
            var w = im.naturalWidth || im.width || 0;
            var h = im.naturalHeight || im.height || 0;
            if (!w || !h) throw new Error(AEI18n.t('预览帧尺寸为 0'));
            var scale = Math.min(1, MAX_WIDTH / w);
            var tw = Math.max(1, Math.round(w * scale));
            var th = Math.max(1, Math.round(h * scale));
            var canvas = mkCanvas(tw, th);
            var ctx = canvas.getContext('2d');
            if (!ctx) throw new Error(AEI18n.t('canvas 2d 上下文不可用'));
            ctx.drawImage(im, 0, 0, tw, th);
            return canvasToJpegBlob(canvas);
        });
    }

    // ── 面板侧抓帧 ──
    //
    // 走**工具注册表里已注册的 getPreviewFrame**，不直调 ExtendScript 里的同名函数：
    // 直调没有授权帧，而 getPreviewFrame 的数据目录取自授权帧（`_authFrame.get().dataDir`），
    // 取不到时回落到硬编码 `%APPDATA%\Adobe\CEP\extensions\AS_ExtP`——数据目录非默认时那条
    // 路径没被 ensurePreviewDir 预建，抓帧直接失败（AE 侧对不可用目录是 fail-closed 报错，
    // 不会把不存在的目录交给 saveFrameToPng，故不会卡死 AE，但也拿不到帧）。
    // 注册表里的 handler 自带授权帧、预建目录包装与结果后处理（见 ae-tools/controller.js 的
    // createHandlerOpts），是面板侧调用 AE 工具的正规入口。
    // 返回 getPreviewFrame 的成功回执（{status, filePath, capturedAt, …}）；任一步失败返回 null。
    function captureCurrentFrame(deps) {
        deps = deps || {};
        var ex = deps.toolExecutor || (global.AE_LLM && global.AE_LLM.toolExecutor);
        if (!ex || typeof ex.call !== 'function') return Promise.resolve(null);
        return Promise.resolve(ex.call('getPreviewFrame', {}, '')).then(function (res) {
            if (!res || res.isError) return null;
            var txt = res.content && res.content[0] && res.content[0].text;
            if (!txt) return null;
            var parsed = null;
            try { parsed = JSON.parse(txt); } catch (_) { return null; }
            if (!parsed || parsed.status !== 'success' || !parsed.filePath) return null;
            return parsed;
        }).catch(function () { return null; });
    }

    // 抓帧回执 → 待写盘的小图 { blob, time }。**缩图只做一次**：同一张图要能写到整批的全部
    // 新条目（一次保存可能产出多个 .ffx），故不在这里绑定条目 id。
    // frame 为 getPreviewFrame 的成功回执：{ status, filePath, capturedAt, … }。
    // 注意 capturedAt 字段名是历史遗留，它的值是**合成时间（秒）**而非墙钟时间
    // （aeTools.jsx:5406 `capturedAt: time`，time 即 comp.time）——预览记的是
    // 「这一帧取自合成的哪个时刻」，故直接用它。
    // deps: { aefs, createImage, createCanvas }（测试注入；默认取 global.AEFS / 浏览器 DOM）
    async function prepareFrame(frame, deps) {
        deps = deps || {};
        var aefs = deps.aefs || global.AEFS;
        if (!frame || frame.status !== 'success' || !frame.filePath) return Promise.resolve(null);
        if (!aefs || typeof aefs.readImageBase64 !== 'function') return Promise.resolve(null);
        var path = frame.filePath;
        var cleanup = global.AETempSweep && typeof global.AETempSweep.capturePreviewCleanup === 'function'
            ? await global.AETempSweep.capturePreviewCleanup(aefs, path, 'ae-tools') : null;
        return Promise.resolve(aefs.readImageBase64(path)).then(function (r) {
            if (!r || r.success !== true || !r.base64) throw new Error(AEI18n.t('预览帧读取失败'));
            return downscaleToJpeg(r.base64, r.mime, deps);
        }).then(async function (blob) {
            if (cleanup) await cleanup();
            return { blob: blob, time: Number(frame.capturedAt) || 0 };
        }).catch(function (e) {
            console.warn('[previewStore] 预览缩图失败: ' + (e && e.message ? e.message : e));
            return null;
        });
    }

    // ── 视频封面抽帧（引用库）：Bridge ffmpeg 抽一帧 → 预览根 ──
    // 与另两库的差别只在「谁产出这张图」：AE 截当前合成帧换成 ffmpeg 抽视频帧，落点、
    // 命名、删除、回收全同。为什么要 ffmpeg 而不是面板 canvas：CEF 88 解不出画面的源
    // （本机素材库的 mjpeg mov）在 canvas 里拿不到像素——抽帧能力必须落在能解码的一侧。
    var COVER_MAX_WIDTH = MAX_WIDTH;
    // 同时最多 2 个 ffmpeg 在跑：滚动时几十个视频格子一起要封面，不加闸会把 CPU 打满
    var COVER_CONCURRENCY = 2;
    // 队列上限：滚动中不入队（treeView 侧记账，停止后只补当时仍在视口的），静止时队列
    // 只装当前视口的任务；上限是兜底——超出时丢最早的任务并记取消（不记失败冷却）。
    var COVER_QUEUE_MAX = 48;
    // 失败冷却：抽帧/读图失败后这段时间内不再重试。格子每次重渲染/滚回来都会重新问一次，
    // 不冷却的话失败条目会一直占着队列（慢盘/文件被占用导致的失败尤其明显）。
    var FAIL_RETRY_MS = 10 * 1000;
    // 队列丢弃的哨兵值：与「执行了但失败」区分——丢弃不记冷却（滚回视口应立即重试）
    var CANCELED = {};
    var _coverQueue = [];
    var _coverActive = 0;
    var _coverIdle = null;
    var _wakeCoverRetries = null;

    // 同批取消的格子共用一次唤醒，队列排空后由视图重新检查可见性。
    function _whenCoverIdle() {
        if (!_coverQueue.length) return Promise.resolve();
        if (!_coverIdle) _coverIdle = new Promise(function (resolve) { _wakeCoverRetries = resolve; });
        return _coverIdle;
    }

    function _readyCover(job) {
        try { return !job.owner.shouldPause || !job.owner.shouldPause(); }
        catch (_) { return true; }
    }

    function _pumpCoverQueue() {
        while (_coverActive < COVER_CONCURRENCY && _coverQueue.length) {
            var index = _coverQueue.findIndex(_readyCover);
            if (index < 0) break;
            let job = _coverQueue.splice(index, 1)[0];
            _coverActive++;
            var p;
            try { p = job.task(); } catch (e) { p = Promise.reject(e); }
            // 失败统一收敛成 null（调用方保持图标态），队列不因单个失败停摆
            Promise.resolve(p).then(function (v) { job.resolve(v); }, function () { job.resolve(null); })
                .then(function () { _coverActive--; _pumpCoverQueue(); });
        }
        if (!_coverQueue.length && _wakeCoverRetries) {
            _wakeCoverRetries();
            _wakeCoverRetries = null;
            _coverIdle = null;
        }
    }

    function _enqueueCover(task, owner, isVisible) {
        return new Promise(function (resolve) {
            _coverQueue.push({ task: task, resolve: resolve, owner: owner, isVisible: isVisible });
            // 队列超限丢最旧的任务（哨兵 = 取消，不记冷却；调用方保持图标态，下次进视口再试）
            while (_coverQueue.length > COVER_QUEUE_MAX) {
                _coverQueue.shift().resolve(CANCELED);
            }
            _pumpCoverQueue();
        });
    }

    // ── store 工厂 ──
    // opts: { AEFS, dataDir, lib, createImage, createCanvas, extractFrame, shouldPause, retryCanceled }
    function createPreviewStore(opts) {
        opts = opts || {};
        var _AEFS = opts.AEFS || global.AEFS;
        var dataDir = opts.dataDir || (global.AEShared && global.AEShared.getDataDir ? global.AEShared.getDataDir().dir : '');
        var lib = String(opts.lib || '');
        var deps = { createImage: opts.createImage, createCanvas: opts.createCanvas };
        var owner = { shouldPause: opts.shouldPause, disposed: false };
        // 滚动停止时保留视口内的待办任务，取消的条目交由视图按可见性重新触发。
        function resume() {
            _coverQueue = _coverQueue.filter(function (job) {
                if (job.owner !== owner) return true;
                if (!owner.disposed) {
                    if (!opts.retryCanceled || !job.isVisible) return true;
                    try { if (job.isVisible()) return true; } catch (_) { return true; }
                }
                job.resolve(CANCELED);
                return false;
            });
            _pumpCoverQueue();
        }
        function dispose() {
            owner.disposed = true;
            owner.shouldPause = null;
            resume();
        }
        // 抽帧通道：默认走 Bridge（AEShared.extractVideoFrame），测试可注入
        var _extractFrame = opts.extractFrame || null;

        function _dir(id) { return itemDir(dataDir, lib, id); }
        var _coverInflight = Object.create(null);
        // 失败冷却表（条目 id → 最近失败时刻）：在途表只表示「有请求在跑/已成功」，
        // 冷却期内的重复询问直接返回 null，不排进队列。取消（队列丢弃）不记冷却。
        var _retryAt = Object.create(null);
        function _cooling(itemId) {
            var t = _retryAt[itemId];
            return !!t && (Date.now() - t) < FAIL_RETRY_MS;
        }
        function _markFailed(itemId) { _retryAt[itemId] = Date.now(); }

        // 抓帧回执 → 待写盘的小图（委托模块级 prepareFrame，共用一份缩图实现）
        function prepareFromFrame(frame) {
            return prepareFrame(frame, { aefs: _AEFS, createImage: deps.createImage, createCanvas: deps.createCanvas });
        }

        // 待写盘小图 → 条目预览目录；返回 previewFrame 记录 { file, time } 或 null。
        // 失败不阻断保存：只记一行，调用方据此不写字段。
        function savePrepared(prepared, itemId) {
            if (!prepared || !prepared.blob) return Promise.resolve(null);
            var dir = _dir(itemId);
            if (!dir) return Promise.resolve(null);
            if (!_AEFS || typeof _AEFS.writeBlob !== 'function') return Promise.resolve(null);
            var dst = dir + '/' + PREVIEW_FILE;
            // mkdir 尽力而为：目录已存在时 mkdir 的返回口径不确定（CEP/ES 两通道不一致），
            // 而重复保存必须能覆盖旧预览——故不拿 mkdir 的返回值当判据，由 writeBlob 定成败
            // （目录真不存在时 writeBlob 会失败，结果同样是"跳过预览、保存照常成功"）。
            return Promise.resolve()
                .then(function () { return _AEFS.mkdir(dir); })
                .catch(function () { return false; })
                .then(function () { return _AEFS.writeBlob(dst, prepared.blob); })
                .then(function (ok) {
                    if (ok !== true) throw new Error(AEI18n.t('预览图写盘失败'));
                    return { file: PREVIEW_FILE, time: prepared.time };
                })
                .catch(function (e) {
                    console.warn('[previewStore] 预览写盘失败(' + lib + '): ' + (e && e.message ? e.message : e));
                    return null;
                });
        }

        var panelIo = global.AEFS;
        function canDelete() {
            var active = global.AEAssetsShared && global.AEAssetsShared.assetCleanupActive;
            return !owner.disposed && panelIo === global.AEFS && !!active && active(_AEFS, dataDir);
        }

        async function capturePreview(id) {
            var dir = _dir(id);
            if (!dir || !canDelete()) return null;
            var file = dir + '/' + PREVIEW_FILE;
            try {
                var version = await _AEFS.realpathAsync(file, { fileVersion: true });
                if (typeof version === 'string' && version) return { dir: dir, file: file, version: version };
            } catch (_) {}
            return null;
        }

        async function removePreview(target) {
            if (!target || !canDelete()) return false;
            try {
                if (await _AEFS.deleteFile(target.file, { strict: true, expectedVersion: target.version }) !== true) return false;
            } catch (_) { return false; }
            if (canDelete() && _AEFS.rmdir) {
                try { await _AEFS.rmdir(target.dir, { strict: true }); } catch (_) {}
            }
            return true;
        }

        var generated = lib === 'presets' ? /^pr_\d{13}_[a-z0-9]{1,8}$/i :
            lib === 'project-assets' ? /^pa_\d{13}_[a-z0-9]{1,8}$/i : /^ref_\d{13}_[a-z0-9]{1,8}(?:--r\d+)?$/i;

        async function deleteOne(id, manifest, items) {
            var target = await capturePreview(id);
            if (!target) return false;
            if (manifest) {
                if (!generated.test(id) || !Array.isArray(items) || items.some(function (it) {
                    return !it || typeof it.id !== 'string' || it.id.toLowerCase() === id.toLowerCase();
                })) return false;
                var scope = await global.AEAssetsShared.prepareManifestCleanup(_AEFS, dataDir, manifest, items);
                if (!scope || !await scope.current()) return false;
            }
            return removePreview(target);
        }

        // 每个版本独立去重、冷却和写盘。队列取消不算失败，视图可等队列排空后再请求。
        function _ensureCover(itemId, revision, isVisible, produce) {
            var key = lib === 'asset-refs' ? refCoverId(itemId, revision) : itemId;
            var dir = _dir(key);
            var url = coverUrlFor(dataDir, lib, { id: key });
            if (owner.disposed || !dir || !url) return Promise.resolve(null);
            if (_coverInflight[key]) return _coverInflight[key];
            var dst = dir + '/' + PREVIEW_FILE;
            var cooled = false;
            var p = Promise.resolve()
                .then(function () { return _AEFS.exists(dst); })
                .then(function (has) {
                    if (owner.disposed) return CANCELED;
                    if (has === true) return true;
                    if (_cooling(key)) { cooled = true; return false; }
                    return _enqueueCover(function () { return produce(key, dst); }, owner, isVisible);
                })
                .catch(function () { return null; })
                .then(function (result) {
                    if (result && result !== CANCELED) return url;
                    delete _coverInflight[key];
                    if (result === CANCELED) {
                        return opts.retryCanceled && !owner.disposed ? { retryWhenIdle: _whenCoverIdle() } : null;
                    }
                    if (!cooled) _markFailed(key);
                    return null;
                });
            _coverInflight[key] = p;
            return p;
        }

        function ensureVideoCover(itemId, videoPath, revision, isVisible) {
            if (!videoPath) return Promise.resolve(null);
            return _ensureCover(itemId, revision, isVisible, function (key, dst) {
                var ex = _extractFrame || (global.AEAssetsShared && global.AEAssetsShared.extractVideoFrame);
                if (typeof ex !== 'function') return false;
                return ex(videoPath, dst, COVER_MAX_WIDTH);
            });
        }

        // 序列首帧按需降采样，缩图任务与视频抽帧共用并发上限。
        function ensureImageCover(itemId, srcPath, revision, isVisible) {
            if (!srcPath) return Promise.resolve(null);
            return _ensureCover(itemId, revision, isVisible, function (key) {
                if (!_AEFS || typeof _AEFS.readImageBase64 !== 'function') return false;
                return Promise.resolve(_AEFS.readImageBase64(srcPath)).then(function (r) {
                    if (!r || r.success !== true || !r.base64) throw new Error(AEI18n.t('源图读取失败'));
                    return downscaleToJpeg(r.base64, r.mime, deps);
                }).then(function (blob) {
                    return savePrepared({ blob: blob, time: 0 }, key);
                });
            });
        }

        // 载入期只回收索引不再持有的预览，归档条目也参与保留。
        async function gc(keepIds, manifest, items) {
            var result = { removed: 0, failed: [] };
            var ld = libDir(dataDir, lib);
            if (!ld || !canDelete() || typeof _AEFS.listDirsAsync !== 'function') return result;
            var keep = Object.create(null);
            if (!Array.isArray(keepIds) || keepIds.some(function (id) { return typeof id !== 'string' || !ID_RE.test(id); })) {
                return result;
            }
            for (var id of keepIds) keep[id.toLowerCase()] = true;
            var scope = manifest && await global.AEAssetsShared.prepareManifestCleanup(_AEFS, dataDir, manifest, items);
            if (manifest && !scope) return result;
            var dirs;
            try { dirs = await _AEFS.listDirsAsync(ld); } catch (_) { return result; }
            if (!Array.isArray(dirs) || !canDelete()) return result;
            var names = dirs.filter(function (n) {
                return typeof n === 'string' && generated.test(n) && !keep[n.toLowerCase()];
            });
            var targets = [];
            for (var i = 0; i < names.length; i += 8) {
                if (!canDelete()) return result;
                targets.push(...await Promise.all(names.slice(i, i + 8).map(capturePreview)));
            }
            for (var j = 0; j < names.length && canDelete(); j++) {
                if (scope && !await scope.current()) break;
                if (await removePreview(targets[j])) result.removed++;
                else result.failed.push(names[j]);
            }
            return result;
        }

        return {
            lib: lib,
            prepareFromFrame: prepareFromFrame,
            savePrepared: savePrepared,
            ensureVideoCover: ensureVideoCover,
            ensureImageCover: ensureImageCover,
            deleteOne: deleteOne,
            gc: gc,
            resume: resume,
            dispose: dispose
        };
    }

    global.AEAssetsShared = global.AEAssetsShared || {};
    global.AEAssetsShared.PREVIEW_FILE = PREVIEW_FILE;
    global.AEAssetsShared.previewRoot = previewRoot;
    global.AEAssetsShared.previewLibDir = libDir;
    global.AEAssetsShared.previewItemDir = itemDir;
    global.AEAssetsShared.previewPathFor = buildPath;
    global.AEAssetsShared.previewUrlFor = buildUrl;
    global.AEAssetsShared.coverUrlFor = coverUrlFor;
    global.AEAssetsShared.refCoverId = refCoverId;
    global.AEAssetsShared.downscaleToJpeg = downscaleToJpeg;
    global.AEAssetsShared.captureCurrentFrame = captureCurrentFrame;
    global.AEAssetsShared.preparePreviewFrame = prepareFrame;
    global.AEAssetsShared.createPreviewStore = createPreviewStore;
})(window);
