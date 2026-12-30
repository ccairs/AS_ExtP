// 工程素材导出 ExtendScript 工具（由 host.jsx $.evalFile 加载，挂 AE 全局）
// 由面板 projectAssetView 经 hostApi.call 调用。所有函数返回 JSON.stringify({status:"success"|"error", ...}) 字符串
// （hostApi.call 经 evalScript 拿 toString，裸对象会变 "[object Object]"，故显式 JSON.stringify；view 侧 _call 用 JSON.parse 还原）。
// 注意：数据目录文件的读写由面板侧 AEFS 负责，本文件只用 new File/new Folder 操作 AE 工程 API（collectFiles/save/open/reduce）。

// 导出忙标志：防 panel 超时后排队的 restoreProject 误伤用户手动切换的工程。
// 背景：CEP 的 evalScript 超时只放弃 panel 端等待，jsx 仍在后台跑到完成；ExtendScript 单线程排队，
// panel 超时后发的 restoreProject 会排在 exportCompOrLayer 后面延迟执行——若此时用户已手动切工程
// 并做了未保存工作，延迟到达的 app.open + suppressDialogs 会静默丢弃用户工作。
// 故 restoreProject 在 $_exporting 仍为 true 时拒绝执行，让 panel 提示用户手动打开原工程。
var $_exporting = false;

// 进度上报：通过 PlugPlugExternalObject 向 panel 发 CSEvent，供 notice 实时更新阶段文本。
// ExtendScript 单线程，evalScript 轮询会排队失效；CSEvent 异步派发不受阻塞影响。
// PlugPlug 不可用时静默降级（notice 保持初始文本）。
var _plugPlug = null;
function _emitProgress(msg) {
    try {
        if (!_plugPlug) _plugPlug = new ExternalObject("lib:PlugPlugExternalObject");
        var ev = new PlugPlugExternalObject.CSEvent("com.ae.assets.exportProgress", "APPLICATION");
        ev.data = msg;
        _plugPlug.dispatchEvent(ev);
    } catch (_) {}
}

// 结构化进度上报：发送 JSON 字符串，panel 侧按 {message, progress, progressLabel} 解析。
// progress=null 表示显式清除进度条（PSD 阶段结束后切回纯文本阶段时使用）。
function _emitProgressObj(obj) {
    try { _emitProgress(JSON.stringify(obj)); } catch (_) {}
}

