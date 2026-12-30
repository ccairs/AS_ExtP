// 扩展数据目录解析 — 统一管理 skill/memory/ae-tools 的数据路径
(function (global) {

  var _userDataDir = '';

  /**
   * 异步初始化数据目录。优先走 getSystemPath("userData")（shim 支持），
   * 兜底 ExtendScript $.getenv("APPDATA")。
   */
  function initDataDir() {
    return new Promise(function (resolve) {
      if (_userDataDir) {
        console.log('[DataDir] initDataDir 已缓存: ' + _userDataDir);
        return resolve(_userDataDir);
      }
      // ① 尝试同步 getSystemPath
      try {
        if (typeof CSInterface !== 'undefined') {
          var cs = new CSInterface();
          if (typeof cs.getSystemPath === 'function') {
            var raw = cs.getSystemPath('userData');
            console.log('[DataDir] getSystemPath raw: ' + (raw || '(empty)'));
            if (raw) {
              // getSystemPath 可能返回 file:/// URL 格式，需要清洗
              // CEP 10 实测可能返回 file:///C|/... 或 file:///C:/... 或纯路径；
              // 域环境 %APPDATA% 重定向时是 UNC：file://server/share/...（或 file:////server/...）
              var p = String(raw).trim();
              if (/^file:/i.test(p)) {
                var afterFile = p.replace(/^file:\/+/i, '');
                // 非盘符 = UNC file URL（host 段即 server）：还原 UNC 双反斜杠前缀，
                // 否则 file://server/share 会被剥成相对路径 server/share（数据根静默失效）
                p = /^[A-Za-z][:\|][\\\/]/.test(afterFile) ? afterFile : '\\\\' + afterFile;
              }
              p = decodeURIComponent(p);                          // 解码 %20 %2F 等
              p = p.replace(/\|/g, ':');                          // CEP 的 C| → C:
              p = p.replace(/\//g, '\\');                         // 最终统一反斜杠
              // 压缩重复反斜杠但保留 UNC 前缀的恰好两个（原 /\\+/→\ 会把 \\server 压成 \server）
              p = /^\\\\/.test(p) ? '\\\\' + p.replace(/^\\+/, '').replace(/\\+/g, '\\')
                                  : p.replace(/\\+/g, '\\');
              _userDataDir = p.replace(/\\+$/, '') + '\\Adobe\\CEP\\extensions\\AS_ExtP';
              if (global.AEFS && AEFS.setDefaultUncRoot) AEFS.setDefaultUncRoot(_userDataDir);
              console.log('[DataDir] initDataDir cleaned: ' + _userDataDir);
              return resolve(_userDataDir);
            }
          }
        }
      } catch (_) {}
      // ② 兜底 ExtendScript
      console.warn('[DataDir] getSystemPath 失败/返回空，走 ExtendScript 兜底');
      try {
        if (typeof CSInterface !== 'undefined') {
          // evalScript 回调丢失时（AE 被长任务占用/通信异常）Promise 永不 settle，
          // 整个启动链会永久挂起（main.js 卡在 32% 进度，只能重启面板）。
          // 加 10s 兜底超时（对齐 aefs 各 ES 回退 5-15s 超时惯例）：超时后走与
          // 「evalScript 返回空」一致的失败分支（dataDir 为空，上层按降级链继续启动）。
          var settled = false;
          var esTimeout = setTimeout(function () {
            if (settled) return;
            settled = true;
            console.warn('[DataDir] ExtendScript APPDATA 超时 (10s)，按返回空处理');
            resolve(_userDataDir);
          }, 10000);
          new CSInterface().evalScript('$.getenv("APPDATA")', function (result) {
            if (settled) return;  // 超时已先行 settle，丢弃迟到回调
            settled = true;
            clearTimeout(esTimeout);
            if (result && typeof result === 'string') {
              var rp = result.replace(/\//g, '\\');
              // 保留 UNC 前缀双反斜杠（\\server\share）——原 /\\+/→\ 压缩会剥掉一个，
              // 域重定向下数据根被解析成本地盘根相对路径，全链路静默失效
              rp = /^\\\\/.test(rp) ? '\\\\' + rp.replace(/^\\+/, '').replace(/\\+/g, '\\')
                                    : rp.replace(/\\+/g, '\\');
              _userDataDir = rp.replace(/\\+$/, '') + '\\Adobe\\CEP\\extensions\\AS_ExtP';
              if (global.AEFS && AEFS.setDefaultUncRoot) AEFS.setDefaultUncRoot(_userDataDir);
              console.log('[DataDir] ExtendScript APPDATA: ' + _userDataDir);
            } else {
              console.warn('[DataDir] ExtendScript APPDATA 返回空');
            }
            resolve(_userDataDir);
          });
        } else {
          console.warn('[DataDir] CSInterface 不可用，dataDir 为空');
          resolve('');
        }
      } catch (_) {
        console.warn('[DataDir] ExtendScript 兜底也炸了');
        resolve('');
      }
    });
  }

  function _getUserDataDir() {
    return _userDataDir;
  }

  // ── 数据根 UNC 白名单（单点真相源）─────────────
  // 企业域环境 %APPDATA% 重定向到文件服务器时数据根为 UNC（\\server\share\...）；
  // aefs._checkPath 只认盘符 → 记忆/技能/素材索引/会话缓存全链路静默失效。
  // 每次解析出「实际生效数据根」时把允许根登记给 AEFS（AEFS.setAllowedUncRoot，
  // 本文件是面板侧唯一写入方）；盘符/空值登记为空串 = 清空白名单（fail-closed）。
  // 自定义路径登记「用户配置根」而非 wrapped 子目录：main.js 保存前会对原始输入调
  // isDataDirSafe(rawSetting)，若只登记 wrapped，原始配置根会被误判成危险路径；实际
  // 数据都落在 wrapped（\\server\share\Data\AS_ExtP）内，仍是最小放行面。
  // \\?\UNC\ 扩展前缀不登记（fail-closed）：实测 Node fs.realpathSync 拒绝该前缀
  //（EISDIR/lstat 'UNC'，仅 .native 可用），bridge symlink 复核链依赖 realpathSync；
  // 普通 UNC 无需写盘前转换（Node fs 实测读写删均通，cep.fs 也吃 \\server\share）。
  function _normUncRoot(dir) {
    if (!dir || typeof dir !== 'string') return '';
    var s = dir.trim();
    if (/^[\\\/]{2}\?/.test(s)) return '';   // \\?\ / //?/ 扩展前缀：fail-closed
    if (!/^[\\\/]{2}[^\\\/]/.test(s)) return '';
    var win = s.replace(/\//g, '\\');
    // 压缩重复反斜杠但保留 UNC 前缀的恰好两个（/\\+/→\ 会剥掉一个，根形态被破坏）
    win = /^\\\\/.test(win) ? '\\\\' + win.replace(/^\\+/, '').replace(/\\+/g, '\\')
                            : win.replace(/\\+/g, '\\');
    win = win.replace(/\\+$/, '');
    var segs = win.replace(/^\\+/, '').split('\\').filter(function (x) { return !!x; });
    if (segs.length < 2) return '';
    return win;
  }

  function _registerAllowedUncRoot(dir) {
    var norm = _normUncRoot(dir);
    try {
      if (typeof AEFS !== 'undefined' && typeof AEFS.setAllowedUncRoot === 'function') {
        AEFS.setAllowedUncRoot(norm);   // 空串 = 清空白名单
      }
    } catch (_) {}
    return norm;
  }

  // 当前登记的允许根（AEFS 侧规范化形态；无/未登记 → ''，fail-closed）
  function getAllowedUncRoot() {
    try {
      if (typeof AEFS !== 'undefined' && typeof AEFS.getAllowedUncRoot === 'function') {
        return AEFS.getAllowedUncRoot() || '';
      }
    } catch (_) {}
    return '';
  }

  // Bridge 只在内存中登记活动根，重连时强制重发。只有当前登记得到确认才返回 true。
  // 启动时读取网络数据之前须等待此同步，避免 Bridge 先拒绝数据目录下的读取。
  var _bridgeSyncedDir = '';
  var _bridgeSyncPending = null;
  function _syncDataDirToBridge(dir, force) {
    if (!dir || typeof fetch !== 'function') return Promise.resolve(false);
    var normalized = String(dir).replace(/\//g, '\\').replace(/\\+$/, '');
    var key = normalized.toLowerCase();
    if (!force && _bridgeSyncedDir === key) return Promise.resolve(true);
    var previous = _bridgeSyncPending;
    if (!force && previous && previous.key === key) return previous.promise;
    // 服务端收到请求即切换目录。串行发送，等待期间被替换的目录无需提交。
    var pending = { key: key };
    _bridgeSyncPending = pending;
    _bridgeSyncedDir = '';
    var markSyncFailed = function (why) {
      if (_bridgeSyncPending === pending) console.warn('[DataDir] 同步数据根到 Bridge 失败（' + why + '）: ' + normalized);
      return false;
    };
    pending.promise = (async function () {
      var timer;
      try {
        if (previous) await previous.promise;
        if (_bridgeSyncPending !== pending) return false;
        var url = (global.Bridge && typeof global.Bridge.getBridgeUrl === 'function')
          ? global.Bridge.getBridgeUrl() : 'http://127.0.0.1:9877';
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        var timeout = new Promise(function (resolve) {
          timer = setTimeout(function () {
            resolve(null);
            if (ctrl) ctrl.abort();
          }, 4000);
        });
        var res = await Promise.race([fetch(url + '/api/set-data-dir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataDir: normalized }),
          signal: ctrl ? ctrl.signal : undefined
        }), timeout]);
        if (_bridgeSyncPending !== pending) return false;
        if (!res || !res.ok) return markSyncFailed(res ? 'HTTP ' + (res.status || '?') : '超时');
        _bridgeSyncedDir = key;
        return true;
      } catch (e) {
        return markSyncFailed((e && e.message) || '网络异常');
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (_bridgeSyncPending === pending) _bridgeSyncPending = null;
      }
    })();
    return pending.promise;
  }

  // Bridge 恢复/重连后强制重同步当前实际数据根（忽略同值去重）。主面板在
  // 心跳检测到 offline→online 与自愈重启/断线页重连成功处各调用一次。
  function resyncDataDirToBridge() {
    var dir = '';
    try { dir = (getDataDir() || {}).dir || ''; } catch (_) {}
    if (!dir) dir = _getUserDataDir();
    return _syncDataDirToBridge(dir, true);
  }

  function _probeWrite(dir, prefix, otherDir) {
    var nonce = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
    var name = '\\temp\\' + prefix + nonce + '.tmp';
    var opts = { probe: true };
    if (otherDir) opts.peer = otherDir.replace(/\\+$/, '') + name;
    try { return AEFS.writeFileSync(dir.replace(/\\+$/, '') + name, nonce, opts) === true; }
    catch (_) { return false; }
  }

  // 启动时可沿用存在但暂不能排他探测的目录。迁移目标必须实际写入成功。
  function _probeUnverified(dir) {
    try {
      var bridge = global.Bridge;
      var unavailable = !bridge || !bridge.isAvailable || !bridge.isAvailable() ||
        (bridge.isSyncSafe && !bridge.isSyncSafe());
      var rejection = !unavailable && bridge.getLastSyncRejection && bridge.getLastSyncRejection();
      var unsupported = rejection && rejection.method === 'write' && rejection.status === 400;
      return !!((unavailable || unsupported || /^\\\\/.test(dir)) && AEFS.existsSync && AEFS.existsSync(dir));
    } catch (_) { return false; }
  }

  // 每次同步 401 都有独立记录。未经过 Bridge 的调用不能沿用上一次的失败。
  function _syncAuthFailure() {
    var bridge = global.Bridge;
    var failure = bridge && bridge.getLastSyncUnauthorized && bridge.getLastSyncUnauthorized();
    return failure && failure.status === 401 ? failure : null;
  }

  function _checkWritable(dir, startup) {
    if (!dir || typeof AEFS === 'undefined' || !AEFS.isDataDirSafe || !AEFS.isDataDirSafe(dir)) return false;
    var before = _syncAuthFailure();
    if (_probeWrite(dir, '_rw_test_')) return true;
    var failure = _syncAuthFailure();
    if (failure && failure !== before) return false;
    return !!startup && _probeUnverified(dir);
  }

  /**
   * 启动时由 Bridge 独占创建并校验探测文件，检查当前数据目录能否读写。
   * @returns {{ok:boolean, reason:string, unverified?:boolean}}
   */
  function probeDataRoot(dir) {
    dir = String(dir == null ? '' : dir).replace(/\//g, '\\').replace(/\\+$/, '');
    if (!dir) return { ok: false, reason: AEI18n.t('数据根为空') };
    if (typeof AEFS === 'undefined' || typeof AEFS.writeFileSync !== 'function') {
      return { ok: false, reason: AEI18n.t('数据层缺少写入能力') };
    }
    if (_probeWrite(dir, '_probe_write_')) return { ok: true, reason: '' };
    var why = '';
    try { if (typeof AEFS.lastError === 'function') why = String(AEFS.lastError() || ''); } catch (_) {}
    if (_probeUnverified(dir)) return { ok: false, unverified: true, reason: why };
    return { ok: false, reason: why || AEI18n.t('数据根不可写（路径字符/权限/磁盘）') };
  }

  /**
   * 获取数据根目录
   * @param {string} userSetting - 用户在全局设置填的路径，空字符串表示未设置
   * @returns {{ dir: string, fallback: boolean, uncRoot: string }}
   *   uncRoot = 当前登记的 UNC 白名单根（AEFS 规范化形态；盘符数据根为 ''）
   */
  function resolveDataDir(userSetting, opts) {
    var preview = !!(opts && opts.preview);
    var def = _getUserDataDir();
    var result;
    if (!userSetting || !userSetting.trim()) {
      if (!preview) _registerAllowedUncRoot(def);
      result = { dir: def, fallback: false };
    } else {
      var custom = userSetting.trim().replace(/\//g, '\\');
      // 预检不改当前访问范围，网络目标由迁移调用方临时登记。
      if (!preview) _registerAllowedUncRoot(custom);
      // 数据层自校验（对齐删类最严标准）：危险路径直接回退默认，不依赖 UI 拦截。
      // 防 localStorage 篡改 dataDirSetting 成系统目录后，模块 getDataDir() 仍返回安全默认值。
      if (typeof AEFS !== 'undefined' && typeof AEFS.isDataDirSafe === 'function' && !AEFS.isDataDirSafe(custom)) {
        console.warn('[DataDir] resolveDataDir 拒危险/浅层路径，回退默认: ' + custom);
        if (!preview) _registerAllowedUncRoot(def);
        result = { dir: def, fallback: true };
      } else {
        // 预览只计算目标路径。确认迁移后再创建目录并测试写入。
        var wrapped = custom.replace(/\\+$/, '') + '\\AS_ExtP';
        var before = _syncAuthFailure();
        if (preview || _checkWritable(wrapped, true)) {
          result = { dir: wrapped, fallback: false };
        } else {
          if (!preview) _registerAllowedUncRoot(def);
          result = { dir: def, fallback: true };
          var failure = _syncAuthFailure();
          if (failure && failure !== before) result.unauthorized = true;
        }
      }
    }
    result.uncRoot = getAllowedUncRoot();
    // 实际生效数据根通知 bridge（UNC 白名单随该同步更新；盘符=清空白名单）
    if (!preview && !result.unauthorized) _syncDataDirToBridge(result.dir);
    return result;
  }

  /**
   * 获取当前数据根目录（自动读取全局设置）
   * 模块统一调这个，不用自己传参数
   */
  var _cached = null;

  function getDataDir() {
    var setting = '';
    try {
      if (global.AE_LLM && typeof global.AE_LLM.dataDirSetting === 'string') {
        setting = global.AE_LLM.dataDirSetting;
      }
    } catch (_) {}
    // 缓存键含 _userDataDir 快照：initDataDir 完成前的早期调用（userTable 等模块
    // 装载期 fire-and-forget _load）会把 {dir:''} 写入缓存，若只比 setting 则
    // initDataDir 填充后缓存仍恒命中（''===setting ''），所有后续模块拿到空目录
    if (_cached && _cached.input === setting && _cached.base === _userDataDir) return _cached.result;
    var result = resolveDataDir(setting);
    _cached = { input: setting, base: _userDataDir, result: result };
    return result;
  }

  // 迁移提交使用已验证的目标，避免再次探测时回退到不同目录。
  function syncDataDirSetting(newSetting, verifiedDir, startup) {
    var setting = newSetting || '';
    if (verifiedDir) {
      var target = resolveDataDir(setting, { preview: true });
      if (target.fallback || classifyDataDirMove(target.dir, verifiedDir).kind !== 'same') return false;
    }
    try { global.AE_LLM.dataDirSetting = setting; } catch (_) {}
    _cached = null;
    if (verifiedDir) {
      _registerAllowedUncRoot(setting || verifiedDir);
      _cached = { input: setting, base: _userDataDir,
        result: { dir: verifiedDir, fallback: false, uncRoot: getAllowedUncRoot() } };
      _syncDataDirToBridge(verifiedDir, true);
      return true;
    }
    var r = getDataDir();
    // 探测被拒时保留宿主原指针，等启动调用方完成刷新再重新解析目录。
    if (r.unauthorized) {
      if (startup) startup.unauthorized = true;
      return false;
    }
    var before = _syncAuthFailure();
    var ok = !!r.dir && writeDataDirPointer(r.dir, null, startup);
    if (startup) {
      var failure = _syncAuthFailure();
      startup.unauthorized = !ok && !!failure && failure !== before;
    }
    return ok;
  }

  function readDataDirPointer() {
    try {
      var saved = AEFS.readFileSync(_getUserDataDir() + '\\data-dir.txt', { quietNotFound: true });
      return typeof saved === 'string' ? saved.trim() : '';
    } catch (_) { return ''; }
  }

  function verifyDataDirPointer(dir, guard) {
    return !!dir && writeDataDirPointer(dir, guard) && readDataDirPointer() === dir;
  }

  function _atomicWriteAefs(filePath, content, options) {
    return AEFS.writeFileSync(filePath, content, Object.assign({ atomic: true }, options)) === true;
  }

  // ── 数据目录相对路径 ────────────────────────────
  // 约定（本仓既有惯例，见 chatDocParse 的 temp\agent\…、背景叠加图设置项）：
  // 落在数据根**内**的文件路径按「数据根相对」持久化——换目录后仍指向新根；
  // 数据根**外**的路径（用户自己的文件）保持绝对原样（换目录与它无关）。
  // 读侧统一用 fromDataRelPath 还原成绝对再进 AEFS/file://（两处都不吃相对路径）。
  // 单一实现源：nodegenStore 与 ComfyUI 结果注入等都调这里。
  // 注：本块刻意放在「迁移收尾」小节**之前**——那边的注释与其函数是一体的，
  // 不要插到中间（有源码级断言按「函数前 1200 字符内含范围注释」钉住）。
  function _isAbsFsPath(p) {
    return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p) || /^\/\//.test(p);
  }
  function _normSlashPath(p) {
    return String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  }
  /** 绝对路径 → 数据根相对路径（根内才转；根外/已是相对/非字符串一律原样） */
  function toDataRelPath(root, p) {
    if (!p || typeof p !== 'string') return p;
    if (!root) return p;
    if (!_isAbsFsPath(p)) return p;
    var r = _normSlashPath(root);
    if (!r) return p;
    var s = _normSlashPath(p);
    // 切片后小写比较（与 _rebaseStrUnderRoot 同法：避免少数 Unicode 大小写折叠改变长度）
    if (s.length > r.length && s.charAt(r.length) === '/' && s.slice(0, r.length).toLowerCase() === r.toLowerCase()) {
      return s.slice(r.length + 1);   // 根内 → 相对（正斜杠，JSON 里无需转义）
    }
    return p;                          // 根外 → 原样
  }
  /** 数据根相对路径 → 绝对路径（已是绝对/UNC/非字符串一律原样；无根可用时原样返回） */
  function fromDataRelPath(root, p) {
    if (!p || typeof p !== 'string') return p;
    if (_isAbsFsPath(p)) return p;
    if (!root) return p;
    var r = _normSlashPath(root);
    if (!r) return p;
    return r + '/' + String(p).replace(/\\/g, '/').replace(/^\/+/, '');
  }
  /** 便捷包装：用当前生效数据根（AEShared.getDataDir()） */
  function toDataRel(p) {
    var d = getDataDir();
    return toDataRelPath(d && d.dir, p);
  }
  function fromDataRel(p) {
    var d = getDataDir();
    return fromDataRelPath(d && d.dir, p);
  }

  async function _indexDigest(text) {
    var bytes = await global.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  // ---- 迁移收尾：库索引里的绝对路径重写 ----
  // 数据目录迁移是「整份复制」，而库索引（<数据目录>\assets\<库>\index.json 这类文件）里
  // 存的是**绝对路径**：复制过来的索引仍指向旧根 → 面板在新根启动时，磁盘扫描会把新根下的
  // 同名文件当成「未登记」另起一行 → 换一次目录条目就翻一倍（真机实测：预设 92 → 184，
  // 往返多轮 276；工程素材 28 → 56）。
  // 修法：迁移收尾把复制过来的索引里**所有以旧根开头的字符串**改写成新根——同一份数据换了
  // 位置，路径跟着换，扫描自然「已登记、跳过」，不产生重复行。归档条目（路径在 ___archive__
  // 下）也是索引里的字符串，一并重写（否则换目录后归档面板显示丢失）。
  // 范围：只改 <新根>\assets\<库>\ 直接下层的 .json（库索引/清单：index.json/refs.json/
  // .folders.json…），不递归进素材载荷——工程包/<名>/ 里的 .json 是用户数据，不碰。
  // 不改旧根里的任何文件（旧根整份保留，用户自行删除）。
  function _rebaseStrUnderRoot(s, oldFwd, newFwd) {
    if (typeof s !== 'string' || !s) return null;
    var fwd = s.replace(/\\/g, '/');
    var n = oldFwd.length;
    // 按长度切片后再小写比较（而不是整串 toLowerCase 再 indexOf、再按前缀长度切片）：
    // 少数 Unicode 字符的大小写折叠会改变长度（如 İ），整串折叠后按前缀长度切片会错位；
    // 切片再折叠最坏只是「配不上」（安全侧），且输出的大小写原样保留。
    if (fwd.length < n || fwd.slice(0, n).toLowerCase() !== oldFwd) return null;
    var rest = fwd.slice(n);
    // 前缀必须是完整路径段：...\data 不得匹配 ...\data2\...
    if (rest && rest.charAt(0) !== '/') return null;
    var out = newFwd + rest;
    // 保留原书写风格（索引里两种分隔符都可能出现）
    if (s.indexOf('\\') >= 0 && s.indexOf('/') < 0) out = out.replace(/\//g, '\\');
    return out;
  }

  function rebaseLibraryIndexPaths(oldDir, newDir, stage, expectedIndexes) {
    if (typeof AEFS === 'undefined'
        || typeof AEFS.readFileSync !== 'function' || typeof AEFS.writeFileSync !== 'function'
        || typeof AEFS.listDirsResult !== 'function' || typeof AEFS.listFilesResult !== 'function') {
      console.warn('[DataDir] 库索引路径重写跳过：数据层缺少同步读写/枚举能力');
      return Promise.resolve({ ok: true, files: 0, rewritten: 0, skipped: 'no-io' });
    }
    // 两个根都先归一（分隔符统一 + 去尾斜杠）再拼路径：调用方可能给的是
    // `D:\new\data\`（尾斜杠）或 `D:/new/data`（正斜杠），直接拼 `newDir + '\assets'`
    // 会拼出重复分隔符（`data\\assets`）。导出函数自己做归一，不依赖调用方。
    var oldFwd = String(oldDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    var newFwd = String(newDir).replace(/\\/g, '/').replace(/\/+$/, '');
    var assetsDir = (stage || newFwd).replace(/\//g, '\\') + '\\assets';
    return AEFS.listDirsResult(assetsDir).then(function (dr) {
      // 三态口径（与全仓读盘纪律一致）：只有 NOT_FOUND 才算「真没有库」；
      // 通道故障/被拒**不得折叠成空**——否则重写会静默不发生（索引停在旧根 → 又翻倍），
      // 而回执还报成功。这类失败进 failed 列表，由上层如实 warn（与写盘失败同口径）。
      if (!dr || dr.ok !== true) {
        var code = (dr && dr.error && dr.error.code) ? dr.error.code : 'unknown';
        if (code === 'NOT_FOUND') return { ok: true, files: 0, rewritten: 0, note: 'no-libs' };
        console.warn('[DataDir] 库索引路径重读跳过：<新根>\\assets 清单读取失败 (' + code + ')');
        return { ok: false, files: 0, rewritten: 0, failed: [AEI18n.t('<assets 清单读取失败: {code}>', { code: code })] };
      }
      var libs = Array.isArray(dr.data) ? dr.data : [];
      if (!libs.length) return { ok: true, files: 0, rewritten: 0 };
      var enumFailed = [];
      return Promise.all(libs.map(function (lib) {
        var libDir = assetsDir + '\\' + lib;
        return AEFS.listFilesResult(libDir).then(function (fr) {
          if (!fr || fr.ok !== true) {
            var c = (fr && fr.error && fr.error.code) ? fr.error.code : 'unknown';
            if (c !== 'NOT_FOUND') { enumFailed.push(lib + '/ (清单读取失败: ' + c + ')'); console.warn('[DataDir] 库索引路径重写：' + lib + ' 清单读取失败 (' + c + ')'); }
            return [];
          }
          var names = Array.isArray(fr.data) ? fr.data : [];
          return names.filter(function (fn) {
            return /\.json$/i.test(fn) && fn.toLowerCase().indexOf('.corrupt.bak') < 0;
          }).map(function (fn) { return { path: libDir + '\\' + fn, name: lib + '/' + fn }; });
        }, function (e) {
          var c = (e && e.code) ? e.code : 'reject';
          enumFailed.push(lib + '/ (清单异常: ' + c + ')');
          return [];
        });
      })).then(async function (lists) {
        var files = [];
        lists.forEach(function (l) { files = files.concat(l); });
        if (!files.length) {
          if (enumFailed.length) return { ok: false, files: 0, rewritten: 0, failed: enumFailed };
          return { ok: true, files: 0, rewritten: 0 };
        }
        var rewritten = 0;
        var failed = [];
        for (var f of files) {
          var raw = null, observed;
          try {
            observed = await AEFS.realpathAsync(f.path, { fileVersion: true });
            if (typeof observed === 'string' && observed) raw = AEFS.readFileSync(f.path, { quietNotFound: true });
          } catch (_) { raw = null; }
          if (typeof raw !== 'string' || !raw) { failed.push(f.name); continue; }
          var key = 'assets/' + f.name.toLowerCase();
          if (expectedIndexes && expectedIndexes.get(key) !== await _indexDigest(raw)) {
            failed.push(f.name);
            continue;
          }
          var data = null;
          try { data = JSON.parse(raw); } catch (_) { continue; }   // 非 JSON 不动（损坏件另有 .corrupt.bak 流程）
          var changed = 0;
          (function walk(node) {
            if (!node || typeof node !== 'object') return;
            for (var k in node) {
              if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
              if (['notes', 'tags', 'name', 'layerName', 'propertyPath'].includes(k)) continue;
              var v = node[k];
              if (typeof v === 'string') {
                var nv = _rebaseStrUnderRoot(v, oldFwd, newFwd);
                if (nv !== null && nv !== v) { node[k] = nv; changed++; }
              } else if (v && typeof v === 'object') walk(v);
            }
          })(data);
          if (!changed) continue;
          var ok = false;
          var output = JSON.stringify(data, null, 2);
          try { ok = _atomicWriteAefs(f.path, output, { expectedContent: raw, expectedVersion: observed }) === true; } catch (_) { ok = false; }
          if (ok) {
            if (expectedIndexes) expectedIndexes.set(key, await _indexDigest(output));
            rewritten += changed;
            console.log('[DataDir] 库索引路径重写: ' + f.name + '（' + changed + ' 处旧根 → 新根）');
          } else {
            failed.push(f.name);
            console.warn('[DataDir] 库索引路径重写失败: ' + f.name);
          }
        }
        return { ok: failed.length === 0 && enumFailed.length === 0, files: files.length, rewritten: rewritten, failed: failed.concat(enumFailed) };
      });
    }, function (e) {
      // 枚举整体异常（承诺被拒/通道异常）：不得折叠为「无事可做」——如实回执失败
      var c = (e && e.code) ? e.code : 'reject';
      console.warn('[DataDir] 库索引路径重写异常：<新根>\\assets 清单 (' + c + ')');
      return { ok: false, files: 0, rewritten: 0, failed: [AEI18n.t('<assets 清单异常: {code}>', { code: c })] };
    });
  }

  /**
   * 把当前数据根目录写入宿主指针文件（%APPDATA%\...\AS_ExtP\data-dir.txt）。
   * 宿主是原生 C++ 插件，读不到 CEP 的 localStorage 设置，只能通过这个固定位置
   * 的指针文件获知自定义数据目录，据此定位 effects/ 等目录。内容为数据根目录，
   * 为空/缺失 = 宿主回退默认 APPDATA 目录。
   */
  function writeDataDirPointer(dataRootDir, guard, startup) {
    try {
      var base = _getUserDataDir();
      if (!base || typeof AEFS === 'undefined' || typeof AEFS.writeFileSync !== 'function') return false;
      var file = base + '\\data-dir.txt';
      var before = _syncAuthFailure();
      var raw = AEFS.readFileSync ? AEFS.readFileSync(file, { quietNotFound: true }) : null;
      var failure = _syncAuthFailure();
      if (failure && failure !== before) return false;
      var current = typeof raw === 'string' ? raw.trim() : '';
      // 刷新期间其他面板可能已经更新指针。只允许重试相同目标和原文的条件写入。
      if (startup && startup.snapshot && current !== dataRootDir &&
          (startup.snapshot.raw !== raw || startup.snapshot.dir !== dataRootDir)) {
        startup.conflict = true;
        return false;
      }
      if (current && (!_isAbsFsPath(current) || /[\x00-\x1f]/.test(current) || !/[\\/]AS_ExtP[\\/]*$/i.test(current))) return false;
      if (guard && current !== guard.expected) return false;
      if (current && current === dataRootDir) return true;
      if (startup) startup.snapshot = { raw: raw, dir: dataRootDir };
      var options = typeof raw === 'string' ? { expectedContent: raw } : { exclusive: true };
      if (guard) {
        if (guard.expectedVersion !== undefined) options.expectedVersion = guard.expectedVersion;
        if (guard.onPublished) options.onPublished = guard.onPublished;
      }
      return _atomicWriteAefs(file, dataRootDir || '', options);
    } catch (e) {
      console.warn('[DataDir] writeDataDirPointer 失败: ' + (e && e.message || e));
      return false;
    }
  }

  // ---- 多实例标记读取（不支持多实例）----
  // 宿主启动链在 temp/handoff 写 ae_extp_multi_instance.json（内容 {ts, iso, selfPid, pids}；
  // 数据目录不可用时按 token/vbs 同款回退落 %TEMP%\AS_ExtP\handoff，见 host.jsx）。
  // 面板在「候选端口全鉴权不符（401/403）/ bridge 反复断线」时读取：新鲜（≤10 分钟）
  // → 多实例冲突态（明示不支持多实例，重试不 restartBridge）；过期 → 忽略。
  // 读取走 AEFS（Bridge→cep.fs→ExtendScript 三级回退，bridge 死亡时仍可读）。
  var MULTI_INSTANCE_MARKER_NAME = 'ae_extp_multi_instance.json';
  var MULTI_INSTANCE_MARKER_FRESH_MS = 10 * 60 * 1000;

  function _normDirPath(p) { return String(p || '').replace(/[\\\/]+$/, ''); }

  // 标记候选路径：数据根优先，系统 temp 兜底（host 侧两处回退对齐）
  function getMultiInstanceMarkerPaths() {
    var paths = [];
    var root = '';
    try {
      var resolved = getDataDir();
      root = (resolved && resolved.dir) || _getUserDataDir();
    } catch (_) { root = _getUserDataDir(); }
    if (root) paths.push(_normDirPath(root) + '\\temp\\handoff\\' + MULTI_INSTANCE_MARKER_NAME);
    try {
      if (global.cep && global.cep.fs && typeof global.cep.fs.getTemporaryDirectory === 'function') {
        var tmp = global.cep.fs.getTemporaryDirectory();
        if (tmp) paths.push(_normDirPath(tmp) + '\\AS_ExtP\\handoff\\' + MULTI_INSTANCE_MARKER_NAME);
      }
    } catch (_) {}
    return paths;
  }

  // 标记由宿主维护。面板只记住本次复核已解除的原文，路径或内容变化即重新判定。
  var _dismissedMarkers = Object.create(null);

  function _readInstanceMarker(path) {
    try {
      var raw = AEFS.readFileSync(path, { quietNotFound: true });
      if (!raw || raw.length > 4096 || raw === _dismissedMarkers[path]) return null;
      // 与 host.jsx 的 _isInstanceMarker 使用相同的时间和字段约定。
      var body = raw.replace(/ +$/, '');
      if (!/^\{"ts":[1-9]\d{12},"iso":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ?","selfPid":\d{1,10},"pids":\[[1-9]\d{0,9}(,[1-9]\d{0,9})*\]\}$/.test(body)) return null;
      var m = JSON.parse(body);
      var d = new Date(m.ts);
      var iso = d.toISOString().slice(0, 19) + 'Z';
      if (m.iso !== iso && m.iso !== new Date(m.ts - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19)) return null;
      return { marker: m, raw: raw };
    } catch (_) { return null; }
  }

  function readMultiInstanceMarkerSync() {
    var paths = getMultiInstanceMarkerPaths();
    for (var i = 0; i < paths.length; i++) {
      var item = _readInstanceMarker(paths[i]);
      if (item) return { marker: item.marker, path: paths[i] };
    }
    return null;
  }

  // 两处候选中取最新的有效标记，过期或不可识别的内容原样保留。
  function readFreshMultiInstanceMarkerSync(windowMs) {
    var win = (typeof windowMs === 'number' && windowMs > 0) ? windowMs : MULTI_INSTANCE_MARKER_FRESH_MS;
    var paths = getMultiInstanceMarkerPaths();
    var best = null;
    for (var i = 0; i < paths.length; i++) {
      var item = _readInstanceMarker(paths[i]);
      if (!item) continue;
      var age = Date.now() - item.marker.ts;
      if (age < 0 || age > win) continue;
      if (!best || item.marker.ts > best.ts) best = item.marker;
    }
    return best;
  }

  function prepareMultiInstanceMarkerClearSync() {
    var io = global.AEFS;
    var paths = getMultiInstanceMarkerPaths();
    var snapshot = paths.map(_readInstanceMarker);
    return function () {
      if (io !== global.AEFS) return 0;
      var cleared = 0;
      for (var i = 0; i < paths.length; i++) {
        if (snapshot[i]) {
          _dismissedMarkers[paths[i]] = snapshot[i].raw;
          cleared++;
        }
      }
      return cleared;
    };
  }

  function clearMultiInstanceMarkerSync() {
    return prepareMultiInstanceMarkerClearSync()();
  }

  // 迁移排除清单（根级条目，按名称匹配；运行时枚举后过滤）。
  // 手维护白名单（旧 10 项 subdirs）只迁这些子目录、且完全不迁数据根下的
  // 散文件，漏掉 comfyui/（画布悬浮面板对话历史）与 ast-gate-user-table.json
  //（用户逐条确认累积的 AST 门增补表）等可达数据；叠加「旧目录数据已完整拷贝」
  // 提示，用户照做删旧目录即永久丢失。改为运行时枚举磁盘实际条目为准——只
  // 排除下列指针/应用本体项，新增模块/新根级文件无需维护迁移表：
  //   data-dir.txt —— 宿主指针文件：原生 AEGP/热盒在默认扩展目录固定位置读取它
  //           定位数据根，切换目录时由 writeDataDirPointer 按新目录重写；把它拷进
  //           新数据根只会留下一个过期指针
  //   应用目录名（client/host/CSXS/vendor/node_modules/deploy）——扩展本体，不是用户数据。
  //           手工装法把面板直接装在数据根（CEP 用户级扩展：%APPDATA%\Adobe\CEP\extensions\
  //           AS_ExtP 下直接放 client/ host/ CSXS/ vendor/），此时数据根 = 扩展根，
  //           migrateData 运行时枚举**全部**条目就会把应用本体（含 node_modules）整份
  //           复制——保存动作被长拷贝卡住、新数据根混入应用文件。默认安装（Program Files）
  //           下这些条目不在数据根里，排除无副作用；返回结构的 excluded 会如实列出它们，
  //           不影响既有 ok 语义。
  // **temp 不排除、整份跟随迁移**（若只单独搬
  //   temp\bg-overlay）——理由是「以后加了新功能会忘掉再出 bug」：temp 里已经放过用户
  //   内容（聊天图片 temp/agent 被会话历史按数据目录相对路径引用、背景叠加图
  //   temp/bg-overlay），逐项记忆不可靠。整份迁移的代价与兜底：①迁移多拷一份缓存
  //   （体积受既有清扫预算约束）；②旧会话的聊天图片/旧日志在新目录照常可见（诊断包
  //   不再缺切换前那段）；③temp/handoff 的过期交接件由宿主启动链按 mtime>10min 的
  //   既有清扫处理，复制过去无害。
  var MIGRATE_EXCLUDED = ['data-dir.txt',
    'client', 'host', 'csxs', 'vendor', 'node_modules', 'deploy'];

  // 排除名比较大小写不敏感：Windows 文件系统不区分大小写，磁盘上出现
  // `Client`/`TEMP`/`Vendor` 等异体时，精确 indexOf 会漏排除——手工装法（数据根 =
  // 扩展根）下应用本体被当用户数据整份拷贝。判定用 toLowerCase 折叠；excluded
  // 清单仍按磁盘原名如实列出（用户看到的就是盘上真实名字）。
  function _isMigrateExcluded(n) {
    return typeof n === 'string' && (MIGRATE_EXCLUDED.indexOf(n.toLowerCase()) >= 0 ||
      /^\.asextp-(?:stage|backup)-[a-z0-9]+_[a-z0-9]+$/i.test(n));
  }

  // ---- 目录身份判定 -------------------------------------------
  // 迁移链只用 JS 字符串全等判「新旧是不是同一个目录」（`oldDir === newDir`）时，
  // Windows 文件系统大小写不敏感，Win32 还会归一化重复分隔符 / `.` / `..` / 段尾点空格
  // ——同一个物理目录能写出多个不同字符串。后果（真机复现）：
  //   d:\x\AS_ExtP vs D:\X\AS_ExtP 被判成「换目录」→ inspectTargetData 把源自身当目标
  //   （hasData=true）→ 用户确认覆盖后【删除阶段删掉唯一一份数据】→ 拷贝阶段源已空，
  //   桥侧「缺失源 → {copied:0,failed:0}」被面板判成功 → 回执还写「源目录未动」。
  // 归一化只用于**比较**（绝不用于构造真实路径）：统一反斜杠、丢空段/`.`、解析 `..`、
  // 段尾空白与点（Win32 段名归一化）、整体小写。
  function _normDirIdentity(p) {
    var f = String(p == null ? '' : p).replace(/\//g, '\\').trim();
    if (!f) return '';
    var segs = f.split('\\');
    var out = [];
    for (var i = 0; i < segs.length; i++) {
      // `..` 必须先判：段尾点剥除会把 '..' 吃成空段（顺序反了会静默丢掉向上解析）
      if (segs[i] === '..') {
        if (out.length > 1 || (out.length === 1 && !/^[a-z]:$/i.test(out[0]))) out.pop();
        continue;
      }
      var s = segs[i].replace(/[ .]+$/, '');
      if (!s || s === '.') continue;
      out.push(s);
    }
    return out.join('\\').toLowerCase();
  }

  /**
   * 判定「从 oldDir 迁到 newDir」的形态：迁移 / 同一目录 / 互为父子。
   * 字符串层判定（同步、无 IO）；数据层另有物理身份正面证明（见 _proveSameDirPhysical）。
   * @returns {{kind: 'migrate'|'same'|'nested', side?: 'new-in-old'|'old-in-new'}}
   */
  function classifyDataDirMove(oldDir, newDir) {
    var a = _normDirIdentity(oldDir);
    var b = _normDirIdentity(newDir);
    if (!a || !b) return { kind: 'migrate' };
    if (a === b) return { kind: 'same' };
    if (a.length > b.length && a.slice(0, b.length + 1) === b + '\\') return { kind: 'nested', side: 'old-in-new' };
    if (b.length > a.length && b.slice(0, a.length + 1) === a + '\\') return { kind: 'nested', side: 'new-in-old' };
    return { kind: 'migrate' };
  }

  // 祖孙目录的拒绝回执（同一文案，供字符串判定与物理判定共用）
  function _nestedRefusal(move, oldDir, newDir) {
    var side = move && move.side;
    var why = (side === 'new-in-old')
      ? '目标目录在数据目录内部'
      : (side === 'old-in-new' ? '数据目录在目标目录内部' : '两者互为父子');
    console.warn('[DataDir] migrateData 拒迁移：' + why + '（' + oldDir + ' ↔ ' + newDir + '）');
    return {
      ok: false, code: 'TARGET_NESTED', side: side || null,
      error: AEI18n.t('目标目录与当前数据目录互为父子（') + why + AEI18n.t('），迁移会互相覆盖或递归拷贝，已拒绝。请选择独立的目录')
    };
  }

  // 由持有探测文件句柄的 Bridge 比较另一条路径的文件标识。
  function _proveSameDirPhysical(oldDir, newDir) {
    return _probeWrite(newDir, '_migrate_identity_probe_', oldDir);
  }

  // 只有 Bridge 能提供根目录及其祖先的磁盘标识。未确认时不能启动复制或删除。
  function _probeRealPath(p, inventory, signal) {
    if (typeof AEFS === 'undefined' || typeof AEFS.realpathAsync !== 'function') return Promise.resolve(null);
    try {
      var options = { migration: true, signal: signal };
      if (inventory) options.inventory = inventory;
      return AEFS.realpathAsync(p, options).then(function (rp) {
        if (!rp || !rp.realpath || !Array.isArray(rp.ancestry) || !rp.ancestry.length) return null;
        if (inventory && (typeof rp.inventory !== 'string' || !rp.inventory)) return null;
        if (inventory && inventory.peer && typeof rp.peerFound !== 'boolean') return null;
        if (rp.links && rp.links.some(function (name) { return !_isMigrateExcluded(name); })) return null;
        return rp.ancestry.every(function (id) { return typeof id === 'string' && id.length; }) ? rp : null;
      }, function () { return null; });
    } catch (_) { return Promise.resolve(null); }
  }

  // 逐项迁移包装。迁移只接受完整复制，目标并发出现同名项时不能沿用补种的跳过语义。
  async function _migrateDirAefs(srcDir, dstDir, opts) {
    return { ok: await AEFS.copyDir(srcDir, dstDir, { strict: true, signal: opts.signal }) === true };
  }

  async function _migrateFileAefs(srcFile, dstFile, opts) {
    var probe = await AEFS.existsResult(dstFile);
    if (probe && probe.ok) return { ok: false, skipped: true };
    if (!probe || !probe.error || probe.error.code !== 'NOT_FOUND') return { ok: false };
    if (opts.cancelled && opts.cancelled()) return { ok: false };
    return { ok: await AEFS.copyFile(srcFile, dstFile, { strict: true, signal: opts.signal }) === true };
  }

  function _classifyPhysical(source, target) {
    var paths = classifyDataDirMove(source.realpath, target.realpath);
    if (paths.kind !== 'migrate') return paths;
    if (source.ancestry[0] === target.ancestry[0]) return { kind: 'same' };
    if (source.ancestry.includes(target.ancestry[0])) return { kind: 'nested', side: 'old-in-new' };
    if (target.ancestry.includes(source.ancestry[0])) return { kind: 'nested', side: 'new-in-old' };
    return paths;
  }

  function _filesOnly(entries, dirs) {
    // CEP 的 readdir 返回文件与目录的混合清单。
    var directoryNames = new Set(dirs);
    return entries.filter(function (name) { return !directoryNames.has(name); });
  }

  // 目标目录无法枚举时，不能视为空目录。
  function inspectTargetData(targetDir, peer) {
    targetDir = (targetDir || '').replace(/\//g, '\\');
    if (!targetDir) return Promise.resolve({ ok: false, hasData: false, entries: [], dirEntries: [], fileEntries: [], error: AEI18n.t('目标目录为空') });
    if (typeof AEFS === 'undefined'
        || typeof AEFS.listDirsResult !== 'function' || typeof AEFS.listFilesResult !== 'function') {
      return Promise.resolve({ ok: false, hasData: false, entries: [], dirEntries: [], fileEntries: [], error: AEI18n.t('数据层缺少运行时枚举能力') });
    }
    var isExcluded = _isMigrateExcluded;
    return Promise.all([AEFS.listDirsResult(targetDir), AEFS.listFilesResult(targetDir, { migration: true })]).then(async function (lists) {
      var dirsRes = lists[0];
      var filesRes = lists[1];
      var codeOf = function (r) { return (r && r.ok === false && r.error && r.error.code) ? r.error.code : ''; };
      if (codeOf(dirsRes) === 'NOT_FOUND' && codeOf(filesRes) === 'NOT_FOUND') {
        return { ok: true, hasData: false, entries: [], dirEntries: [], fileEntries: [] };
      }
      if (!dirsRes || dirsRes.ok !== true || !filesRes || filesRes.ok !== true || !Array.isArray(dirsRes.data) || !Array.isArray(filesRes.data)) {
        return { ok: false, hasData: false, entries: [], dirEntries: [], fileEntries: [],
          error: AEI18n.t('目标目录清单读取失败 (') + (codeOf(dirsRes) || codeOf(filesRes) || AEI18n.t('未知')) + ')' };
      }
      var dirEntries = dirsRes.data.filter(function (n) { return !isExcluded(n); });
      var fileEntries = _filesOnly(filesRes.data, dirEntries).filter(function (n) { return !isExcluded(n); });
      var entries = dirEntries.concat(fileEntries);
      var result = { ok: true, hasData: entries.length > 0, entries: entries, dirEntries: dirEntries, fileEntries: fileEntries };
      if (result.hasData || peer) {
        var root = await _probeRealPath(targetDir, { dirs: dirEntries, files: fileEntries, complete: true, root: true, peer: peer });
        if (!root) return { ok: false, error: AEI18n.t('无法确认源目录和目标目录是否独立，已中止覆盖。') };
        result.inventory = root.inventory;
        result.identity = root.ancestry[0];
        result.peerFound = root.peerFound;
      }
      return result;
    });
  }

  function _emitProgress(cb, ev) { try { if (typeof cb === 'function') cb(ev); } catch (_) {} }

  // deferCommit 仅准备独立副本。调用方在写设置前等待 publish，提交失败时等待 rollback。
  function migrateData(oldDir, newDir, opts) {
    opts = opts || {};
    var onProgress = (typeof opts.onProgress === 'function') ? opts.onProgress : null;
    oldDir = (oldDir || '').replace(/\//g, '\\');
    newDir = (newDir || '').replace(/\//g, '\\');
    if (!oldDir || !newDir) return Promise.resolve({ ok: false, error: AEI18n.t('数据根为空') });
    // 目录身份判定（归一化比较，见 classifyDataDirMove 注释）。字符串全等在 Windows
    // 判不了「同一个目录」；互为父子的迁移会互删/递归拷贝（真机复现）。
    var _moveKind = classifyDataDirMove(oldDir, newDir);
    if (_moveKind.kind === 'same') {
      console.warn('[DataDir] migrateData 跳过：新旧数据目录为同一目录（书写差异）: ' + oldDir);
      return Promise.resolve({ samePhysical: true, ok: true, migrated: 0, failed: [], excluded: [], skipped: [],
        note: AEI18n.t('目标与当前数据目录为同一目录（仅书写差异），未做迁移') });
    }
    if (_moveKind.kind === 'nested') return Promise.resolve(_nestedRefusal(_moveKind, oldDir, newDir));
    // 数据层自校验（对齐删类最严标准）：拒把数据迁进系统目录/盘根/浅层目录。
    if (typeof AEFS !== 'undefined' && typeof AEFS.isDataDirSafe === 'function' && !AEFS.isDataDirSafe(newDir)) {
      console.warn('[DataDir] migrateData 拒危险/浅层目标路径: ' + newDir);
      return Promise.resolve({ ok: false, error: AEI18n.t('目标路径位于系统目录/盘根/浅层目录，已拒绝') });
    }
    if (!_checkWritable(newDir)) return Promise.resolve({ ok: false, error: AEI18n.t('目标目录无写入权限') });

    // 运行时枚举是漏件防线：数据层拿不到枚举/逐项拷贝能力就不迁移，
    // 绝不用静态清单冒充满迁移（宁可失败让用户重试）
    if (typeof AEFS === 'undefined'
        || typeof AEFS.listDirsResult !== 'function' || typeof AEFS.listFilesResult !== 'function'
        || typeof AEFS.copyDir !== 'function' || typeof AEFS.copyFile !== 'function' || typeof AEFS.existsResult !== 'function') {
      console.warn('[DataDir] migrateData 中止：数据层缺少运行时枚举/逐项拷贝能力');
      return Promise.resolve({ ok: false, error: AEI18n.t('数据层缺少运行时枚举能力，已中止迁移以避免漏件') });
    }

    // 标记互见可直接确认同一目录，未互见仍需检查目录标识和祖先关系。
    return Promise.all([AEFS.listDirsResult(oldDir), AEFS.listFilesResult(oldDir, { migration: true }), _proveSameDirPhysical(oldDir, newDir)]).then(async function (lists) {
      if (lists[2] === true) {
        console.warn('[DataDir] migrateData 跳过：物理身份探测确认新旧为同一目录: ' + oldDir + ' ↔ ' + newDir);
        return { samePhysical: true, ok: true, migrated: 0, failed: [], excluded: [], skipped: [],
          note: AEI18n.t('目标与当前数据目录是同一个目录（物理身份探测确认），未做迁移') };
      }
      var dirsRes = lists[0];
      var filesRes = lists[1];
      var codeOf = function (r) { return (r && r.ok === false && r.error && r.error.code) ? r.error.code : ''; };
      var dirsCode = codeOf(dirsRes);
      var filesCode = codeOf(filesRes);
      // 已启用的根不存在可能是盘符离线。只有成功枚举的空目录才允许按零项处理。
      if (!dirsRes || dirsRes.ok !== true || !Array.isArray(dirsRes.data) ||
          !filesRes || filesRes.ok !== true || !Array.isArray(filesRes.data)) {
        var why = dirsCode || filesCode || '未知';
        console.warn('[DataDir] migrateData 中止：旧目录清单读取失败 (' + why + '): ' + oldDir);
        // 带 code——面板据此给对症文案（而非一律"请检查路径是否存在、是否可写"）
        return { ok: false, code: 'SOURCE_UNREADABLE', error: AEI18n.t('无法读取旧目录内容清单（') + why + AEI18n.t('），已中止迁移以避免漏件') };
      }

      var allDirs = dirsRes.data;
      var allFiles = _filesOnly(filesRes.data, allDirs);
      var isExcluded = _isMigrateExcluded;
      // 实际存在且被排除的条目如实计入未迁移清单（临时/指针项用户不必惊慌，但必须可见）
      var excluded = allDirs.concat(allFiles).filter(isExcluded);
      var dirs = allDirs.filter(function (n) { return !isExcluded(n); });
      var files = allFiles.filter(function (n) { return !isExcluded(n); });

      // 在覆盖前完成源子目录枚举，任一目录失联都保留目标原件。
      var unreadable = (await Promise.all(dirs.map(async function (sub) {
        var probe = await AEFS.listDirsResult(oldDir + '\\' + sub);
        return probe && probe.ok && Array.isArray(probe.data) ? null : sub;
      }))).filter(Boolean);
      if (unreadable.length) {
        return { ok: false, code: 'SOURCE_UNREADABLE', failed: unreadable, migrated: 0,
          error: AEI18n.t('无法读取旧目录内容清单（') + unreadable.join(', ') + AEI18n.t('），已中止迁移以避免漏件') };
      }
      var names = dirs.concat(files);
      if (new Set(names.map(function (n) { return n.toLowerCase(); })).size !== names.length) {
        return { ok: false, code: 'SOURCE_UNREADABLE', error: AEI18n.t('迁移失败: ') + names.join(', ') };
      }
      var roots = await Promise.all([_probeRealPath(oldDir), _probeRealPath(newDir)]);
      var unavailable = { ok: false, code: 'TARGET_UNREADABLE',
        error: AEI18n.t('无法确认源目录和目标目录是否独立，已中止覆盖。') };
      if (!roots[0] || !roots[1]) return unavailable;
      var sourceId = roots[0].ancestry[0], targetId = roots[1].ancestry[0];
      var _physMove = _classifyPhysical(roots[0], roots[1]);
      if (_physMove.kind === 'same') {
        return { samePhysical: true, ok: true, migrated: 0, failed: [], excluded: [], skipped: [],
          note: AEI18n.t('目标与当前数据目录是同一个目录（真实路径复核确认），未做迁移') };
      }
      if (_physMove.kind === 'nested') {
        return { ok: false, code: 'TARGET_NESTED', side: _physMove.side, physical: true,
          error: AEI18n.t('目标目录与当前数据目录在磁盘上互为父子（经 junction/符号链接/映射盘解析后确认：')
            + (_physMove.side === 'new-in-old' ? AEI18n.t('目标在数据目录内部') : AEI18n.t('数据目录在目标内部'))
            + AEI18n.t('），迁移会往源目录里递归拷贝，已拒绝。请选择独立的目录') };
      }
      // 共享边界可能截断父链，两个方向的子树都要核对另一端的根标识。
      var sourceItems = { dirs: dirs, files: files, complete: true, root: true, live: true, peer: targetId };
      var source = await _probeRealPath(oldDir, sourceItems);
      if (!source || source.ancestry[0] !== sourceId || !Number.isInteger(source.fileCount)) return unavailable;
      var tp = await inspectTargetData(newDir, sourceId);
      if (!tp.ok || tp.identity !== targetId) return unavailable;
      if (source.peerFound || tp.peerFound) {
        return _nestedRefusal({ side: source.peerFound ? 'new-in-old' : 'old-in-new' }, oldDir, newDir);
      }
      if (tp.hasData && opts.overwrite !== true) {
        return { ok: false, code: 'TARGET_HAS_DATA',
          error: AEI18n.t('目标目录已存在 AS_ExtP 数据（') + tp.entries.length + AEI18n.t(' 项），需确认覆盖后才能继续'),
          targetEntries: tp.entries };
      }
      if (typeof opts.beforeWrite === 'function' && opts.beforeWrite(tp) === false) return { ok: false, cancelled: true };
      var changing = { ok: false, code: 'COPY_FAILED', error: AEI18n.t('迁移期间有新数据写入，仍使用原目录，请重新迁移。') };
      var nonce = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
      var stage = newDir + '\\.asextp-stage-' + nonce;
      var plan = null;
      var state = 'ready';
      var result = { ok: true, migrated: 0, failed: [], excluded: excluded, skipped: [], replaced: 0,
        publish: publish, rollback: rollback };
      if ((tp.hasData && !source.fileCount) || !names.length) {
        result.note = AEI18n.t('源目录无数据条目，未删除目标目录内容');
      } else {
        if (typeof AEFS.swapDataDir !== 'function') {
          return { ok: false, code: 'NO_SWAP_CAPABILITY', error: AEI18n.t('数据层缺少运行时枚举能力') };
        }
        if (opts.cancelled && opts.cancelled()) return { ok: false, cancelled: true };
        if (!AEFS.mkdirSync(stage)) return unavailable;
        var stageRoot = await _probeRealPath(stage);
        if (!stageRoot || stageRoot.ancestry[1] !== targetId) return unavailable;
        var stageId = stageRoot.ancestry[0];
        var copied = await runCopyPhase();
        if (opts.cancelled && opts.cancelled()) return { ok: false, cancelled: true };
        if (!copied.ok) return copied;
        _emitProgress(onProgress, { phase: 'verify', done: 0, total: 0 });
        var incoming = { dirs: dirs, files: files, complete: true, verify: true, splitIndexes: true };
        var verifySource = Object.assign({}, sourceItems, { verify: true, splitIndexes: true });
        var verified = await scanCopies();
        if (opts.cancelled && opts.cancelled()) return { ok: false, cancelled: true };
        if (!sameSource(verified[0]) || !verified[1] || verified[1].ancestry[0] !== stageId || verified[1].ancestry[1] !== targetId ||
            !verified[0].content || verified[0].content !== verified[1].content ||
            !Array.isArray(verified[0].indexes) || JSON.stringify(verified[0].indexes) !== JSON.stringify(verified[1].indexes)) return changing;
        // 仅用源索引及计划写入的文本计算预期摘要，副本本身不作为基准。
        var expectedIndexes = new Map(verified[0].indexes);
        var rb = await rebaseLibraryIndexPaths(oldDir, newDir, verified[1].realpath, expectedIndexes);
        if (!rb.ok) {
          return { ok: false, code: 'COPY_FAILED', indexRebase: rb,
            error: AEI18n.t('迁移失败: ') + rb.failed.join(', ') };
        }
        var ready = await _probeRealPath(stage, incoming, opts.signal);
        if (!ready || !ready.tree || ready.ancestry[0] !== stageId || ready.ancestry[1] !== targetId ||
            ready.content !== verified[0].content || rb.files !== expectedIndexes.size ||
            JSON.stringify(ready.indexes) !== JSON.stringify(Array.from(expectedIndexes))) return changing;
        plan = { nonce: nonce, rootId: targetId, stageId: stageId,
          previous: { dirs: tp.dirEntries, files: tp.fileEntries, inventory: tp.inventory },
          incoming: { dirs: dirs, files: files, inventory: ready.inventory } };
        result.indexRebase = rb;
        result.migrated = names.length;
        result.replaced = tp.entries.length;
        if (result.replaced) result.backup = newDir + '\\.asextp-backup-' + nonce;
      }
      if (opts.deferCommit) return result;
      if (await publish()) return result;
      var restored = await rollback();
      return { ok: false, code: 'SWAP_FAILED', restored: restored, backup: result.backup,
        error: result.blocked || AEI18n.t('未能验证或切换目标目录，仍使用原目录。') };

      function scanCopies() {
        return Promise.all([
          _probeRealPath(oldDir, verifySource, opts.signal),
          _probeRealPath(stage, incoming, opts.signal)
        ]);
      }

      function sameSource(current) {
        return current && current.ancestry[0] === sourceId && !current.peerFound && current.inventory === source.inventory;
      }

      // 等待解除占用期间，源索引和已改写的副本索引分别对照各自的摘要。
      async function prepareRetry() {
        if (state !== 'blocked') return false;
        state = 'checking';
        result.blocked = null;
        _emitProgress(onProgress, { phase: 'verify', done: 0, total: 0 });
        var current = await scanCopies();
        var copy = current[1];
        if (state !== 'checking' || (opts.cancelled && opts.cancelled()) ||
            !sameSource(current[0]) || current[0].content !== verified[0].content ||
            JSON.stringify(current[0].indexes) !== JSON.stringify(verified[0].indexes) ||
            !copy || copy.ancestry[0] !== stageId || copy.ancestry[1] !== targetId ||
            copy.inventory !== ready.inventory || copy.content !== ready.content ||
            JSON.stringify(copy.indexes) !== JSON.stringify(ready.indexes)) return false;
        state = 'ready';
        return true;
      }

      // 设置序列化完成后才能发布。回执丢失也按可能已发布处理。
      async function publish() {
        if (state !== 'ready') return false;
        state = 'checking';
        if (!sameSource(await _probeRealPath(oldDir, sourceItems))) return false;
        if (opts.validate) opts.validate();
        if (plan) {
          _emitProgress(onProgress, { phase: 'publish', done: 0, total: 1 });
          state = 'uncertain';
          var applied = await AEFS.swapDataDir(newDir, plan);
          if (!applied || !applied.ok) {
            if (applied && applied.restored === true) {
              state = 'restored';
              if (tp.entries.includes(applied.blockedEntry) && ['EPERM', 'EBUSY', 'EACCES'].includes(applied.errno)) {
                state = 'blocked';
                result.blocked = AEI18n.t('无法备份「{path}」（{code}）。请关闭正在浏览该位置或其子目录的资源管理器标签页，解除文件占用，并检查移动权限。', {
                  path: newDir + '\\' + applied.blockedEntry, code: applied.errno
                });
                result.prepareRetry = prepareRetry;
              }
            }
            return false;
          }
          state = 'published';
          _emitProgress(onProgress, { phase: 'publish', done: 1, total: 1 });
        } else {
          var target = await inspectTargetData(newDir, sourceId);
          if (!target.ok || target.peerFound || target.inventory !== tp.inventory) return false;
        }
        if (!sameSource(await _probeRealPath(oldDir, sourceItems))) return false;
        var after = await _probeRealPath(newDir, plan ? { dirs: dirs, files: files, root: true, complete: true } : null);
        return !!after && after.ancestry[0] === targetId && (!plan || (after.tree === ready.tree && after.fileCount === ready.fileCount));
      }

      async function rollback() {
        if (state === 'blocked' || state === 'checking' || state === 'ready') state = 'restored';
        if (state !== 'published' && state !== 'uncertain') return true;
        var reverted = await AEFS.swapDataDir(newDir, Object.assign({}, plan, { undo: true }));
        if (!reverted || !reverted.ok) return false;
        state = 'restored';
        return true;
      }

      async function runCopyPhase() {
        var done = 0;
        function progress() { _emitProgress(onProgress, { phase: 'copy', done: done, total: names.length }); }
        progress();
        var outcomes = [], next = 0;
        async function worker() {
          while (next < names.length && !(opts.cancelled && opts.cancelled())) {
            var index = next++, name = names[index];
            var copy = index < dirs.length ? _migrateDirAefs : _migrateFileAefs;
            try { outcomes[index] = await copy(oldDir + '\\' + name, stage + '\\' + name, opts); }
            catch (_) { outcomes[index] = { ok: false }; }
            done++;
            progress();
          }
        }
        await Promise.all([worker(), worker()]);
        if (done < names.length) return { ok: false, cancelled: true };
        var failed = names.filter(function (_, i) { return !outcomes[i].ok; });
        if (!failed.length) return { ok: true };
        return { ok: false, code: 'COPY_FAILED', error: AEI18n.t('迁移失败: ') + failed.join(', '),
          migrated: 0, failed: failed, skipped: names.filter(function (_, i) { return outcomes[i].skipped; }),
          excluded: excluded, replaced: 0 };
      }
    });
  }

  // ---- 热盒主题导出：把扩展主题写为 <数据目录>\hotbox\theme.json ----
  // 原生 AEGP 热盒浮窗（AS_Hotbox.aex）读不到 CEP 主题变量，只能读 theme.json。
  // 面板在启动/设置变更时把当前主题的关键不透明色导出，供热盒按扩展主题变色。

  // 解析 "#rrggbb" / "rgb()" / "rgba()" 为 [r,g,b]；其它（渐变等）返回 null
  function _hexToRgb(v) {
    if (typeof v !== 'string') return null;
    v = v.trim();
    var m = /^#([0-9a-fA-F]{6})$/.exec(v);
    if (m) {
      return [
        parseInt(m[1].substr(0, 2), 16),
        parseInt(m[1].substr(2, 2), 16),
        parseInt(m[1].substr(4, 2), 16)
      ];
    }
    m = /^rgba?\(([^)]+)\)$/.exec(v);
    if (m) {
      var parts = m[1].split(',').map(function (x) { return parseFloat(x); });
      if (parts.length >= 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        return [parts[0], parts[1], parts[2]];
      }
    }
    return null;
  }
  function _toHex(c) {
    return '#' + c.map(function (n) {
      n = Math.round(Math.min(255, Math.max(0, n)));
      return ('0' + n.toString(16)).slice(-2);
    }).join('');
  }
  // 单通道/通道混色：a*(1-t)+b*t（t 向 b 偏移；产出不透明色，热盒 colorkey 安全）
  function _blend(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  function _darken(c, f) {
    return [c[0] * (1 - f), c[1] * (1 - f), c[2] * (1 - f)];
  }

  // 由扩展主题对象（含 surface1/border/textMain/textMuted/accent/btnBg 等预设字段）构建热盒主题色。
  // 派生色（inputBg/rowHover/edge/borderDim/accentSoft）从基色派生，保持与 C++ 默认值同一比例。
  function buildHotboxTheme(theme) {
    var D = (global.AE_THEME_PRESETS && global.AE_THEME_PRESETS.default) || {};
    theme = theme || {};
    var pick = function (k) { return _hexToRgb(theme[k] != null ? theme[k] : D[k]); };
    var background = pick('surface1') || [26, 30, 36];
    var border = pick('border') || [53, 58, 68];
    var text = pick('textMain') || [240, 242, 245];
    var muted = pick('textMuted') || [122, 128, 144];
    var accent = pick('accent') || [251, 191, 36];
    var centerFill = pick('btnBg') || [42, 48, 56];   // 中心圆比表面亮一档
    return {
      background: _toHex(background),
      inputBg: _toHex(_darken(background, 0.35)),      // 输入区比表面更暗（凹陷感）
      border: _toHex(border),
      centerFill: _toHex(centerFill),
      rowHover: _toHex(_blend(background, accent, 0.06)),  // hover：强调色 6% 预混表面
      text: _toHex(text),
      muted: _toHex(muted),
      edge: _toHex(_blend(text, muted, 0.6)),             // 调暗的白色描边（介于 muted/text）
      borderDim: _toHex(_blend(border, text, 0.05)),      // 非选中弧段描边（比 border 稍亮）
      accentSoft: _toHex(_blend(background, accent, 0.12)), // 选中填充：强调色 12% 预混表面
      accent: _toHex(accent)
    };
  }

  // 写入当前主题到热盒 theme.json；返回是否成功（失败静默，热盒用内置默认色）。
  function writeHotboxTheme(theme) {
    if (typeof AEFS === 'undefined' || typeof AEFS.writeFileSync !== 'function') return false;
    var dir = getDataDir();
    var dataRoot = (dir && dir.dir) || _getUserDataDir();
    if (!dataRoot) return false;
    if (typeof AEFS.mkdirSync === 'function') {
      try { AEFS.mkdirSync(dataRoot + '\\hotbox'); } catch (_) {}
    }
    try {
      // .tmp→rename 原子写（AEGP 读取侧只见完整 JSON，半截文件按内置默认色兜底）
      return _atomicWriteAefs(dataRoot + '\\hotbox\\theme.json',
        JSON.stringify(buildHotboxTheme(theme), null, 2));
    } catch (e) {
      console.warn('[DataDir] writeHotboxTheme 失败: ' + (e && e.message || e));
      return false;
    }
  }

  // ---- 热盒热键：面板读配置 / 写变更请求（AEGP 是 config.json 唯一写者） ----
  // 面板不直接改 config.json（消灭双写漂移）：写入 hotkey-request.json 请求文件，
  // 由 AEGP IdleHook（AE 空闲时）处理：hotkey_reload 三级回退 + 按实际生效组合写回，
  // 处理完删除请求文件（文件消失 = 应答信号，面板轮询感知）。

  // 读 config.json 的 hotkey 字段 → {mods, vk}；无文件/解析失败返回 null
  function readHotboxHotkey() {
    if (typeof AEFS === 'undefined' || typeof AEFS.readFileSync !== 'function') return null;
    var dir = getDataDir();
    var dataRoot = (dir && dir.dir) || _getUserDataDir();
    if (!dataRoot) return null;
    try {
      var raw = AEFS.readFileSync(dataRoot + '\\hotbox\\config.json');
      if (!raw) return null;
      var cfg = JSON.parse(raw);
      var hk = cfg && cfg.hotkey;
      if (!hk || typeof hk.mods !== 'number' || typeof hk.vk !== 'number') return null;
      return { mods: hk.mods, vk: hk.vk };
    } catch (e) {
      return null;
    }
  }

  // 写热键变更请求 {mods, vk}（AEGP 处理后删除文件）；返回是否写入成功
  function writeHotboxHotkeyRequest(mods, vk) {
    if (typeof AEFS === 'undefined' || typeof AEFS.writeFileSync !== 'function') return false;
    var dir = getDataDir();
    var dataRoot = (dir && dir.dir) || _getUserDataDir();
    if (!dataRoot) return false;
    if (typeof AEFS.mkdirSync === 'function') {
      try { AEFS.mkdirSync(dataRoot + '\\hotbox'); } catch (_) {}
    }
    try {
      // .tmp→rename 原子写（AEGP IdleHook 只见完整请求 JSON，半截文件解析失败丢请求）
      return _atomicWriteAefs(dataRoot + '\\hotbox\\hotkey-request.json',
        JSON.stringify({ mods: mods, vk: vk }));
    } catch (e) {
      console.warn('[DataDir] writeHotboxHotkeyRequest 失败: ' + (e && e.message || e));
      return false;
    }
  }

  // 请求文件是否存在（保存后的反馈轮询用：消失 = AEGP 已处理）
  // 请求文件路径单点（面板轮询要用同一个路径做三态复核；路径拼法只此一处内联）
  function hotboxRequestPath() {
    var dir = getDataDir();
    var dataRoot = (dir && dir.dir) || _getUserDataDir();
    if (!dataRoot) return '';
    return dataRoot + '\\hotbox\\hotkey-request.json';
  }

  function hotboxRequestExists() {
    if (typeof AEFS === 'undefined' || typeof AEFS.existsSync !== 'function') return false;
    var p = hotboxRequestPath();
    if (!p) return false;
    try {
      return !!AEFS.existsSync(p);
    } catch (_) {
      return false;
    }
  }

  // ---- AEFS copyDir 封装（日志 + .gitkeep 过滤） ----

  function _copyDirAefs(srcDir, dstDir) {
    return AEFS.copyDir(srcDir, dstDir).then(function (ok) {
      console.log('[DataDir] _copyDirAefs: ' + srcDir + ' → ' + dstDir + ' ok=' + ok);
      return ok;
    });
  }

  // ---- seed: 首次启动时把种子数据拷进数据目录 ----

  // 种子源 = 扩展目录/client/seed/
  function _getSeedRoot() {
    try {
      if (typeof window !== 'undefined' && window.__ext_root) {
        return window.__ext_root.replace(/\//g, '\\') + '\\client\\seed';
      }
    } catch (_) {}
    return '';
  }

  function seedDataDir(targetDir) {
    var seed = _getSeedRoot();
    var dst = (targetDir || '').replace(/\//g, '\\');
    console.log('[DataDir] seedDataDir — seed 源: ' + (seed || '(empty)') + ', 目标: ' + (dst || '(empty)'));
    if (!seed || !dst) {
      console.warn('[DataDir] seedDataDir 跳过 — seed 或 dst 为空');
      return Promise.resolve({ ok: false, error: AEI18n.t('路径不可用') });
    }

    // seed 子目录 —— 按文件来判定：不再用 isEmptyDir 整目录判空门。
    // 判空门的漏洞：非空目录里缺的**单个文件**永远补不上（`ae_tools.json` 被删而 `ae-tools/`
    // 还有别的文件时，AE 工具模块整体不可用，面板只回泛化提示）。AEFS.copyDir 自身就是
    // **逐文件 exists 判定**（已有跳过、不覆盖同名，bridge 与回退链两路同语义）——正是
    // 「只补缺失」；失败判定沿用（failed>0 / 遍历失败 → ok:false，不假成功）。
    var subdirs = ['skills', 'memories', 'ae-tools', 'agent', 'effects'];
    return Promise.all(subdirs.map(function (sub) {
      var dstSub = dst + '\\' + sub;
      return _copyDirAefs(seed + '\\' + sub, dstSub).then(function (ok) {
        console.log('[DataDir] seed sub=' + sub + ' copyOk=' + ok);
        if (ok) return { sub: sub, ok: true }; // 已有文件被 copyDir 逐文件跳过 → 仍算成功
        // 拷贝失败（部分文件失败/通道失败/源目录遍历失败）不得假成功：
        // 仍尝试确保目标目录存在（空种子场景），但 mkdir 必须 await 且结果计入失败明细。
        if (typeof AEFS.mkdir !== 'function') {
          console.warn('[DataDir] seed sub=' + sub + ' 拷贝失败且 AEFS.mkdir 不可用');
          return { sub: sub, ok: false, reason: 'copy-failed', mkdirCreated: false };
        }
        return AEFS.mkdir(dstSub).then(function (mkOk) {
          console.log('[DataDir] seed sub=' + sub + ' copyFail, mkdir=' + mkOk);
          return { sub: sub, ok: false, reason: 'copy-failed', mkdirCreated: !!mkOk };
        }, function (err) {
          console.warn('[DataDir] seed sub=' + sub + ' mkdir 异常: ' + (err && err.message || err));
          return { sub: sub, ok: false, reason: 'copy-failed', mkdirCreated: false };
        });
      });
    })).then(function (results) {
      var seeded = 0;
      var failures = [];
      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        if (r && r.ok) seeded++;
        else failures.push(r || { sub: subdirs[i], ok: false, reason: 'unknown', mkdirCreated: false });
      }
      console.log('[DataDir] seedDataDir 完成 — ' + seeded + '/' + subdirs.length + ' 个子目录已 seed'
        + (failures.length ? '，失败 ' + failures.length + ' 个: ' + failures.map(function (f) { return f.sub; }).join(', ') : ''));
      // ok 必须反映真实结果：任一子目录失败即 false（无论成败恒 true 时日志会谎报已播种）
      var out = { ok: failures.length === 0, count: seeded };
      if (failures.length) out.failures = failures;
      return out;
    });
  }

  global.AEShared = global.AEShared || {};
  global.AEShared.initDataDir = initDataDir;
  global.AEShared.seedDataDir = seedDataDir;
  global.AEShared.resolveDataDir = resolveDataDir;
  global.AEShared.getDataDir = getDataDir;
  global.AEShared.syncDataDirSetting = syncDataDirSetting;
  global.AEShared.readDataDirPointer = readDataDirPointer;
  global.AEShared.verifyDataDirPointer = verifyDataDirPointer;
  // Bridge 恢复/重连后强制重同步数据根（同值也重发；见 _syncDataDirToBridge force）
  global.AEShared.resyncDataDirToBridge = resyncDataDirToBridge;
  global.AEShared.migrateData = migrateData;
  // 数据根可用性探测（面板启动后一次；不可用时给出可操作提示——见函数注释）
  global.AEShared.probeDataRoot = probeDataRoot;
  // 目录身份判定（面板保存链据此区分「同一目录书写差异 / 互为父子 / 真换目录」，
  // 与数据层 migrateData 内的判定同一实现——单一真相源）
  global.AEShared.classifyDataDirMove = classifyDataDirMove;
  // 九续：迁移收尾的库索引路径重写（导出便于单测直接驱动；migrateData 内部已自动调用）
  global.AEShared.rebaseLibraryIndexPaths = rebaseLibraryIndexPaths;
  // 数据根相对路径的单一实现源（写盘前 toDataRel*、读回时 fromDataRel*）
  global.AEShared.toDataRelPath = toDataRelPath;
  global.AEShared.fromDataRelPath = fromDataRelPath;
  global.AEShared.toDataRel = toDataRel;
  global.AEShared.fromDataRel = fromDataRel;
  // 目标数据根探测（面板保存链据此弹「是否覆盖」确认，见 main.js 保存处理器）
  global.AEShared.inspectTargetData = inspectTargetData;
  global.AEShared.writeDataDirPointer = writeDataDirPointer;
  global.AEShared.buildHotboxTheme = buildHotboxTheme;
  global.AEShared.writeHotboxTheme = writeHotboxTheme;
  global.AEShared.readHotboxHotkey = readHotboxHotkey;
  global.AEShared.writeHotboxHotkeyRequest = writeHotboxHotkeyRequest;
  global.AEShared.hotboxRequestExists = hotboxRequestExists;
  // 请求文件路径单点（面板热键轮询终止前用它做三态复核，避免 existsSync 折叠误报）
  global.AEShared.hotboxRequestPath = hotboxRequestPath;
  // 多实例标记读取/清理（不支持多实例；bridge.js 在鉴权不符/反复断线时读）
  global.AEShared.MULTI_INSTANCE_MARKER_FRESH_MS = MULTI_INSTANCE_MARKER_FRESH_MS;
  global.AEShared.getMultiInstanceMarkerPaths = getMultiInstanceMarkerPaths;
  global.AEShared.readMultiInstanceMarkerSync = readMultiInstanceMarkerSync;
  global.AEShared.readFreshMultiInstanceMarkerSync = readFreshMultiInstanceMarkerSync;
  global.AEShared.prepareMultiInstanceMarkerClearSync = prepareMultiInstanceMarkerClearSync;
  global.AEShared.clearMultiInstanceMarkerSync = clearMultiInstanceMarkerSync;
})(window);

