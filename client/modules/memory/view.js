(function (global) {

  // 记忆模块的提示走 AEShared.createStatusFacade()（内部转发全局 AEToast）。
  // 不再吃 agent 模块泄漏的全局 showStatus（其 #status 在 memory 视图下不可见）。
  var _statusFacade = null;
  function showStatus(message, type) {
    if (!_statusFacade && global.AEShared && typeof global.AEShared.createStatusFacade === 'function') {
      _statusFacade = global.AEShared.createStatusFacade();
    }
    if (_statusFacade) {
      _statusFacade.show(message, type);
    }
  }

  // 删除类确认统一走全局 showConfirm（原生 confirm 禁用）。showConfirm 缺席
  // （Agent app 未装载等异常装载态）或调用失败时不降级到原生 confirm：明确提示并
  // 取消本次删除（fail-closed，不留「没确认就删了」的路径）。
  function _askConfirm(title, message, type) {
    if (typeof global.showConfirm === 'function') {
      try {
        return Promise.resolve(global.showConfirm(title, message, type)).then(function (ok) {
          return !!ok;
        }, function () { return false; });
      } catch (e) {
        console.warn('[Memory] showConfirm 调用失败: ' + e);
      }
    }
    showStatus(AEI18n.t('确认弹窗不可用，已取消删除（请重启面板后重试）'), 'error');
    return Promise.resolve(false);
  }

  // getter：取值时才查词典，顶层只建形状、不触发翻译
  var TYPE_LABELS = {
    get lesson() { return AEI18n.t('经验'); },
    get project() { return AEI18n.t('项目'); },
    get preference() { return AEI18n.t('偏好'); },
    get rule() { return AEI18n.t('规则'); }
  };
  var SCOPE_LABELS = {
    get script() { return AEI18n.t('Script'); },
    get agent() { return AEI18n.t('Agent'); },
    get shader() { return AEI18n.t('Shader'); },
    get both() { return AEI18n.t('通用'); }
  };
  // 列表分组顺序，对齐 memoryRegistry 的 VALID_TYPES
  var GROUP_ORDER = ['lesson', 'project', 'preference'];

  function createMemoryView(controller, container) {
    var _ctrl = controller;
    var _el = container;
    var _expandedName = null;
    var _scopeFilter = 'all';
    var _activeTab = 'memories';
    var _ruleDrafts = new Map();
    var _editorTrigger = null;
    // 多选删除（管理模式）：_selectedNames 按 name 记录选中（跨过滤条件保留），
    // _filteredNames 缓存当前过滤结果（"全选"的作用域），由 refreshList 刷新
    var _selectMode = false;
    var _selectedNames = {};
    var _filteredNames = [];

    // DOM cache
    var _listEl = null;
    var _searchInput = null;
    var _editorEl = null;
    var _countEl = null;
    var _editingName = null;
    var _searchTimer = null;
    var _listSnapshot = [];
    var _lastSearch = '';
    var _searchDebounceMs = 250;

    function _escapeHtml(str) {
      if (!str) return '';
      return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // 时间戳（存储口径为 UTC ISO）→ 本地时间（YYYY-MM-DD HH:mm，对齐 agent 侧
    // fmtTime 风格）。未记录/不可解析回空串，调用方显示「未记录」
    function _formatStamp(iso) {
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      var pad = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    /**
     * 索引读失败态判据——失败态下条目集不可信，编辑/删除入口据此拒绝并回
     * 如实文案（与空态「记忆索引读取失败（可重启面板重试）」同口径），不尝试写盘。
     */
    function _indexReadFailedNow() {
      var registry = _ctrl.getRegistry();
      return !!(registry && typeof registry.isIndexReadFailed === 'function' && registry.isIndexReadFailed());
    }

    function _showIndexReadFailed(actionLabel) {
      showStatus(AEI18n.t('记忆索引读取失败（可重启面板重试），无法') + actionLabel + AEI18n.t('（未执行任何写盘）'), 'error');
    }

    /**
     * Escape a value for safe use in HTML attribute values (double-quoted).
     */
    function _escapeAttr(str) {
      if (!str) return '';
      return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    /**
     * Build the complete panel HTML
     */
    function _buildHtml() {
      var html = '';

      html += '<div class="memory-toolbar">';
      html += '<div class="memory-tabs">';
      html += AEI18n.html('<button class="memory-tab active" data-tab="memories" aria-pressed="true" id="memoryTabMemories">记忆</button>');
      html += AEI18n.html('<button class="memory-tab" data-tab="rules" aria-pressed="false" id="memoryTabRules">规则</button>');
      html += '</div>';
      html += '<div class="memory-search-wrap">';
      html += '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/></svg>';
      html += AEI18n.html('<input type="text" class="memory-search-input" id="memorySearchInput" aria-label="搜索记忆..." placeholder="搜索记忆...">');
      html += '</div>';
      html += '<div class="memory-toolbar-actions" id="memoryActions">';
      html += AEI18n.html('<button class="btn run" id="memoryNewBtn" title="新建记忆"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span>新建</span></button>');
      html += AEI18n.html('<button class="btn secondary" id="memoryManageBtn" title="管理"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 6 2 2 3-4m-5 9 2 2 3-4m3-5h10m-10 7h10M4 20h17"/></svg><span>管理</span></button>');
      html += AEI18n.html('<button class="btn secondary hidden" id="memorySelectAllBtn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4zm4 8 3 3 5-6"/></svg><span>全选</span></button>');
      html += AEI18n.html('<button class="btn danger hidden" id="memoryBatchDeleteBtn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7"/></svg><span>删除 (0)</span></button>');
      html += AEI18n.html('<button class="btn secondary hidden" id="memoryExitSelectBtn" title="取消"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg><span>取消</span></button>');
      html += '</div></div>';

      html += '<div class="memory-scope-filters" id="memoryScopeFilters">';
      html += AEI18n.html('<button class="memory-scope-btn active" data-scope="all" aria-pressed="true">全部</button>');
      html += '<button class="memory-scope-btn" data-scope="script" aria-pressed="false">Script</button>';
      html += '<button class="memory-scope-btn" data-scope="agent" aria-pressed="false">Agent</button>';
      html += '<button class="memory-scope-btn" data-scope="shader" aria-pressed="false">Shader</button>';
      html += AEI18n.html('<span class="memory-count" id="memoryCount" aria-live="polite">共 0 条记忆</span>');
      html += '</div>';

      // Editor modal
      html += '<div class="memory-modal-mask hidden" id="memoryEditorModal">';
      html += '<div class="memory-modal" role="dialog" aria-modal="true" aria-labelledby="memoryEditorTitle" data-fit-selects>';
      html += '<div class="memory-modal-head">';
      html += AEI18n.html('<span class="memory-modal-title" id="memoryEditorTitle">新建记忆</span>');
      html += '</div>';
      html += '<div class="memory-modal-body ae-scrollbar">';
      html += '<div class="memory-modal-row">';
      html += AEI18n.html('<label for="memoryEditName">名称</label>');
      html += AEI18n.html('<input type="text" id="memoryEditName" placeholder="例如：my-coding-style">');
      html += '</div>';
      html += '<div class="memory-modal-row">';
      html += AEI18n.html('<label for="memoryEditDesc">描述</label>');
      html += AEI18n.html('<input type="text" id="memoryEditDesc" placeholder="一句话描述">');
      html += '</div>';
      html += '<div class="memory-modal-row memory-inline-row">';
      html += AEI18n.html('<div class="memory-inline-field"><label for="memoryEditType">类型</label><select id="memoryEditType"></select></div>');
      html += AEI18n.html('<div class="memory-inline-field"><label for="memoryEditScope">作用域</label><select id="memoryEditScope"></select></div>');
      html += '</div>';
      html += '<div class="memory-modal-row">';
      html += AEI18n.html('<label for="memoryEditContent">正文 (Markdown)</label>');
      html += AEI18n.html('<textarea id="memoryEditContent" rows="6" class="ae-scrollbar" placeholder="记忆正文，支持 Markdown。用 [[名称]] 引用其他记忆"></textarea>');
      html += '</div>';
      html += '</div>';
      html += '<div class="memory-modal-footer">';
      html += AEI18n.html('<button class="btn secondary" id="memoryEditorCancel">取消</button>');
      html += AEI18n.html('<button class="btn run" id="memoryEditorSave">创建</button>');
      html += '</div>';
      html += '</div>';
      html += '</div>';

      // List container
      html += '<div class="memory-list ae-scrollbar" id="memoryList"></div>';

      return html;
    }

    /**
     * Extract [[link]] references from content (delegates to controller if available)
     */
    function _extractLinksFromContent(content) {
      if (_ctrl._extractLinks) {
        return _ctrl._extractLinks(content);
      }
      // Fallback
      var linkRegex = /\[\[([^\]]+)\]\]/g;
      var links = [];
      var match;
      while ((match = linkRegex.exec(content || '')) !== null) {
        var linkTarget = match[1].trim();
        var pipeIdx = linkTarget.indexOf('|');
        if (pipeIdx !== -1) {
          linkTarget = linkTarget.substring(0, pipeIdx).trim();
        }
        if (linkTarget && links.indexOf(linkTarget) === -1) links.push(linkTarget);
      }
      return links;
    }

    /**
     * Render a single memory row
     */
    function _renderMemoryRow(entry) {
      // 管理模式下不展开详情（行点击让位给选中切换）
      var isExpanded = _expandedName === entry.name && !_selectMode;
      var isSelected = _selectMode && _selectedNames[entry.name] === true;
      var nameAttr = _escapeAttr(entry.name);
      var html = '<div class="memory-row' + (isSelected ? ' selected' : '') + (isExpanded ? ' expanded' : '') + '" data-name="' + nameAttr + '">';
      var state = _selectMode ? 'aria-pressed="' + isSelected + '"' : 'aria-expanded="' + isExpanded + '"';
      html += '<button type="button" class="memory-row-header" ' + state + '>';
      if (_selectMode) {
        html += '<span class="memory-row-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg></span>';
      } else {
        html += '<svg class="memory-row-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
      }
      var scope = entry.scope || 'both';
      html += '<span class="memory-row-copy"><span class="memory-row-title">';
      html += '<span class="memory-row-name" title="' + nameAttr + '">' + _escapeHtml(entry.name) + '</span>';
      html += '<span class="memory-scope-badge memory-scope-' + _escapeAttr(scope) + '">' + _escapeHtml(SCOPE_LABELS[scope] || scope) + '</span>';
      var linksCount = (entry.links && entry.links.length) || 0;
      var backlinksCount = (entry.backlinks && entry.backlinks.length) || 0;
      if (linksCount > 0 || backlinksCount > 0) {
        var relText = (linksCount > 0 ? '↗' + linksCount : '') + (backlinksCount > 0 ? ' ↖' + backlinksCount : '');
        var hint = AEI18n.t('引用 {out} 条 / 被引用 {in} 条', { out: linksCount, in: backlinksCount });
        html += '<span class="memory-rel-badge" title="' + _escapeAttr(hint) + '">' + _escapeHtml(relText) + '</span>';
      }
      html += '</span>';
      html += '<span class="memory-row-desc" title="' + _escapeAttr(entry.description) + '">' + _escapeHtml(entry.description) + '</span>';
      html += '</span></button>';
      if (!_selectMode) {
        var editLabel = _escapeAttr(AEI18n.t('编辑'));
        var deleteLabel = _escapeAttr(AEI18n.t('删除'));
        html += '<div class="memory-row-actions">';
        html += '<button class="memory-edit-btn" data-name="' + nameAttr + '" type="button" aria-label="' + editLabel + ' · ' + nameAttr + '" title="' + editLabel + '">'
          + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z"/></svg></button>';
        html += '<button class="memory-delete-btn" data-name="' + nameAttr + '" type="button" aria-label="' + deleteLabel + ' · ' + nameAttr + '" title="' + deleteLabel + '">'
          + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7"/></svg></button>';
        html += '</div>';
      }

      // Expanded detail
      if (isExpanded) {
        html += '<div class="memory-row-body">';
        // 时间标注行：创建/修改（标时间戳上线前建的旧条目无记录，如实显示「未记录」）
        html += AEI18n.html('<div class="memory-row-times">创建：') + (_escapeHtml(_formatStamp(entry.created)) || AEI18n.t('未记录'))
          + AEI18n.t(' · 更新：') + (_escapeHtml(_formatStamp(entry.updated)) || AEI18n.t('未记录')) + '</div>';
        html += '<pre class="memory-content-preview ae-scrollbar">' + _escapeHtml(entry.content || AEI18n.t('（无正文）')) + '</pre>';

        var links = entry.links || [];
        var backlinks = entry.backlinks || [];
        html += '<div class="memory-links">';
        html += AEI18n.html('<span class="memory-links-label">引用：</span>');
        if (links.length > 0) {
          for (var l = 0; l < links.length; l++) {
            html += '<button type="button" class="memory-link-tag" data-name="' + _escapeAttr(links[l]) + '">' + _escapeHtml(links[l]) + '</button>';
          }
        } else {
          html += AEI18n.html('<span class="memory-links-none">无</span>');
        }
        html += AEI18n.html('<span class="memory-links-label">被引用：</span>');
        if (backlinks.length > 0) {
          for (var b = 0; b < backlinks.length; b++) {
            html += '<button type="button" class="memory-link-tag" data-name="' + _escapeAttr(backlinks[b]) + '">' + _escapeHtml(backlinks[b]) + '</button>';
          }
        } else {
          html += AEI18n.html('<span class="memory-links-none">无</span>');
        }
        html += '</div>';
        html += '</div>';
      }

      html += '</div>';
      return html;
    }

    /**
     * 客户端搜索：空格分隔多词 AND 匹配（registry.search 为 OR 排序，此处更严格）
     */
    function _matchesSearchText(entry, searchText) {
      if (!searchText) return true;
      var words = searchText.toLowerCase().split(/\s+/).filter(function (w) { return w.length > 0; });
      if (words.length === 0) return true;
      var haystack = (entry.name + ' ' + entry.description + ' ' + (entry.content || '')).toLowerCase();
      for (var w = 0; w < words.length; w++) {
        if (haystack.indexOf(words[w]) === -1) return false;
      }
      return true;
    }

    function _updateRuleStatus(editor) {
      var scope = editor.getAttribute('data-scope');
      var dirty = editor.value !== editor.defaultValue.replace(/\r\n?/g, '\n');
      if (dirty) _ruleDrafts.set(scope, editor.value);
      else _ruleDrafts.delete(scope);
      var card = editor.parentElement;
      card.classList.toggle('dirty', dirty);
      var status = card.querySelector('.memory-rule-status');
      var count = editor.value ? editor.value.length + AEI18n.t(' 字符') : AEI18n.t('未设置');
      status.textContent = dirty ? AEI18n.t('未保存') + ' · ' + count : count;
    }

    // 注册表会原地更新条目。单行操作前核对上次显示的内容和筛选条件。
    function _syncListIfNeeded() {
      var registry = _ctrl.getRegistry();
      var all = registry ? registry.getAll() : [];
      var searchText = _searchInput ? _searchInput.value.trim() : '';
      var changed = searchText !== _lastSearch || all.length !== _listSnapshot.length || all.some(function (entry, i) {
        var old = _listSnapshot[i];
        return old.name !== entry.name || old.scope !== entry.scope || old.type !== entry.type ||
          old.updated !== entry.updated || old.content !== entry.content || old.description !== entry.description;
      });
      if (changed) refreshList();
      return changed;
    }

    function refreshList() {
      if (!_listEl) return;
      if (_searchTimer) {
        clearTimeout(_searchTimer);
        _searchTimer = null;
      }
      var registry = _ctrl.getRegistry();
      var all = registry ? registry.getAll() : [];
      var searchText = _searchInput ? _searchInput.value.trim() : '';

      // Rule tab — 就地编辑（textarea 直接在卡片内，不再弹窗）
      if (_activeTab === 'rules') {
        var html = '';
        var scopes = ['script', 'agent', 'shader'];
        var ruleValues = {};
        for (var s = 0; s < scopes.length; s++) {
          if (_scopeFilter !== 'all' && _scopeFilter !== scopes[s]) continue;
          var rule = registry && registry.getRule ? registry.getRule(scopes[s]) : null;
          ruleValues[scopes[s]] = rule ? (rule.content || '') : '';
          var scopeName = SCOPE_LABELS[scopes[s]] || scopes[s];
          var placeholder = AEI18n.t('输入 ') + scopeName + AEI18n.t(' 模式行为规则...');
          html += '<div class="memory-rule-card">';
          html += '<div class="memory-rule-header">';
          html += '<label class="memory-scope-badge memory-scope-' + scopes[s] + '" for="memoryRule-' + scopes[s] + '">' + _escapeHtml(scopeName) + '</label>';
          html += '<span class="memory-rule-status"></span>';
          html += '<button class="btn memory-rule-save-btn" data-scope="' + scopes[s] + '">' + AEI18n.t('保存') + '</button>';
          html += '</div>';
          html += '<textarea class="memory-rule-editor ae-scrollbar" id="memoryRule-' + scopes[s] + '" data-scope="' + scopes[s] + '" placeholder="' + _escapeAttr(placeholder) + '"></textarea>';
          html += '</div>';
        }
        _listEl.innerHTML = html || AEI18n.html('<div class="memory-empty">暂无规则</div>');
        if (_countEl) _countEl.textContent = '';
        // 规则页无多选语义：清空过滤缓存并同步工具栏（批量按钮隐藏）
        _filteredNames = [];
        _updateSelectToolbar();
        // 每个作用域单独保留草稿，切换页签不写入规则。
        var editors = _listEl.querySelectorAll('.memory-rule-editor');
        for (var ri = 0; ri < editors.length; ri++) {
          var editor = editors[ri];
          var ruleScope = editor.getAttribute('data-scope');
          editor.defaultValue = ruleValues[ruleScope];
          if (_ruleDrafts.has(ruleScope)) editor.value = _ruleDrafts.get(ruleScope);
          _updateRuleStatus(editor);
          editor.addEventListener('input', function () { _updateRuleStatus(this); });
        }
        var ruleSaveBtns = _listEl.querySelectorAll('.memory-rule-save-btn');
        for (var rs = 0; rs < ruleSaveBtns.length; rs++) {
          ruleSaveBtns[rs].addEventListener('click', function () {
            var scope = this.getAttribute('data-scope');
            var ta = _listEl.querySelector('.memory-rule-editor[data-scope="' + scope + '"]');
            if (!ta) return;
            var ok = _ctrl.getRegistry().setRule(scope, ta.value);
            if (!ok) { showStatus(AEI18n.t('保存规则失败'), 'error'); return; }
            _ruleDrafts.delete(scope);
            ta.defaultValue = ta.value;
            showStatus((SCOPE_LABELS[scope] || scope) + AEI18n.t(' 模式规则已保存'), 'success');
            var card = ta.parentElement;
            if (card) {
              card.classList.remove('dirty');
              var statusEl = card.querySelector('.memory-rule-status');
              if (statusEl) statusEl.textContent = ta.value ? (ta.value.length + AEI18n.t(' 字符')) : AEI18n.t('未设置');
            }
          });
        }
        return;
      }

      // Filter by scope
      _lastSearch = searchText;
      _listSnapshot = all.map(function (entry) {
        return { name: entry.name, type: entry.type, scope: entry.scope,
          updated: entry.updated, content: entry.content, description: entry.description };
      });
      if (_selectMode) {
        var present = new Set(all.map(entry => entry.name));
        Object.keys(_selectedNames).forEach(function (name) {
          if (!present.has(name)) delete _selectedNames[name];
        });
      }
      var filtered = all;
      if (_scopeFilter !== 'all') {
        filtered = [];
        for (var i = 0; i < all.length; i++) {
          var s = all[i].scope || 'both';
          if (s === _scopeFilter || s === 'both') filtered.push(all[i]);
        }
      }
      // Filter by search text (multi-word AND；在 scope 过滤结果之上叠加)
      if (searchText) {
        var searched = [];
        for (var i = 0; i < filtered.length; i++) {
          if (_matchesSearchText(filtered[i], searchText)) {
            searched.push(filtered[i]);
          }
        }
        filtered = searched;
      }

      // 缓存过滤结果名列表："全选"按钮的作用域（管理模式下跨搜索/scope 切换保留已选）
      _filteredNames = [];
      for (var fn = 0; fn < filtered.length; fn++) _filteredNames.push(filtered[fn].name);

      if (filtered.length === 0) {
        // 索引读失败（registry 重试后仍失败）时空态如实说明，不显示
        // 「暂无记忆。点击 + 新建」——数据仍在磁盘上，误导文案会诱导用户重建
        var indexReadFailed = !searchText && registry
          && typeof registry.isIndexReadFailed === 'function'
          && !!registry.isIndexReadFailed();
        _listEl.innerHTML = '<div class="memory-empty">'
          + (searchText ? AEI18n.t('无匹配结果')
            : (indexReadFailed ? AEI18n.t('记忆索引读取失败（可重启面板重试）') : AEI18n.t('暂无记忆。点击 "+ 新建" 创建一条吧。')))
          + '</div>';
      } else {
        var html = '';
        // 按 type 分组渲染（顺序对齐 VALID_TYPES：经验/项目/偏好），空分组不渲染；
        // 未知类型（手改 frontmatter 等旁路数据）归入尾部"其他"组
        var groups = Object.create(null);
        var extraTypes = [];
        for (var i = 0; i < filtered.length; i++) {
          var t = filtered[i].type;
          if (GROUP_ORDER.indexOf(t) === -1 && extraTypes.indexOf(t) === -1) extraTypes.push(t);
          if (!groups[t]) groups[t] = [];
          groups[t].push(filtered[i]);
        }
        var renderGroup = function (type, entries) {
          html += '<div class="memory-group-header">';
          html += '<span class="memory-group-title">' + _escapeHtml(TYPE_LABELS[type] || type) + '</span>';
          html += '<span class="memory-group-count">' + entries.length + '</span>';
          html += '</div>';
          for (var g = 0; g < entries.length; g++) {
            html += _renderMemoryRow(entries[g]);
          }
        };
        for (var gi = 0; gi < GROUP_ORDER.length; gi++) {
          if (groups[GROUP_ORDER[gi]]) renderGroup(GROUP_ORDER[gi], groups[GROUP_ORDER[gi]]);
        }
        for (var xi = 0; xi < extraTypes.length; xi++) {
          if (groups[extraTypes[xi]]) renderGroup(extraTypes[xi], groups[extraTypes[xi]]);
        }
        _listEl.innerHTML = html;
      }

      if (_countEl) {
        _countEl.textContent = AEI18n.t('共 ') + all.length + AEI18n.t(' 条记忆') + (searchText || _scopeFilter !== 'all' ? AEI18n.t('（显示 ') + filtered.length + AEI18n.t(' 条）') : '');
      }

      _bindRowEvents();
      _updateSelectToolbar();
    }

    function _replaceRow(row) {
      var entry = _ctrl.getRegistry().get(row.getAttribute('data-name'));
      if (!entry) {
        refreshList();
        return null;
      }
      var wrapper = document.createElement('div');
      wrapper.innerHTML = _renderMemoryRow(entry);
      var next = wrapper.firstElementChild;
      row.replaceWith(next);
      _bindRowEvents(next);
      return next;
    }

    function _bindRowEvents(root) {
      if (!_listEl) return;
      root = root || _listEl;

      // Click header → toggle expand（管理模式下 → toggle select）
      var headers = root.querySelectorAll('.memory-row-header');
      for (var i = 0; i < headers.length; i++) {
        (function (header) {
          header.addEventListener('click', function () {
            var name = header.parentElement.getAttribute('data-name');
            var current = header;
            if (_syncListIfNeeded()) {
              current = Array.from(_listEl.querySelectorAll('.memory-row-header')).find(function (el) {
                return el.parentElement.getAttribute('data-name') === name;
              });
              if (!current) return;
              current.focus({ preventScroll: true });
            }
            // 管理模式：整行点击切换选中，不展开
            if (_selectMode) {
              _toggleSelect(name);
              var selected = _selectedNames[name] === true;
              current.parentElement.classList.toggle('selected', selected);
              current.setAttribute('aria-pressed', String(selected));
              return;
            }
            var row = current.parentElement;
            var start = row.getBoundingClientRect().top;
            var previous = _listEl.querySelector('.memory-row.expanded');
            _expandedName = (_expandedName === name) ? null : name;
            if (previous && previous !== row && !_replaceRow(previous)) return;
            var next = _replaceRow(row);
            if (!next) return;
            _listEl.scrollTop += next.getBoundingClientRect().top - start;
            var nextHeader = next.querySelector('.memory-row-header');
            nextHeader.focus({ preventScroll: true });
            nextHeader.scrollIntoView({ block: 'nearest' });
          });
        })(headers[i]);
      }

      // Edit button
      var editBtns = root.querySelectorAll('.memory-edit-btn');
      for (var j = 0; j < editBtns.length; j++) {
        editBtns[j].addEventListener('click', function (e) {
          e.stopPropagation();
          showEditor(this.getAttribute('data-name'));
        });
      }

      // Delete button
      var deleteBtns = root.querySelectorAll('.memory-delete-btn');
      for (var k = 0; k < deleteBtns.length; k++) {
        deleteBtns[k].addEventListener('click', function (e) {
          e.stopPropagation();
          _confirmDelete(this.getAttribute('data-name'));
        });
      }

      // Link tag click → expand that memory and scroll it into view
      var linkTags = root.querySelectorAll('.memory-link-tag');
      for (var l = 0; l < linkTags.length; l++) {
        linkTags[l].addEventListener('click', function (e) {
          e.stopPropagation();
          var target = this.getAttribute('data-name');
          _expandedName = target;
          refreshList();
          // 重绘后定位目标行：列表较长时目标可能在视口外，只展开不滚动等于没跳转。
          // target 原样拼进属性选择器，[[x"y]] 等含引号/反斜杠的链接目标会拼出
          // 非法 selector，querySelector 直接抛未捕获 DOMException。改为遍历行做
          // data-name 属性值全等匹配，完全绕开 selector 解析。
          var rows = _listEl.querySelectorAll('.memory-row');
          var row = null;
          for (var ri = 0; ri < rows.length; ri++) {
            if (rows[ri].getAttribute('data-name') === target) { row = rows[ri]; break; }
          }
          if (row && typeof row.scrollIntoView === 'function') {
            if (row.querySelector) row.querySelector('.memory-row-header').focus({ preventScroll: true });
            row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          }
        });
      }
    }

    /**
     * Show editor (create mode if editName is null, edit mode otherwise)
     */
    function showEditor(editName) {
      if (!_editorEl) return;
      _editingName = editName || null;

      var titleEl = document.getElementById('memoryEditorTitle');
      var nameInput = document.getElementById('memoryEditName');
      var descInput = document.getElementById('memoryEditDesc');
      var typeSelect = document.getElementById('memoryEditType');
      var scopeSelect = document.getElementById('memoryEditScope');
      var contentArea = document.getElementById('memoryEditContent');
      var saveBtn = document.getElementById('memoryEditorSave');

      if (editName) {
        if (titleEl) titleEl.textContent = AEI18n.t('编辑记忆');
        if (saveBtn) saveBtn.textContent = AEI18n.t('保存');
        var entry = _ctrl.getRegistry().get(editName);
        if (entry) {
          if (nameInput) { nameInput.value = entry.name; nameInput.disabled = true; nameInput.style.opacity = '0.6'; }
          if (descInput) descInput.value = entry.description || '';
          if (typeSelect) typeSelect.value = entry.type || 'project';
          if (scopeSelect) scopeSelect.value = entry.scope || 'both';
          if (contentArea) contentArea.value = entry.content || '';
        } else {
          _editingName = null;
          hideEditor();
          // 索引读失败态下"不存在"是误诊——条目可能就在磁盘上未载入
          if (_indexReadFailedNow()) {
            _showIndexReadFailed(AEI18n.t('编辑记忆「{name}」', { name: editName }));
          } else {
            showStatus(AEI18n.t('记忆 [') + editName + AEI18n.t('] 不存在'), 'error');
          }
          return;
        }
      } else {
        if (titleEl) titleEl.textContent = AEI18n.t('新建记忆');
        if (saveBtn) saveBtn.textContent = AEI18n.t('创建');
        if (nameInput) { nameInput.value = ''; nameInput.disabled = false; nameInput.style.opacity = '1'; }
        if (descInput) descInput.value = '';
        if (typeSelect) typeSelect.value = 'project';
        if (scopeSelect) scopeSelect.value = 'both';
        if (contentArea) contentArea.value = '';
      }

      _editorTrigger = document.activeElement;
      _editorEl.classList.remove('hidden');
      if (typeof global.refreshCustomSelect === 'function') {
        if (typeSelect) global.refreshCustomSelect(typeSelect);
        if (scopeSelect) global.refreshCustomSelect(scopeSelect);
      }
      var focusEl = editName ? descInput : nameInput;
      if (focusEl && focusEl.focus) {
        focusEl.focus({ preventScroll: true });
        if (focusEl.setSelectionRange) focusEl.setSelectionRange(0, 0);
      }
      var editorBody = _editorEl.querySelector('.memory-modal-body');
      if (editorBody) editorBody.scrollTop = 0;
    }

    function hideEditor() {
      if (!_editorEl) return;
      _editingName = null;
      _editorEl.classList.add('hidden');
      if (_editorTrigger && _editorTrigger.isConnected) _editorTrigger.focus({ preventScroll: true });
      _editorTrigger = null;
    }

    /**
     * Save the editor form
     */
    function _saveEditor() {
      var nameInput = document.getElementById('memoryEditName');
      var descInput = document.getElementById('memoryEditDesc');
      var typeSelect = document.getElementById('memoryEditType');
      var scopeSelect = document.getElementById('memoryEditScope');
      var contentArea = document.getElementById('memoryEditContent');

      var name = nameInput ? nameInput.value.trim() : '';
      var desc = descInput ? descInput.value.trim() : '';
      var type = typeSelect ? typeSelect.value : 'project';
      var scope = scopeSelect ? scopeSelect.value : 'both';
      var content = contentArea ? contentArea.value : '';

      if (!name) { showStatus(AEI18n.t('请输入记忆名称'), 'error'); return; }
      if (!desc) { showStatus(AEI18n.t('请输入描述'), 'error'); return; }

      // Validate name format (auto-lowercase first)
      name = name.toLowerCase();
      if (!_editingName && !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
        showStatus(AEI18n.t('名称格式无效。请用小写字母+连字符，例如 my-style'), 'error');
        return;
      }

      var registry = _ctrl.getRegistry();
      // 收集 add/update 透传的降级告警（INDEX_UPDATE_FAILED 等）——
      // 只判 ok 会把「文件已写、索引未收录」吞成纯成功，条目重启后从列表消失。
      var saveWarning = null;
      var saveWarningName = '';

      if (_editingName) {
        // 失败态入口闸门——registry.update 在 _map 未载入时会误报 NOT_FOUND，
        // 如实说明失败态并保持编辑器内容不丢，不尝试写盘
        if (_indexReadFailedNow()) { _showIndexReadFailed(AEI18n.t('更新记忆「{name}」', { name: _editingName })); return; }
        var partial = {};
        var oldEntry = registry.get(_editingName);
        if (oldEntry) {
          if (desc !== oldEntry.description) partial.description = desc;
          // type 为空串时不提交：历史遗留 'rule' 类型条目在下拉中无匹配项（value 变空），
          // 提交空串会被 update() 判 INVALID_TYPE；不触碰则其余字段正常保存，手选合法类型可迁移
          if (type && type !== oldEntry.type) partial.type = type;
          if (scope !== oldEntry.scope) partial.scope = scope;
          if (content !== oldEntry.content) partial.content = content;
        }
        if (Object.keys(partial).length === 0) {
          partial.description = desc;
        }
        var result = registry.update(_editingName, partial);
        if (!result.ok) { showStatus(AEI18n.t('更新失败：') + result.error, 'error'); return; }
        if (result.warning) { saveWarning = result.warning; saveWarningName = _editingName; }
      } else {
        var links = _extractLinksFromContent(content);
        var newEntry = { name: name, description: desc, type: type, scope: scope, content: content, links: links, backlinks: [], filePath: 'memories/' + name + '.md' };
        var result2 = registry.add(newEntry);
        if (!result2.ok) {
          if (result2.error && result2.error.indexOf('DUPLICATE') === 0) {
            showStatus(AEI18n.punct('「', '"', '「', '„', '“', '« ', '«') + name + AEI18n.t('」已存在，请换个名称'), 'error');
          } else {
            showStatus(AEI18n.t('创建失败：') + result2.error, 'error');
          }
          return;
        }
        if (result2.warning) { saveWarning = result2.warning; saveWarningName = name; }
      }

      // warning 分支补警示 toast（经 showStatus→AEToast，文案对照 bootstrap
      // 工具侧 ⚠️ 告警风格）——降级成功也要让用户知道条目未入索引
      if (saveWarning) {
        showStatus(AEI18n.t('⚠️ 记忆 [') + saveWarningName + AEI18n.t('] 已写入文件，但索引更新失败（') + saveWarning + AEI18n.t('），重启后可能从列表消失'), 'warn');
      }

      hideEditor();
      refreshList();
    }

    // ── 多选删除（管理模式）──

    /** 进入管理模式：清空选中与展开态（展开让位给复选框） */
    function _enterSelectMode() {
      _selectMode = true;
      _selectedNames = {};
      _expandedName = null;
      refreshList();
    }

    /** 退出管理模式并清空选中 */
    function _exitSelectMode() {
      _selectMode = false;
      _selectedNames = {};
      refreshList();
    }

    /** 切换单条选中（管理模式下整行/复选框点击） */
    function _toggleSelect(name) {
      if (!name) return;
      if (_selectedNames[name] === true) delete _selectedNames[name];
      else _selectedNames[name] = true;
      _updateSelectToolbar();
    }

    function _allFilteredSelected() {
      return _filteredNames.length > 0 && _filteredNames.every(name => _selectedNames[name] === true);
    }

    // 取消针对按钮所对应的可见集合。新增选择必须同时符合点击时显示的列表和当前筛选。
    function _toggleSelectAll() {
      var displayed = _filteredNames;
      var cancel = _allFilteredSelected();
      var changed = _syncListIfNeeded();
      if (cancel) {
        displayed.forEach(name => { delete _selectedNames[name]; });
      } else {
        var visible = changed ? new Set(displayed) : null;
        _filteredNames.forEach(name => {
          if (!visible || visible.has(name)) _selectedNames[name] = true;
        });
      }
      refreshList();
    }

    /** 批量删除选中记忆：确认后逐条 remove，部分失败如实汇报（对齐素材库批量删除） */
    function _confirmBatchDelete() {
      _syncListIfNeeded();
      var names = Object.keys(_selectedNames);
      if (names.length === 0) return;

      function doBatchDelete() {
        // 失败态不逐条尝试写盘——一次性如实说明（各条都会命中 NOT_FOUND 假象）
        if (_indexReadFailedNow()) { _showIndexReadFailed(AEI18n.t('删除选中的记忆')); return; }
        var registry = _ctrl.getRegistry();
        var okCount = 0;
        var failCount = 0;
        // 如实收 warning（文件已删、索引更新失败 → 重启后列表可能复活指向缺失文件的
        // 条目）。批量删除与单条删除同走 warning 通道。
        var warnNames = [];
        for (var i = 0; i < names.length; i++) {
          var result = registry.remove(names[i]);
          if (result.ok) { okCount++; if (result.warning) warnNames.push(names[i]); }
          else failCount++;
        }
        // 删除动作已发生：退出管理模式、清空选中并刷新
        _selectMode = false;
        _selectedNames = {};
        _expandedName = null;
        refreshList();
        if (failCount > 0) {
          showStatus(AEI18n.t('删除完成（') + okCount + AEI18n.t(' 成功，') + failCount + AEI18n.t(' 失败）'), 'error');
        } else if (warnNames.length > 0) {
          showStatus(AEI18n.t('已删除 ') + okCount + AEI18n.t(' 条记忆，但 ') + warnNames.length + AEI18n.t(' 条的索引更新失败（重启后可能重新出现）：')
            + warnNames.slice(0, 3).join(AEI18n.punct('、', ', ', '、')) + (warnNames.length > 3 ? AEI18n.t(' 等') : ''), 'warn');
        } else {
          showStatus(AEI18n.t('已删除 ') + okCount + AEI18n.t(' 条记忆'), 'success');
        }
      }

      _askConfirm(AEI18n.t('批量删除'), AEI18n.t('确定要删除选中的 ') + names.length + AEI18n.t(' 条记忆吗？此操作不可恢复。'), 'confirm').then(function (ok) {
        if (!ok) return;
        doBatchDelete();
      });
    }

    /** 同步工具栏按钮显隐/文案/禁用态（refreshList 内调用，幂等） */
    function _setActionLabel(button, text) {
      button.title = text;
      var label = button.querySelector('span');
      if (label) label.textContent = text;
    }

    function _updateSelectToolbar() {
      var isRules = _activeTab === 'rules';
      var hasEntries = _listSnapshot.length > 0;
      // 常规态（记忆页 + 非管理）：新建/管理；管理态：全选/删除/取消
      var showNormal = !_selectMode && !isRules;
      var showBatch = _selectMode && !isRules;

      var newBtn = document.getElementById('memoryNewBtn');
      var manageBtn = document.getElementById('memoryManageBtn');
      var selectAllBtn = document.getElementById('memorySelectAllBtn');
      var deleteBtn = document.getElementById('memoryBatchDeleteBtn');
      var exitBtn = document.getElementById('memoryExitSelectBtn');

      if (newBtn) newBtn.classList.toggle('hidden', !showNormal);
      // 无任何条目时管理无意义，直接隐藏
      if (manageBtn) manageBtn.classList.toggle('hidden', !showNormal || !hasEntries);
      if (selectAllBtn) selectAllBtn.classList.toggle('hidden', !showBatch);
      if (deleteBtn) deleteBtn.classList.toggle('hidden', !showBatch);
      if (exitBtn) exitBtn.classList.toggle('hidden', !showBatch);

      var selectedCount = Object.keys(_selectedNames).length;
      if (deleteBtn) {
        _setActionLabel(deleteBtn, AEI18n.t('删除 (') + selectedCount + ')');
        if (deleteBtn.dataset) deleteBtn.dataset.count = String(selectedCount);
        deleteBtn.disabled = selectedCount === 0;
      }
      if (selectAllBtn) {
        var allSelected = _allFilteredSelected();
        _setActionLabel(selectAllBtn, allSelected ? AEI18n.t('取消全选') : AEI18n.t('全选'));
        selectAllBtn.classList.toggle('all-selected', allSelected);
        selectAllBtn.disabled = _filteredNames.length === 0;
      }
    }

    function _confirmDelete(name) {
      _askConfirm(AEI18n.t('删除记忆'), AEI18n.t('确定要删除记忆「') + name + AEI18n.t('」吗？此操作不可恢复。'), 'confirm').then(function(ok) {
        if (!ok) return;
        doDelete();
      });
      function doDelete() {
        // 与批量删除同款——失败态如实说明而非"删除失败：NOT_FOUND"
        if (_indexReadFailedNow()) { _showIndexReadFailed(AEI18n.t('删除记忆「{name}」', { name: name })); return; }
        var result = _ctrl.getRegistry().remove(name);
        if (!result.ok) { showStatus(AEI18n.t('删除失败：') + result.error, 'error'); return; }
        // 与批量删除路径一致：文件已删但索引行清理失败时提示；
        // 索引残留会在重启后表现为指向缺失文件的条目。
        if (result.warning) {
          showStatus(AEI18n.t('⚠️ 记忆 [') + name + AEI18n.t('] 已删除，但索引更新失败（') + result.warning
            + AEI18n.t('），重启后列表可能出现指向缺失文件的条目'), 'warn');
        }
        _expandedName = null;
        refreshList();
      }
    }

    /**
     * Bind toolbar/editor events
     */
    function _bindEvents() {
      _searchInput = document.getElementById('memorySearchInput');
      if (_searchInput) {
        _searchInput.addEventListener('input', function () {
          // Debounce search
          if (_searchTimer) clearTimeout(_searchTimer);
          _searchTimer = setTimeout(function () {
            _searchTimer = null;
            refreshList();
          }, _searchDebounceMs);
        });
        _searchInput.addEventListener('keydown', function (e) {
          if (e.key !== 'Escape' || !_searchInput.value || e.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          clearTimeout(_searchTimer);
          _searchTimer = null;
          _searchInput.value = '';
          refreshList();
        });
      }

      var newBtn = document.getElementById('memoryNewBtn');
      if (newBtn) newBtn.addEventListener('click', function () { showEditor(null); });

      // 管理模式（多选删除）
      var manageBtn = document.getElementById('memoryManageBtn');
      if (manageBtn) manageBtn.addEventListener('click', function () { _enterSelectMode(); });
      var selectAllBtn = document.getElementById('memorySelectAllBtn');
      if (selectAllBtn) selectAllBtn.addEventListener('click', function () { _toggleSelectAll(); });
      var batchDeleteBtn = document.getElementById('memoryBatchDeleteBtn');
      if (batchDeleteBtn) batchDeleteBtn.addEventListener('click', function () { _confirmBatchDelete(); });
      var exitSelectBtn = document.getElementById('memoryExitSelectBtn');
      if (exitSelectBtn) exitSelectBtn.addEventListener('click', function () { _exitSelectMode(); });

      var cancelBtn = document.getElementById('memoryEditorCancel');
      if (cancelBtn) cancelBtn.addEventListener('click', function () { hideEditor(); });

      var saveBtn = document.getElementById('memoryEditorSave');
      if (saveBtn) saveBtn.addEventListener('click', function () { _saveEditor(); });
      if (_editorEl) _editorEl.addEventListener('keydown', function (e) {
        if (e.isComposing || e.defaultPrevented) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          hideEditor();
        } else if (e.key === 'Tab') {
          var fields = _editorEl.querySelectorAll('input:enabled, button:enabled, textarea:enabled');
          var first = fields[0], last = fields[fields.length - 1];
          if ((e.shiftKey && e.target === first) || (!e.shiftKey && e.target === last)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          }
        }
      });

      // Scope filter buttons
      var scopeBtns = document.querySelectorAll('#memoryScopeFilters .memory-scope-btn');
      for (var s = 0; s < scopeBtns.length; s++) {
        scopeBtns[s].addEventListener('click', function () {
          var btns = document.querySelectorAll('#memoryScopeFilters .memory-scope-btn');
          for (var b = 0; b < btns.length; b++) {
            btns[b].classList.toggle('active', btns[b] === this);
            btns[b].setAttribute('aria-pressed', String(btns[b] === this));
          }
          _scopeFilter = this.getAttribute('data-scope') || 'all';
          _listEl.scrollTop = 0;
          refreshList();
        });
      }

      // Tab switching
      var tabBtns = document.querySelectorAll('.memory-tab');
      for (var t = 0; t < tabBtns.length; t++) {
        tabBtns[t].addEventListener('click', function () {
          if (_activeTab === this.getAttribute('data-tab')) return;
          clearTimeout(_searchTimer);
          _searchTimer = null;
          var allTabs = document.querySelectorAll('.memory-tab');
          for (var tb = 0; tb < allTabs.length; tb++) {
            allTabs[tb].classList.toggle('active', allTabs[tb] === this);
            allTabs[tb].setAttribute('aria-pressed', String(allTabs[tb] === this));
          }
          _activeTab = this.getAttribute('data-tab') || 'memories';
          _listEl.scrollTop = 0;
          if (_activeTab === 'rules') {
            _scopeFilter = 'all';
            // 规则页无条目多选语义，进页即退出管理模式
            _selectMode = false;
            _selectedNames = {};
          }
          // scope 按钮高亮与 _scopeFilter 同步：进规则页会重置为 all，
          // 不同步则返回记忆页时残留旧高亮（如 Agent 亮着却显示全部）
          var syncBtns = document.querySelectorAll('#memoryScopeFilters .memory-scope-btn');
          for (var sb = 0; sb < syncBtns.length; sb++) {
            syncBtns[sb].classList.toggle('active', (syncBtns[sb].getAttribute('data-scope') || 'all') === _scopeFilter);
            syncBtns[sb].setAttribute('aria-pressed', String(syncBtns[sb].classList.contains('active')));
          }
          var isRules = _activeTab === 'rules';
          // newBtn 显隐已移交 _updateSelectToolbar（refreshList 内调用，同时接管管理模式切换）
          var searchWrap = document.querySelector('.memory-search-wrap');
          var scopeFilters = document.getElementById('memoryScopeFilters');
          var actions = document.getElementById('memoryActions');
          if (actions) actions.classList.toggle('hidden', isRules);
          if (searchWrap) searchWrap.style.display = isRules ? 'none' : '';
          if (scopeFilters) scopeFilters.style.display = isRules ? 'none' : '';
          refreshList();
        });
      }
    }

    return {
      render: function () {
        if (_el) _el.innerHTML = _buildHtml();

        // 动态填充 select option（避免 Chrome 88 CEF 静态 <option> bug）
        var typeSelect = document.getElementById('memoryEditType');
        if (typeSelect) {
          var typeOptions = [
            { value: 'lesson', label: AEI18n.t('经验') },
            { value: 'project', label: AEI18n.t('项目') },
            { value: 'preference', label: AEI18n.t('偏好') }
          ];
          for (var ti = 0; ti < typeOptions.length; ti++) {
            var tOpt = document.createElement('option');
            tOpt.value = typeOptions[ti].value;
            tOpt.textContent = typeOptions[ti].label;
            typeSelect.appendChild(tOpt);
          }
        }

        var scopeSelect = document.getElementById('memoryEditScope');
        if (scopeSelect) {
          var scopeOptions = [
            { value: 'both', label: AEI18n.t('通用') },
            { value: 'script', label: 'Script' },
            { value: 'agent', label: 'Agent' },
            { value: 'shader', label: 'Shader' }
          ];
          for (var si = 0; si < scopeOptions.length; si++) {
            var sOpt = document.createElement('option');
            sOpt.value = scopeOptions[si].value;
            sOpt.textContent = scopeOptions[si].label;
            scopeSelect.appendChild(sOpt);
          }
        }

        _listEl = document.getElementById('memoryList');
        _editorEl = document.getElementById('memoryEditorModal');
        _countEl = document.getElementById('memoryCount');
        _bindEvents();
        refreshList();
        console.log('[MemoryView] render done');
      },
      refreshList: refreshList,
      showEditor: showEditor,
      hideEditor: hideEditor,
      destroy: function () {
        _ruleDrafts.clear();
        _listSnapshot = [];
        _editorTrigger = null;
        // Clear debounce timer
        if (_searchTimer) {
          clearTimeout(_searchTimer);
          _searchTimer = null;
        }
        _listEl = null;
        _searchInput = null;
        _editorEl = null;
        _countEl = null;
        _el = null;
      }
    };
  }

  global.AEMemory = global.AEMemory || {};
  global.AEMemory.createMemoryView = createMemoryView;
})(window);