// ── PSD 分图层 footage 转 PNG（绕开 FileSource.file readOnly）──
// saveFrameToPng 直接存帧不走渲染队列，PNG 单图层 replace 不合并
// 替换集对齐 _sanitizeFileName——补引号/%$/控制字符 → _（AEFS 拒引号/%，
// 落盘文件名带这些字符会让条目后续 fileSize/删除/改名全被 AEFS 拒绝）
function _sanitizePngName(s) {
    return String(s).replace(/\.ps[db]$/i, '').replace(/[\/\\:*?"'<>|%$]/g, '_').replace(/[\x00-\x1f\x7f]/g, '_').replace(/\s/g, '_');
}

// ── 保存产物核查：分档判据 ──
// 背景：save 在 beginSuppressDialogs 窗口内会**静默失败**（磁盘满/被杀软扫描/另一 AE
// 实例锁定），不抛异常。三种判据都不成立：
// · 只查 exists → 保存失败但目标处有旧残留时被报 success 入索引；
// · 收紧成「mtime 必须变化」→ 能识破残留，但 FAT/exFAT（2s 粒度）或低分辨率
//     共享盘上**保存成功也同粒度**，被判假失败（面板不登记资产）；

// 分档判据——两侧统一成同一套：
//   ① 保存前**本来没有** → 保存后必须出现且非 0 字节（没有可比对象，只能这样验）；
//   ② 保存前**本来就有** → 允许 mtime 相等（粗粒度盘），但要求 mtime 变化**或**大小变化
//      （真写盘一般会动其一，比只看时间靠得住）；
// ③ mtime 回退（拿到但比保存前旧）→ 失败（既有语义，防被旧副本顶替）；
//   ④ mtime 任一侧读不到（通道故障）→ 退到「存在且非空」——读不到时间不是保存失败的证据，
//      不误报。
// 已知残差：② 的「mtime 同粒度且大小恰好不变」仍会报「未确认」（再往下要读全文比对，
// 对动辄几十 MB 的 .aep 代价不成比例）。
function _verifySavedAep(preExists, preLen, preMod, f) {
    var postExists = false, postLen = 0, postMod = 0;
    try {
        postExists = !!f.exists;
        if (postExists) postLen = f.length;
        if (postExists && f.modified) postMod = f.modified.getTime();
    } catch (_) {}
    if (!postExists || !(postLen > 0)) return false;   // ①③：不存在 / 空产物
    if (!preExists) return true;                       // ①：本来没有 → 出现且非空即成功
    if (!preMod || !postMod) return true;              // ④：时间通道读不到 → 不误报
    if (postMod < preMod) return false;                // ③：mtime 回退
    if (postMod > preMod) return true;                 // mtime 前进
    return postLen !== preLen;                         // ②：同粒度 → 要求大小变了
}

// ── 输出文件名消毒（防目录穿越）──
// compName 来自 .aep 工程内容（AE 合成名允许 / \ .. 等任意字符），projectName 来自 panel 用户输入。
// 直接拼进输出路径会把 .aep 写到 targetFolder 之外（"../../pwn"）。
// Owner 拍板：非法字符一律替换为 _（不拒绝、不报错，兼容旧工程）；消毒后为空串回退 "untitled"。
// 语义对齐 panel 侧 _autoName（projectAssetView.js）与 treeView.invalidNameSeg：
// 路径分隔符 + Windows 非法字符 + 引号 + % $ → _（AEFS _checkPath 拒引号/%，落盘文件名带这些字符
// 会让条目后续 fileSize/删除/改名全被 AEFS 拒绝），控制字符 → _（_autoName 是删除，此处替换保证长度可见），
// 纯点段整体 → _（防 ".." 逐字符处理后仍残留）。
function _sanitizeFileName(s) {
    var n = String(s == null ? "" : s);
    n = n.replace(/[\/\\:*?"'<>|%$]/g, "_")   // 路径分隔符 + Windows 非法字符 + 引号 + % $
         .replace(/[\x00-\x1f\x7f]/g, "_");   // 控制字符
    if (/^\.+$/.test(n)) n = "_";              // 纯点段 "." / ".." / "..." 整体替换（防 ".." 逐字符处理后仍残留）
    return n || "untitled";
}

// ES3 兼容的数组包含判断：ExtendScript 的 Array 无 indexOf（ES5 方法，同文件
// "ExtendScript 无 Array.map（ES3）" 注释同源），unredirected.indexOf 在真实 AE
// 中抛 TypeError 被逐项 catch 吞掉 → 未重定向素材警告列表永远为空。
function _arrContains(arr, v) {
    for (var i = 0; i < arr.length; i++) {
        if (arr[i] === v) return true;
    }
    return false;
}

// ── 路径白名单校验（纵深防御兜底）──
// panel 侧 AEFS 已做 _checkPath 校验，此处 jsx 侧兜底：targetFolder/tempDir 必须以 dataRoot 开头。
// dataRoot 由 panel 侧传入（= dataDir），防止 panel 异常或调用方绕过 AEFS 时路径越界。
// 路径比较前统一规范化（\ → /，去末尾 /），大小写不敏感（Windows）。
// 拒绝含 .. 段的路径，防穿越（如 C:/data/../Windows 会被误判为 C:/data 子路径）。
function _ensureUnderRoot(p, root, projectFolder) {
    if (!p || !root) return false;
    var ps = String(p);
    // 与 AEFS _checkPath 对齐：拒 % / 控制字符 / 引号 / DOS 设备名
    if (ps.indexOf('%') !== -1) return false;
    for (var ci = 0; ci < ps.length; ci++) {
        var cc = ps.charCodeAt(ci);
        if (cc <= 0x1F || cc === 0x7F || cc === 0x22 || cc === 0x27) return false;
    }
    if (/(^|[\\\/\:])\.\.([\\\/\:]|$)/.test(ps) || /(^|[\\\/\:])\.([\\\/\:]|$)/.test(ps)) return false;
    var segs = ps.replace(/[\\\/]+/g, '/').replace(/\/+$/, '').split('/');
    for (var si = 0; si < segs.length; si++) {
        var upper = segs[si].replace(/\..*$/, '').toUpperCase();
        if (upper === 'NUL' || upper === 'CON' || upper === 'CONIN$' || upper === 'CONOUT$' ||
            upper === 'PRN' || upper === 'AUX' || /^COM[1-9]$/.test(upper) || /^LPT[1-9]$/.test(upper)) {
            return false;
        }
    }
    var normP = ps.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    var normRoot = String(root).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!normP || !normRoot) return false;
    // 拒绝含 .. 段的路径（防穿越）
    if (/(^|\/)\.\.(\/|$)/.test(normP)) return false;
    if (/(^|\/)\.\.(\/|$)/.test(normRoot)) return false;
    if (normP === normRoot) return false;
    if (projectFolder) {
        var rel = normP.substring(normRoot.length).split("/");
        for (var i = 0; i < rel.length; i++) {
            if (rel[i] === "___archive__" || rel[i].indexOf("___trash__") === 0 || /[. ]$/.test(rel[i])) return false;
            if (/^index\.json(?:\.|$)|^\.folders\.json(?:\.|$)|\.(?:part|bak)$|\.recovery-/.test(rel[i])) return false;
        }
    }
    return normP.indexOf(normRoot + "/") === 0;
}

// 等 saveFrameToPng 输出文件写完（渐进写入，参考 aeTools.jsx getPreviewFrame）
// 轮询间隔已缩短：saveFrameToPng 同步返回后文件通常已写完，乐观情况 ~450ms 即可返回。
// 保留多轮检测机制防御"半截图片"（文件头写完但像素数据还在写入），最坏情况 ~12s 超时。
// 入参是调用方交给 saveFrameToPng 的那个 File 对象——它在 AE
// 渐进写入期属性**陈旧**（同库 aeTools.jsx `_liveLen` 的实测对照：文件最终 10,833,057 字节，
// 该对象 length 只回报 1,476,761；直读它会恒判 0 字节 → 空转到超时 → PSD 转 PNG
// 报失败、条目落进 unredirected）。修法：入参只用于取一次路径（兼容直接传路径字符串），
// 此后每轮 `new File(路径)` 重取对象，exists/length/seek/open 全部走新对象
//（对齐 aeTools.jsx _liveLen 的写法）。
function _waitPngStable(file) {
    try {
        var pngPath = (typeof file === "string") ? file : String(file.fsName || "");
        if (!pngPath) return false;
        // 实时读：-1 = 当前不存在；>=0 = 当前字节数。每轮新建 File 对象，绝不复用陈旧对象
        //（`file` 只作为"当前轮新对象"的持有者被重赋，下方 open/seek/read 全走新对象）。
        var _liveLen = function () {
            file = new File(pngPath);
            return file.exists ? file.length : -1;
        };
        $.sleep(50);
        var waitCount = 0;
        var len = _liveLen();
        // 等待条件从"文件出现（len >= 0）"收紧为
        // "文件非空（len > 0）"。saveFrameToPng 是渐进写入——先创建 0 字节文件再写像素
        //（同库 aeTools.jsx getPreviewFrame/_liveLen 注释与实测：只等 exists 会在 0 字节
        // 窗口立刻早退）。saveFrameToPng 同步返回后本函数随即判长度，命中该窗口即误判
        // "转 PNG 失败" → PSD 条目落进 unredirected（正是上一轮要修的用户症状）。
        // -1（尚未出现）与 0（写入窗口）都继续等，预算仍是 100 轮 × 50ms = 5s；
        // 只有超时仍为 0/-1 才 return false（预算不可无限延长）。
        while (len <= 0 && waitCount < 100) { $.sleep(50); waitCount++; len = _liveLen(); }
        if (len <= 0) return false;
        var stableCount = 0;
        for (var w = 0; w < 10; w++) {
            $.sleep(100);
            var lenBefore = _liveLen();   // 每轮重取对象：旧对象 length 陈旧（见上）
            $.sleep(100);
            var lenAfter = _liveLen();    // 同上
            if (lenBefore === lenAfter && lenBefore > 0) { stableCount++; if (stableCount >= 2) break; }
            else stableCount = 0;
        }
        for (var vi = 0; vi < 20; vi++) {
            try {
                // 只读最后 8 字节、只校验前 4 字符。
                // 原法读"含 CRC 的 12 字节"并判 `tail.length === 12`——而 IEND chunk 的 CRC
                // 是固定值 AE 42 60 82，首字节 0xAE ≥ 0x80 会被 ExtendScript 的读编码转换吞掉
                // → 实得 11 字符 → 长度判据恒 false → **该校验在中文 Windows 上必然失败**，
                // 不是间歇（详见 aeTools.jsx getPreviewFrame 的同款注释与实测报文）。
                // IEND 的 length 字段恒为 0，故从 len-8 读时 "IEND" 必落在头 4 字符上，不碰 CRC。
                _liveLen();   // 读尾前重取对象（同上：旧对象 length 陈旧会让 seek 落错位置）
                if (file.length < 8) { $.sleep(100); continue; }
                file.open("r", "BINARY");
                try {
                    file.seek(file.length - 8);
                    var tail = file.read(8);
                } finally {
                    // 异常时也要关闭句柄，否则下轮 open 可能因占用失败导致 IEND 误判
                    //（对齐 aeTools.jsx getPreviewFrame 的 IEND 校验写法）
                    file.close();
                }
                if (tail && tail.substring(0, 4) === "IEND") return true;
            } catch (_) {}
            $.sleep(100);
        }
        return false;
    } catch (e) { return false; }
}

// 把 PSD 分图层 footage 渲染成 PNG 并 replace（footage 改指向 footageDir 下的 PNG，自包含）
// copiedByName（可缺省）：同名登记映射（见 exportWholeProject 声明处注释）。
// PSD 图层名体系与普通素材文件名体系共用 footageDir 命名空间，产物名必须与
// 普通素材互相查重/登记（登记值 "$psdpng$" 为合成标记，永不等同真实源 fsName，普通素材
// 同名碰撞时视为不同源走序号后缀）——否则先落盘的 bg.png 会让后处理的同名普通素材
// exists 误判已拷而错接 PSD 渲染图（声称消灭的错接在两套命名体系间复活）
function _psdFootageToPng(footage, footageDir, copiedByName) {
    var tempComp = null;
    try {
        var base = _sanitizePngName(footage.name);
        var pngName = base + ".png";
        var pngPath = footageDir.fsName + "/" + pngName;
        var pngFile = new File(pngPath);
        var seq = 1;
        // 重名加序号——磁盘 exists 与同轮 copiedByName 登记双向查重（普通素材
        // 拷贝失败仍登记、或登记先于落盘时，仅查磁盘会撞名占位）
        // copiedByName 键统一 toLowerCase（与两导出函数的普通素材分支同一
        // 键空间——大小写变体名相互查重，防 PSD PNG 产物被普通素材大小写变体覆盖）
        while (pngFile.exists || (copiedByName && copiedByName[pngName.toLowerCase()])) {
            pngName = base + "_" + seq + ".png";
            pngPath = footageDir.fsName + "/" + pngName;
            pngFile = new File(pngPath);
            seq++;
        }
        var w = footage.width < 4 ? 4 : footage.width;
        var h = footage.height < 4 ? 4 : footage.height;
        tempComp = app.project.items.addComp("_psd2png_" + (new Date().getTime()), w, h, footage.pixelAspect, 1 / 30, 30);
        tempComp.layers.add(footage);
        // 不调用 openInViewer：后台渲染无需切换 viewer，省去 UI 刷新开销
        tempComp.saveFrameToPng(0, pngFile);
        var stable = _waitPngStable(pngFile);
        if (!stable) return false;
        // 最终落盘 PNG 名登记进 copiedByName（stable 验证后，半截产物不登记；
        // "$psdpng$" 永不等同真实源 fsName，普通素材同名时视为不同源走序号后缀）
        // 键 toLowerCase（与查重同一键空间）
        if (copiedByName) copiedByName[pngName.toLowerCase()] = "$psdpng$";
        footage.replace(pngFile);
        return true;
    } catch (e) { return false; }
    finally { if (tempComp) { try { tempComp.remove(); } catch (_) {} } }
}

// ── 取当前工程信息（路径 + 是否有文件 + 项目面板元素数）──
function getProjectState(args) {
    try {
        if (!args) args = {};
        var path = "";
        try { if (app.project.file) path = app.project.file.fsName; } catch (_) {}
        var numItems = 0;
        try { numItems = app.project.numItems; } catch (_) {}
        return JSON.stringify({
            status: "success",
            projectPath: path,
            hasFile: !!path,
            numItems: numItems
        });
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() });
    }
}

// 只复用源件本身或同一次导出已完成的副本。其他文件、目录和别名占用的名称均跳过。
function _copyAssetFootage(src, footageDir, copiedByName, name) {
    if (!src || !src.exists || !footageDir || footageDir.alias || !name) return null;
    var srcKey = _assetProjectPathKey(src.fsName);
    var dot = name.lastIndexOf(".");
    var stem = dot > 0 ? name.substring(0, dot) : name;
    var ext = dot > 0 ? name.substring(dot) : "";
    for (var n = 1; n <= 1000; n++) {
        var candidate = n === 1 ? name : stem + "_" + n + ext;
        var key = candidate.toLowerCase();
        var dstPath = footageDir.fsName + "/" + candidate;
        if (!_ensureUnderRoot(dstPath, footageDir.fsName)) return null;
        var dstFile = new File(dstPath);
        if (dstFile.alias || (!dstFile.exists && new Folder(dstPath).exists)) continue;
        if (dstFile.exists && _assetProjectPathKey(dstFile.fsName) === srcKey) return src;
        if (copiedByName[key] && copiedByName[key] !== srcKey) continue;
        if (dstFile.exists) {
            if (copiedByName[key] === srcKey) return dstFile;
            continue;
        }
        try {
            if (!src.copy(dstPath)) return null;
            dstFile = new File(dstPath);
            if (!dstFile.exists || dstFile.alias || dstFile.length !== src.length) return null;
        } catch (_) { return null; }
        copiedByName[key] = srcKey;
        return dstFile;
    }
    return null;
}

function _assetProjectPathKey(value) {
    return String(value || "").replace(/\\/g, "/").toLowerCase();
}

// 精简工程会移除未使用的图层，必须在精简前按源文件路径记录分层身份。
function _assetLayeredSources() {
    var seen = {}, layered = {};
    for (var i = 1; i <= app.project.numItems; i++) {
        try {
            var it = app.project.item(i);
            if (!(it instanceof FootageItem) || !it.mainSource || !it.mainSource.file) continue;
            var src = it.mainSource.file;
            var key = _assetProjectPathKey(src.fsName);
            if (!/\.(psd|psb)$/i.test(key)) continue;
            if (seen[key] || String(it.name).toLowerCase() !== String(src.name).toLowerCase()) layered[key] = true;
            seen[key] = true;
        } catch (_) {}
    }
    return layered;
}

// 只收集首帧起相同命名与补零规则的连续帧。每组使用独立目录，避免重链时读到其它序列。
function _copyAssetSequence(it, src, footageDir) {
    var path = String(src.fsName).replace(/\\/g, "/");
    var cut = path.lastIndexOf("/");
    var pattern = /^(.*?)(\d+)(\.[^.]+)$/.exec(path.substring(cut + 1));
    if (cut < 1 || !pattern || footageDir.alias) return null;
    var root = path.substring(0, cut);
    var files = new Folder(root).getFiles();
    if (!files) return null;
    var first = Number(pattern[2]), width = pattern[2].length;
    var expected = it.frameDuration > 0 && it.duration > 0 ? Math.round(it.duration / it.frameDuration) : 0;
    if (expected < 1) return null;
    var frames = [], prefix = pattern[1].toLowerCase(), ext = pattern[3].toLowerCase();
    for (var i = 0; i < files.length; i++) {
        var file = files[i];
        if (!file || !file.fsName || file instanceof Folder) continue;
        var fp = _assetProjectPathKey(file.fsName);
        if (fp.substring(0, fp.lastIndexOf("/")) !== root.toLowerCase()) continue;
        var parts = /^(.*?)(\d+)(\.[^.]+)$/.exec(fp.substring(fp.lastIndexOf("/") + 1));
        if (!parts || parts[1] !== prefix || parts[3] !== ext) continue;
        var number = Number(parts[2]);
        if (number < first || number >= first + expected) continue;
        var padded = String(number);
        while (padded.length < width) padded = "0" + padded;
        if (padded !== parts[2]) continue;
        frames.push({ number: number, file: file });
    }
    if (frames.length !== expected) return null;
    frames.sort(function (a, b) { return a.number - b.number; });
    for (var j = 0; j < frames.length; j++) {
        if (frames[j].number !== first + j || frames[j].file.alias || !(frames[j].file.length > 0)) return null;
    }
    var stem = _sanitizeFileName(pattern[1] || "frames") + "_sequence";
    var seqDir = null;
    for (var k = 1; k <= 1000; k++) {
        var dest = footageDir.fsName + "/" + stem + (k === 1 ? "" : "_" + k);
        if (!_ensureUnderRoot(dest, footageDir.fsName)) return null;
        var sub = new Folder(dest);
        if (sub.alias || sub.exists || new File(dest).exists) continue;
        if (!sub.create()) return null;
        seqDir = new Folder(dest);
        break;
    }
    if (!seqDir || !seqDir.exists || seqDir.alias) return null;
    var firstCopy = null, copied = {};
    for (var f = 0; f < frames.length; f++) {
        var frame = frames[f].file;
        var name = _sanitizeFileName(String(frame.fsName).replace(/^.*[\\\/]/, ""));
        var dst = _copyAssetFootage(frame, seqDir, copied, name);
        if (!dst || _assetProjectPathKey(dst.fsName) !== _assetProjectPathKey(seqDir.fsName + "/" + name)) return null;
        if (!firstCopy) firstCopy = dst;
    }
    var saved = seqDir.getFiles();
    return saved && saved.length === frames.length ? firstCopy : null;
}

// 记录 AE 对原素材的解释，换链后需要保留帧率、时长和图像属性。
function _assetInterpretation(it) {
    var source = it.mainSource, values = [source.isStill, it.width, it.height, it.pixelAspect];
    if (source.isStill === false) values.push(it.duration, it.frameDuration);
    var properties = ["conformFrameRate", "fieldSeparationType", "removePulldown", "loop",
        "hasAlpha", "alphaMode", "invertAlpha", "premulColor"];
    for (var i = 0; i < properties.length; i++) {
        try { values.push(String(source[properties[i]])); } catch (_) { values.push(""); }
    }
    return values.join("|");
}

function _assetLinkMatches(it, pathKey, interpretation) {
    try {
        var source = it.mainSource;
        return !!source && !!source.file && !it.footageMissing && _assetProjectPathKey(source.file.fsName) === pathKey &&
            _assetInterpretation(it) === interpretation;
    } catch (_) { return false; }
}

function _collectAssetFiles(footageDir, collectPsD, layered) {
    if (footageDir.alias || (!footageDir.exists && !footageDir.create())) throw new Error("无法创建目标目录: " + footageDir.fsName);
    var copiedByName = {};
    var unredirected = [], copyFailed = [], relinkFailed = [];
    var seenNames = {}, entries = [], psdTotal = 0, psdDone = 0, collected = 0;
    function mark(list, value) { if (!_arrContains(list, value)) list.push(value); }
    for (var i = 1; i <= app.project.numItems; i++) {
        var it = app.project.item(i);
        if (!(it instanceof FootageItem) && !(it instanceof CompItem)) continue;
        var proxyPath = "", proxyActive = false;
        try {
            var proxy = it.proxySource;
            var proxyFile = proxy && proxy.file;
            var useProxy = it.useProxy;
            proxyActive = !!useProxy || (!!proxy && useProxy !== false);
            if (proxyFile) proxyPath = String(proxyFile.fsName || it.name);
        } catch (_) { proxyActive = true; proxyPath = it.name; }
        if (proxyPath) { mark(copyFailed, proxyPath); mark(unredirected, proxyPath); }
        if (!(it instanceof FootageItem)) continue;
        var file = null, unreadable = false;
        try { file = it.mainSource && it.mainSource.file; } catch (_) { unreadable = true; }
        if (!file) {
            if (unreadable || it.footageMissing) { mark(copyFailed, it.name); mark(unredirected, it.name); }
            continue;
        }
        var key = _assetProjectPathKey(file.fsName), name = String(file.name);
        var nameKey = "$" + name.toLowerCase();
        if (seenNames[nameKey] && seenNames[nameKey] !== key) seenNames[nameKey] = "*";
        else seenNames[nameKey] = key;
        var convert = collectPsD && layered[key] && !proxyActive && it.mainSource.isStill === true;
        if (convert) psdTotal++;
        entries.push({ item: it, file: file, convert: convert, key: key, nameKey: nameKey });
    }
    for (var j = 0; j < entries.length; j++) {
        var entry = entries[j], src = entry.file;
        it = entry.item;
        var label = seenNames[entry.nameKey] === "*" ? String(src.fsName) : String(src.name);
        var copied = false, attempted = false, sequence = false, before = "";
        try {
            if (!src.exists || src.alias) throw new Error("素材不可用");
            before = _assetInterpretation(it);
            // 单一引用也可能是只导入了一层的素材，无法确认时保留原引用。
            if (/\.(psd|psb|ai)$/i.test(entry.key)) {
                if (entry.convert) {
                    psdDone++;
                    _emitProgressObj({ message: "PSD 转 PNG: " + it.name,
                        progress: Math.round(psdDone / psdTotal * 100), progressLabel: psdDone + "/" + psdTotal });
                    attempted = true;
                    if (_psdFootageToPng(it, footageDir, copiedByName)) {
                        var png = it.mainSource.file && _assetProjectPathKey(it.mainSource.file.fsName);
                        if (!png || !/\.png$/.test(png) || png.substring(0, png.lastIndexOf("/")) !== _assetProjectPathKey(footageDir.fsName) ||
                            it.mainSource.isStill !== true || it.footageMissing) throw new Error("PNG 重链失败");
                        collected++;
                        continue;
                    }
                    if (!_assetLinkMatches(it, entry.key, before)) throw new Error("分层素材引用已变化");
                    mark(relinkFailed, label);
                }
                var backup = it.mainSource.isStill === false ? _copyAssetSequence(it, src, footageDir)
                    : _copyAssetFootage(src, footageDir, copiedByName, _sanitizeFileName(src.name));
                if (!backup) mark(copyFailed, label);
                mark(unredirected, label);
                continue;
            }
            var image = /\.(png|jpe?g|tiff?|bmp|tga|dpx|exr|cin|hdr|rla|rpf|iff|sgi|webp|dng)$/i.test(entry.key);
            var stream = /\.(mov|mp4|m4v|avi|mxf|mpe?g|m2[vts]|mts|m2ts|webm|wmv|flv|r3d|braw|wav|wave|aif|aiff|mp3|m4a|aac|flac|ogg|wma)$/i.test(entry.key);
            sequence = it.mainSource.isStill === false && image;
            if (it.mainSource.isStill !== true && !sequence && !stream) throw new Error("无法确认序列范围");
            var dstFile = sequence ? _copyAssetSequence(it, src, footageDir)
                : _copyAssetFootage(src, footageDir, copiedByName, _sanitizeFileName(src.name));
            if (!dstFile) throw new Error("素材复制失败");
            copied = true;
            attempted = true;
            if (sequence) it.replaceWithSequence(dstFile, false);
            else it.replace(dstFile);
            if (!_assetLinkMatches(it, _assetProjectPathKey(dstFile.fsName), before)) throw new Error("素材重链失败");
            collected++;
        } catch (_) {
            if (attempted && !_assetLinkMatches(it, entry.key, before)) {
                if (!entry.convert) {
                    try {
                        if (sequence) it.replaceWithSequence(src, false);
                        else it.replace(src);
                    } catch (_restore) {}
                }
                if (!_assetLinkMatches(it, entry.key, before)) throw new Error("无法还原素材引用，已停止保存: " + label);
            }
            mark(copied ? relinkFailed : copyFailed, label);
            mark(unredirected, label);
        }
    }
    var summary = "素材收集完成: " + collected + " / " + entries.length;
    if (psdTotal) _emitProgressObj({ message: summary, progress: null });
    else _emitProgress(summary);
    return { unredirected: unredirected, copyFailed: copyFailed, relinkFailed: relinkFailed,
        incomplete: !!(copyFailed.length || relinkFailed.length) };
}

function _assetExportOrigin(args, output) {
    if (args.expectedOriginalPath === undefined) return "";
    var current = app.project.file ? app.project.file.fsName : "";
    if (!current || _assetProjectPathKey(current) !== _assetProjectPathKey(args.expectedOriginalPath)) {
        throw new Error("当前工程已变化，已取消导出");
    }
    if (_assetProjectPathKey(current) === _assetProjectPathKey(output)) throw new Error("导出目标不能是原工程");
    return current;
}

function _saveAssetOrigin(originalPath) {
    if (app.project.file) app.project.save();
    if (originalPath && (!app.project.file || !app.project.file.exists || app.project.dirty !== false ||
        _assetProjectPathKey(app.project.file.fsName) !== _assetProjectPathKey(originalPath))) {
        throw new Error("无法确认原工程已保存，已取消导出");
    }
}

// 已有同尺寸的目标可能保留旧内容，按块比对原件和副本。
function _assetCopyMatches(source, output, previousLength) {
    var length = source.length;
    if (!source.exists || !output.exists || output.alias || !(length > 0) || output.length !== length) return false;
    if (previousLength !== length) return true;
    var openedSource = false, openedOutput = false;
    try {
        openedSource = source.open("r");
        if (!openedSource) return false;
        openedOutput = output.open("r");
        if (!openedOutput) return false;
        source.encoding = "BINARY";
        output.encoding = "BINARY";
        if (!source.seek(0) || !output.seek(0)) return false;
        for (var offset = 0; offset < length; offset += 65536) {
            var count = Math.min(65536, length - offset);
            var chunk = source.read(count);
            if (chunk.length !== count || chunk !== output.read(count)) return false;
        }
        return true;
    } finally {
        if (openedOutput) { try { output.close(); } catch (_) {} }
        if (openedSource) { try { source.close(); } catch (_) {} }
    }
}

// ── 整工程导出 ──
// args: { targetFolder, projectName, collectAssets }
// collectAssets=false（默认）：非破坏，save + copy .aep 到目标目录，素材指向原路径
// collectAssets=true：save 副本 → open 副本 → 收集素材到 footageDir + 改引用 → save 到目标；
//   切回原工程由 panel restoreProject 处理（同 exportCompOrLayer），tempPath 一并返回供清理
function exportWholeProject(args) {
    var suppressStarted = false;
    var tempFile;
    var tempPath = "";
    var tempSavePath = "";
    var originalPath = "", tempSaved = false;
    var collectAssets = false;
    var collectPsD = false;
    var setExporting = false;
    try {
        if (!args) args = {};
        var targetStr = args.targetFolder || "";
        // projectName 来自 panel 用户输入（showPrompt，已过 invalidNameSeg），jsx 侧再消毒兜底
        var projectName = _sanitizeFileName(args.projectName || "project");
        collectAssets = args.collectAssets ? true : false;
        collectPsD = args.collectPsD ? true : false;
        if (!targetStr) throw new Error("targetFolder 必填");
        // 路径白名单兜底：targetFolder 必须在 dataRoot 下
        var dataRoot = args.dataRoot || "";
        if (!dataRoot || !_ensureUnderRoot(targetStr, dataRoot, true)) {
            throw new Error("目标目录不在数据目录下，拒绝执行: " + targetStr);
        }
        var target = new Folder(targetStr);
        if (!target.exists) {
            var parentOk = target.create();
            if (!parentOk) throw new Error("无法创建目标目录: " + targetStr);
        }
        var outputPath = targetStr + "/" + projectName + ".aep";
        originalPath = _assetExportOrigin(args, outputPath);

        if (!collectAssets) {
            var prior = new File(outputPath);
            if (prior.alias || target.alias) throw new Error("工程副本路径无效: " + outputPath);
            var previousLength = prior.exists ? prior.length : -1;
            var sourceFile;
            if (app.project.file) {
                _saveAssetOrigin(originalPath);
                sourceFile = new File(app.project.file.fsName);
                if (_assetProjectPathKey(sourceFile.fsName) === _assetProjectPathKey(outputPath)) throw new Error("导出目标不能是原工程");
                if (!sourceFile.exists || !(sourceFile.length > 0)) throw new Error("无法确认原工程已保存，已取消导出");
                if (!app.project.file.copy(outputPath)) throw new Error("工程副本复制到目标失败: " + outputPath);
            } else {
                // Save-As 会将当前工程绑定到该副本，目标复制成功后仍保留。
                var tmpDir = dataRoot.replace(/[\\\/]+$/, "") + "/temp";
                tempSavePath = tmpDir + "/_export_tmp_" + (new Date().getTime()) + ".aep";
                var tmpSaveFile = new File(tempSavePath);
                if (tmpSaveFile.exists || tmpSaveFile.alias) throw new Error("临时文件已存在: " + tempSavePath);
                app.beginSuppressDialogs();
                suppressStarted = true;
                app.project.save(tmpSaveFile);
                app.endSuppressDialogs(false);
                suppressStarted = false;
                tmpSaveFile = new File(tempSavePath);
                if (!tmpSaveFile.exists || tmpSaveFile.alias || !(tmpSaveFile.length > 0)) throw new Error("保存临时副本失败: " + tempSavePath);
                sourceFile = tmpSaveFile;
                if (!tmpSaveFile.copy(outputPath)) throw new Error("导出副本复制到目标失败: " + outputPath);
            }
            if (!_assetCopyMatches(sourceFile, new File(outputPath), previousLength)) throw new Error("工程副本复制到目标失败: " + outputPath);
            var aepPath0 = outputPath;
            return JSON.stringify({ status: "success", targetFolder: targetStr, aepPath: aepPath0, unredirected: [], tempSavePath: tempSavePath });
        }

        // 收集素材：save 副本 → open 副本 → 收集 → save 到目标（切回由 panel restoreProject 处理）
        if ($_exporting) {
            return JSON.stringify({ status: "error", message: "导出仍在进行中，请等待当前导出完成" });
        }
        $_exporting = true;
        setExporting = true;
        _emitProgress("正在保存临时副本…");
        _saveAssetOrigin(originalPath);
        var tempDir = args.tempDir || "";
        if (!tempDir || !_ensureUnderRoot(tempDir, dataRoot)) {
            throw new Error("临时目录未指定或不在数据目录下，拒绝执行");
        }
        var tempFolder = new Folder(tempDir);
        if (!tempFolder.exists) tempFolder.create();  // 防御性兜底（panel 侧 AEFS.mkdir 已建）
        var wholeName = args.tempName || ("_export_whole_" + (new Date().getTime()) + ".aep");
        if (!/^_export_whole_\d+(_[a-z0-9]+)?\.aep$/.test(wholeName)) throw new Error("临时文件名无效");
        tempPath = tempDir + "/" + wholeName;
        tempFile = new File(tempPath);
        if (tempFile.exists || tempFile.alias) throw new Error("临时文件已存在: " + tempPath);
        try { app.project.save(tempFile); }
        finally {
            tempSaved = !!app.project.file && _assetProjectPathKey(app.project.file.fsName) === _assetProjectPathKey(tempPath);
        }
        tempFile = new File(tempPath);
        if (!tempFile.exists || tempFile.alias || tempFile.length <= 0) throw new Error("保存临时副本失败: " + tempPath);
        tempSaved = true;

        _emitProgress("正在打开副本工程（大工程可能较慢）…");
        app.beginSuppressDialogs();
        suppressStarted = true;
        var tempProj = app.open(tempFile);
        if (!tempProj) throw new Error("打开临时副本失败");

        _emitProgress("正在收集素材…");
        var media = _collectAssetFiles(new Folder(targetStr + "/footage"), collectPsD, _assetLayeredSources());

        _emitProgress("正在保存…");
        // save 前记录旧文件状态（是否存在/大小/mtime）——save 在
        // beginSuppressDialogs 窗口内静默失败不抛异常（磁盘满/目标被杀软扫描或另一 AE
        // 实例锁定），只查 exists 拦不住「重复导出时命中上一轮残留旧 .aep」。核查判据
        // 见 _verifySavedAep（分档：本来没有→出现且非空；本来就有→mtime 变或大小变）
        var _aepTarget = new File(outputPath);
        var _preExists = false, _preLen = 0, _preMod = 0;
        try {
            _preExists = !!_aepTarget.exists;
            if (_preExists) { _preLen = _aepTarget.length; if (_aepTarget.modified) _preMod = _aepTarget.modified.getTime(); }
        } catch (_) {}
        app.project.save(_aepTarget);
        app.endSuppressDialogs(false);
        suppressStarted = false;

        // save 在 beginSuppressDialogs 窗口内静默失败不抛异常，旧代码 status
        // 硬编码 "success"（exists 只喂给 aepPath）→ 保存失败的空导出被面板当成功入索引。
        // 对齐 exportCompOrLayer 尾部形态（三姊妹语义一致）：核查判据决定 status，
        // 失败返回 error + message + 空 aepPath
        var _postAep = new File(outputPath);
        var ok = _verifySavedAep(_preExists, _preLen, _preMod, _postAep);
        return JSON.stringify({
            status: !ok ? "error" : media.incomplete ? "partial" : "success",
            targetFolder: targetStr,
            aepPath: ok ? outputPath : "",
            originalPath: originalPath,
            tempSaved: tempSaved,
            tempPath: tempPath,
            unredirected: media.unredirected,
            copyFailed: media.copyFailed,
            relinkFailed: media.relinkFailed,
            message: ok ? "" : "保存 .aep 失败"
        });
    } catch (e) {
        if (suppressStarted) { try { app.endSuppressDialogs(false); } catch (_) {} }
        return JSON.stringify({ status: "error", message: e.toString(), tempPath: tempPath, tempSavePath: tempSavePath, originalPath: originalPath, tempSaved: tempSaved });
    } finally {
        if (setExporting) $_exporting = false;
    }
}

// ── 合成/图层导出（reduceProject 非破坏副本 + collectFiles 自包含）──
// args: { compName, layerName(可选), targetFolder, tempName }
// 流程：save 副本到数据目录 temp/tempName → app.open(副本) → (图层则预合成) → reduceProject([目标合成]) → collectFiles(targetFolder) → 找 .aep 返回
// reduce 后工程只剩目标合成 + 其用到的素材，collectFiles 把素材复制进 targetFolder + .aep 也存进去 + 重写路径 → 自包含。
// 临时路径由 ES 侧在数据目录 temp 下生成，返回 tempPath 供面板事后清理
function exportCompOrLayer(args) {
    var suppressStarted = false;
    var tempFile;
    var originalPath = "", tempSaved = false;
    if ($_exporting) {
        return JSON.stringify({ status: "error", message: "导出仍在进行中，请等待当前导出完成" });
    }
    $_exporting = true;
    try {
        if (!args) args = {};
        var compName = args.compName || "";
        var layerName = args.layerName || "";
        var targetFolder = args.targetFolder || "";
        var tempName = args.tempName || ("_export_" + (new Date().getTime()) + ".aep");
        if (!compName || !targetFolder) throw new Error("compName/targetFolder 必填");
        var collectAssets = args.collectAssets !== false ? true : false;  // 默认收集素材
        var collectPsD = args.collectPsD ? true : false;  // PSD 分图层转 PNG（默认不转）

        // 路径白名单兜底：targetFolder/tempDir 必须在 dataRoot 下
        var dataRoot = args.dataRoot || "";
        if (!dataRoot || !_ensureUnderRoot(targetFolder, dataRoot, true)) {
            throw new Error("目标目录不在数据目录下，拒绝执行: " + targetFolder);
        }

        var aepName = _sanitizeFileName(args.outName || compName) + ".aep";
        var outputPath = targetFolder + "/" + aepName;
        originalPath = _assetExportOrigin(args, outputPath);
        // 1. 先保存原工程回原路径，再 save 副本到数据目录 temp（panel 传 tempDir）
        _emitProgress("正在保存临时副本…");
        _saveAssetOrigin(originalPath);
        var tempDir = args.tempDir || "";
        if (!tempDir || !_ensureUnderRoot(tempDir, dataRoot)) {
            throw new Error("临时目录未指定或不在数据目录下，拒绝执行");
        }
        var tempFolder = new Folder(tempDir);
        if (!tempFolder.exists) tempFolder.create();  // 防御性兜底（panel 侧 AEFS.mkdir 已建）
        if (!/^_export_\d+(_[a-z0-9]+)?\.aep$/.test(tempName)) throw new Error("临时文件名无效");
        var tempPath = tempDir + "/" + tempName;
        tempFile = new File(tempPath);
        if (tempFile.exists || tempFile.alias) throw new Error("临时文件已存在: " + tempPath);
        try { app.project.save(tempFile); }
        finally {
            tempSaved = !!app.project.file && _assetProjectPathKey(app.project.file.fsName) === _assetProjectPathKey(tempPath);
        }
        tempFile = new File(tempPath);
        if (!tempFile.exists || tempFile.alias || tempFile.length <= 0) throw new Error("保存临时副本失败: " + tempPath);
        tempSaved = true;

        // 2. 切到副本工程
        _emitProgress("正在打开副本工程（大工程可能较慢）…");
        app.beginSuppressDialogs();
        suppressStarted = true;
        var tempProj = app.open(tempFile);
        if (!tempProj) throw new Error("打开临时副本失败");

        // 3. 找目标合成
        // 优先按 Item.id 定位（稳定键）——按名查找在"工程里有两个同名合成"时会静默取到
        // 前一个（保存合成路径没有图层 id 兜底，导出件会整个错）。id 与图层 id 同理跨保存/重载
        // 不变；旧面板没传 compId（0）或引擎无 itemByID 时退回按名查找（原行为）。
        _emitProgress("正在定位目标合成…");
        var targetComp = null;
        var compIdArg = Number(args.compId);
        if (compIdArg > 0 && typeof app.project.itemByID === "function") {
            try {
                var _byId = app.project.itemByID(compIdArg);
                if (_byId instanceof CompItem) targetComp = _byId;
            } catch (_) { targetComp = null; }
        }
        if (!targetComp) {
            for (var i = 1; i <= app.project.numItems; i++) {
                var item = app.project.item(i);
                if (item instanceof CompItem && item.name === compName) { targetComp = item; break; }
            }
        }
        if (!targetComp) throw new Error("副本中找不到合成: " + compName + (compIdArg > 0 ? "（id=" + compIdArg + "）" : ""));

        // 4. 图层导出：预合成选中的图层（多个一起打包）
        // 寻址协议：面板直传选中图层「id」layerIds（assets_getActiveComp 的
        // selectedLayerIds）——id 是稳定键（Layer.id 官方口径："当项目保存到文件并稍后重新
        // 加载时，ID 的值保持不变"），而 index 是层叠位置：删/加/重排图层都会移位，面板读取
        // 与 host 在副本里执行之间隔着一整轮 save/open（还有确认框），期间用户动过图层就会
        // 张冠李戴。id 在副本里重新解析 → 取「当下」的 index 去 precompose。
        // 降级链：layerIds（稳定）→ layerIndices（位置键，仅旧 host/旧 AE 用）→
        // layerNames（同名层无法区分，只能整批；仅旧面板用）。
        // 图层名协议：面板侧传 JSON.stringify(图层名数组)——AE 图层名（PSD/AI 导入）可含逗号，
        // 逗号 join/split 必坏；json2.jsx 已最先加载，引擎有 JSON.parse。
        // 解析失败（旧版面板逗号串）退回逗号 split 兜底。
        var layerNames = args.layerNames || args.layerName || "";
        var layerIdxArg = args.layerIndices;
        var layerIdArg = args.layerIds;
        var isLayerExport = false;
        var indices = [];
        var _hasLayerByID = false;
        try { _hasLayerByID = (typeof app.project.layerByID === "function"); } catch (_) {}
        if (_hasLayerByID && layerIdArg && typeof layerIdArg.length === "number" && layerIdArg.length > 0) {
            _emitProgress("正在预合成图层…");
            isLayerExport = true;
            var _badIds = [];
            var _compId = targetComp.id;
            for (var li = 0; li < layerIdArg.length; li++) {
                var _lid = Number(layerIdArg[li]);
                var _ly = null;
                try { _ly = app.project.layerByID(_lid); } catch (_) { _ly = null; }
                var _inComp = false;
                try { _inComp = !!(_ly && _ly.containingComp && _ly.containingComp.id === _compId); } catch (_) {}
                if (_inComp) {
                    // 用解析当刻的 index（不是面板发来的位置）
                    if (!_arrContains(indices, _ly.index)) indices.push(_ly.index);
                } else { _badIds.push(String(layerIdArg[li])); }
            }
            // fail-closed：图层被删/被移出该合成即报错——绝不静默换层（导出错层比失败更糟）
            if (_badIds.length) {
                throw new Error("图层 id 在副本工程中找不到或不属于目标合成（导出期间图层被改动？）: " + _badIds.join(", "));
            }
        } else if (layerIdxArg && typeof layerIdxArg.length === "number" && layerIdxArg.length > 0) {
            _emitProgress("正在预合成图层…");
            isLayerExport = true;
            var _badIdx = [];
            for (var lj = 0; lj < layerIdxArg.length; lj++) {
                var _lv = Number(layerIdxArg[lj]);
                if (_lv >= 1 && _lv <= targetComp.numLayers && Math.floor(_lv) === _lv) {
                    if (!_arrContains(indices, _lv)) indices.push(_lv);
                } else { _badIdx.push(String(layerIdxArg[lj])); }
            }
            // fail-closed：面板索引取自同一 .aep 的副本，必在范围内；越界即状态异常，
            // 宁可报错也不静默换层（导出错层比导出失败更糟）
            if (_badIdx.length) throw new Error("图层索引超出范围（副本合成共 " + targetComp.numLayers + " 层）: " + _badIdx.join(", "));
        } else if (layerNames) {
            _emitProgress("正在预合成图层…");
            isLayerExport = true;
            var names;
            try { names = JSON.parse(layerNames); } catch (_) { names = layerNames.split(","); }
            var missing = [];
            for (var n = 0; n < names.length; n++) {
                var ln = names[n];
                var found = false;
                // 同名图层收集全部匹配索引（不再首个命中即 break）——AE 中
                // 复制图层同名极常见，旧逻辑把两个同名条目都解析到第一个匹配层，
                // precompose([i,i]) 重复索引报错或第二个图层静默漏出导出件。
                // 本分支降级为回退路径（面板已直传索引），仅名字可用时同名层只能整批。
                for (var j = 1; j <= targetComp.numLayers; j++) {
                    if (targetComp.layer(j).name === ln) { indices.push(targetComp.layer(j).index); found = true; }
                }
                if (!found) missing.push(ln);
            }
            // 去重：同名多次传入会重复收集同一批索引
            var _seen = {};
            var _uniq = [];
            for (var ui = 0; ui < indices.length; ui++) {
                if (!_seen[indices[ui]]) { _seen[indices[ui]] = 1; _uniq.push(indices[ui]); }
            }
            indices = _uniq;
            if (missing.length) throw new Error("副本中找不到图层: " + missing.join(", "));
        }
        if (isLayerExport) {
            if (!indices.length) throw new Error("未找到任何目标图层");
            var precompName = "_export_layers_" + (new Date().getTime());
            var precomp = targetComp.layers.precompose(indices, precompName);
            if (!precomp) throw new Error("图层预合成失败");
            targetComp = precomp;
        }

        // 5. reduceProject：保留目标合成，删未使用素材
        _emitProgress("正在精简工程素材…");
        var layered = collectAssets ? _assetLayeredSources() : {};
        var removed = app.project.reduceProject([targetComp]);

        // 5b.：图层导出件里的合成名改成素材条目名——内部名 _export_layers_<ts> 会随 .aep
        // 泄漏给用户（面板工程列表 / 导入回 AE 的合成名）。reduceProject 已移除源合成，条目名
        // 此刻无冲突（真重名时 AE 自行加后缀，响应 compName 回传实际生效名）。
        // 仅图层路径改名：保存合成时合成名是用户自己的，原样保留。
        if (isLayerExport) {
            try { targetComp.name = String(args.outName || compName); } catch (_) {}
        }

        // 6. 手工收集素材（可选）+ save 到目标目录
        //    AE 23.5 移除了 collectFiles，自己遍历 FootageItem 复制源文件并替换引用
        var media = { unredirected: [], copyFailed: [], relinkFailed: [], incomplete: false };
        if (collectAssets) {
            _emitProgress("正在收集素材…");
            var target = new Folder(targetFolder);
            if (!target.exists) {
                var parentOk = target.create();
                if (!parentOk) throw new Error("无法创建目标目录: " + targetFolder);
            }
            media = _collectAssetFiles(new Folder(targetFolder + "/footage"), collectPsD, layered);
        } else {
            _emitProgress("跳过素材收集…");
        }

        // 7. save .aep
        _emitProgress("正在保存…");
        // 输出文件名使用面板传入的条目名，定位合成使用原始名。
        // save 前记录旧文件状态（同 exportWholeProject，判据见 _verifySavedAep）——
        // 重复导出时 save 静默失败会让旧残留 .aep 被报 success
        var _aepTarget = new File(outputPath);
        var _preExists = false, _preLen = 0, _preMod = 0;
        try {
            _preExists = !!_aepTarget.exists;
            if (_preExists) { _preLen = _aepTarget.length; if (_aepTarget.modified) _preMod = _aepTarget.modified.getTime(); }
        } catch (_) {}
        app.project.save(_aepTarget);

        app.endSuppressDialogs(false);
        suppressStarted = false;

        // 分档核查（同 exportWholeProject 尾部形态）
        var _postAep = new File(outputPath);
        var ok = _verifySavedAep(_preExists, _preLen, _preMod, _postAep);
        return JSON.stringify({
            status: !ok ? "error" : media.incomplete ? "partial" : "success",
            targetFolder: targetFolder,
            compName: targetComp.name,   // 导出件里的实际合成名（图层路径 = 条目名）
            aepPath: ok ? outputPath : "",
            originalPath: originalPath,
            tempSaved: tempSaved,
            tempPath: tempPath,
            removedItems: removed,
            aepSize: ok ? _postAep.length : 0,
            unredirected: media.unredirected,
            copyFailed: media.copyFailed,
            relinkFailed: media.relinkFailed,
            message: ok ? "" : "保存 .aep 失败"
        });
    } catch (e) {
        // 只关 suppress，不主动 app.open 回切——回切统一交给 panel 的 restoreProject。
        // 否则失败路径原工程会被 open 两次（jsx 一次 + panel catch 一次），大工程重复加载明显卡顿。
        // 原 panel 那次 restore 不能省（jsx 在 suppressStarted=false 时本就不 restore），故这里去掉 jsx 这次，
        // 成功/失败路径都只 open 一次。原工程导出前已 save，panel 收到 error 到调 restore 期间 _busy 锁住用户操作。
        if (suppressStarted) {
            try { app.endSuppressDialogs(false); } catch (_) {}
        }
        // 失败保留副本与路径，供恢复工程使用。
        return JSON.stringify({ status: "error", message: e.toString(), tempPath: typeof tempPath !== "undefined" ? tempPath : "", originalPath: originalPath, tempSaved: tempSaved });
    } finally {
        $_exporting = false;
    }
}

// ── 回切原工程（导出后恢复用户工程）──
// args: { originalPath: "C:/work/my.aep" }
function restoreProject(args) {
    var suppressStarted = false;
    // 防 panel 超时后排队的 restoreProject：若 exportCompOrLayer 仍在跑，此刻用户可能已手动切工程
    // 并做了未保存工作，自动 app.open 经 suppressDialogs 会静默丢弃。拒绝执行，让 panel 提示手动打开。
    if ($_exporting) {
        return JSON.stringify({ status: "error", message: "导出仍在进行中，已跳过自动回切——请在导出完成后手动打开原工程" });
    }
    try {
        if (!args) args = {};
        var origStr = args.originalPath || "";
        if (!origStr) throw new Error("originalPath 必填");
        var origFile = new File(origStr);
        if (!origFile.exists) throw new Error("原工程不存在: " + origStr);
        if (args.expectedExportPath !== undefined) {
            var current = app.project.file ? app.project.file.fsName : "";
            if (!current || _assetProjectPathKey(current) !== _assetProjectPathKey(args.expectedExportPath) ||
                _assetProjectPathKey(current) === _assetProjectPathKey(origStr) || app.project.dirty !== false) {
                throw new Error("当前工程已变化或存在未保存的修改，无法回切");
            }
        }
        app.beginSuppressDialogs();
        suppressStarted = true;
        var restored = app.open(origFile);
        app.endSuppressDialogs(false);
        suppressStarted = false;
        if (!restored || !app.project.file || _assetProjectPathKey(app.project.file.fsName) !== _assetProjectPathKey(origStr)) {
            throw new Error("回切失败");
        }
        return JSON.stringify({ status: "success", originalPath: origStr, message: "" });
    } catch (e) {
        if (suppressStarted) { try { app.endSuppressDialogs(false); } catch (_) {} }
        var active = "", dirty = null;
        try { active = app.project.file ? String(app.project.file.fsName) : ""; dirty = app.project.dirty; } catch (_) {}
        return JSON.stringify({ status: "error", message: e.toString(), originalPath: origStr || "", currentPath: active, dirty: dirty });
    }
}

// ── 获取当前活动/选中的合成 + 选中图层（不弹列表，直接读 activeItem/selection）──
// 注意：函数名不能叫 getActiveComp——aeTools.jsx 有同名函数，会被覆盖
function assets_getActiveComp(args) {
    try {
        if (!args) args = {};
        // 优先用时间轴中打开的合成
        var activeItem = app.project.activeItem;
        if (activeItem && activeItem instanceof CompItem) {
            var selLayers = [];
            var selLayerIndices = [];
            var selLayerIds = [];
            try {
                var sl = activeItem.selectedLayers || [];
                for (var k = 0; k < sl.length; k++) {
                    selLayers.push(sl[k].name);
                    selLayerIndices.push(sl[k].index);
                    // 稳定键——index 是层叠位置（删/加/重排图层会移位），id 跨保存/重载不变
                    // （Layer.id 官方口径："当项目保存到文件并稍后重新加载时，ID 的值保持不变"）。
                    // id 读取单独 try：某层取不到 id（旧 AE）时该位记 0，不让异常截断
                    // names/indices 造成三数组错位（错位会让面板把选中层数看少 → 少导出层）。
                    // 面板按"长度一致 + 全为正整数"守卫整批丢弃 ids → 自动退回索引路径。
                    var _lid = 0;
                    try { _lid = sl[k].id; } catch (_) { _lid = 0; }
                    if (!(_lid > 0)) _lid = 0;
                    selLayerIds.push(_lid);
                }
            } catch (_) {}
            // 不再清理合成名控制字符——导出链路（exportCompOrLayer）按名全等匹配，
            // 清理后「A\nB」变「AB」，与副本工程里的原名必然失配、误报「副本中找不到合成」；
            // 返回走 JSON.stringify（控制字符自动转义）、入参走 JSON 参数通道保真，直接用原名
            //（对齐下方 Project 面板 selection 路径直接取 comps[0].name 的做法）
            var compName = String(activeItem.name);
            // 合成 id（稳定键）——同名合成并存时按名查找会取错那个（导出件整个错）
            var compId = 0;
            try { compId = activeItem.id; } catch (_) { compId = 0; }
            if (!(compId > 0)) compId = 0;
            return JSON.stringify({
                status: "success",
                compName: compName,
                compId: compId,
                width: activeItem.width,
                height: activeItem.height,
                selectedLayers: selLayers,
                // 选中图层索引（与 selectedLayers 同序同快照）——面板按索引寻址，
                // 同名图层不再被整批带走
                selectedLayerIndices: selLayerIndices,
                // 选中图层 id（稳定键，首选）；面板与 host 之间隔着 save/open 与确认框，
                // 位置键（index）在期间被用户改动图层就会错位
                selectedLayerIds: selLayerIds
            });
        }
        // 其次用 Project 面板选中的合成
        var sel = app.project.selection || [];
        var comps = [];
        for (var i = 0; i < sel.length; i++) {
            if (sel[i] instanceof CompItem) comps.push(sel[i]);
        }
        if (comps.length === 1) {
            var compId1 = 0;
            try { compId1 = comps[0].id; } catch (_) { compId1 = 0; }
            if (!(compId1 > 0)) compId1 = 0;
            return JSON.stringify({
                status: "success",
                compName: comps[0].name,
                compId: compId1,
                width: comps[0].width,
                height: comps[0].height,
                selectedLayers: [],
                selectedLayerIndices: [],
                selectedLayerIds: []
            });
        }
        if (comps.length > 1) {
            return JSON.stringify({ status: "error", message: "项目面板选中了 " + comps.length + " 个合成：请只选中要保存的那一个" });
        }
        // 选中项不是合成时给出具体原因——旧文案一律"未找到合成，请在时间轴中打开或选中一个合成"，
        // 用户实测在项目面板选中的是文件夹，被告知去时间轴打开合成，与实际操作对不上。
        if (sel.length) {
            var selNames = [];
            var _cap = sel.length > 3 ? 3 : sel.length;
            for (var si = 0; si < _cap; si++) { if (sel[si] && sel[si].name) selNames.push(String(sel[si].name)); }
            var _selDesc = selNames.join("、") + (sel.length > 3 ? " 等 " + sel.length + " 项" : "");
            return JSON.stringify({
                status: "error",
                message: "项目面板选中的不是合成（" + _selDesc + "）：请选中要保存的合成，或在时间轴中打开它"
            });
        }
        return JSON.stringify({ status: "error", message: "请在项目面板选中要保存的合成（或在时间轴中打开一个合成）" });
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() });
    }
}

// ── 列当前工程合成（供 UI 选目标）──
function listProjectComps(args) {
    try {
        if (!args) args = {};
        var comps = [];
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem) {
                comps.push({ name: item.name, width: item.width, height: item.height, duration: item.duration, numLayers: item.numLayers });
            }
        }
        return JSON.stringify({ status: "success", compositions: comps });
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() });
    }
}

// ── 列某合成的图层（供 UI 选目标图层）──
function listCompLayers(args) {
    try {
        if (!args) args = {};
        var compName = args.compName || "";
        var comp = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === compName) { comp = item; break; }
        }
        if (!comp) throw new Error("找不到合成: " + compName);
        var layers = [];
        for (var j = 1; j <= comp.numLayers; j++) {
            var l = comp.layer(j);
            layers.push({ index: j, name: l.name, typeName: l.typeName || "" });
        }
        return JSON.stringify({ status: "success", layers: layers });
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() });
    }
}
