/* batch.js - Multi-link selection, cross-source grouping, deduplication & summary helpers.
 * UMD module: works in browser <script> (window.BiliBatch) and Node require(). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BiliBatch = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function isItemSelectable(item) {
    return !!item && !item.unavailable;
  }

  /** Matches download.js historyKey(item, mode) exactly. */
  function itemKey(item, mode) {
    if (!item) return '';
    var id = item.pgc ? ('ep' + item.epId) : (item.bvid || ('av' + item.aid));
    return 'bili:' + id + ':p' + (item.pgc ? 1 : (item.page || 1)) + ':' + (mode === 'audio' ? 'audio' : 'video');
  }

  function folderForSource(source) {
    if (!source || source.kind !== 'list') return '';
    return String(source.folder || source.title || '').slice(0, 120);
  }

  function sourceSelectionState(source) {
    var items = (source && Array.isArray(source.items)) ? source.items : [];
    var total = 0;
    var selected = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!isItemSelectable(it)) continue;
      total += 1;
      if (it.selected) selected += 1;
    }
    return {
      total: total,
      selected: selected,
      checked: total > 0 && selected === total,
      indeterminate: selected > 0 && selected < total
    };
  }

  function summarizeSelection(sources) {
    var list = Array.isArray(sources) ? sources : [];
    var totalSelectable = 0;
    var selectedCount = 0;
    var selectedDownloaded = 0;
    var anyDownloaded = false;
    for (var i = 0; i < list.length; i++) {
      var items = (list[i] && Array.isArray(list[i].items)) ? list[i].items : [];
      for (var j = 0; j < items.length; j++) {
        var it = items[j];
        if (!isItemSelectable(it)) continue;
        totalSelectable += 1;
        if (it.downloaded) anyDownloaded = true;
        if (it.selected) {
          selectedCount += 1;
          if (it.downloaded) selectedDownloaded += 1;
        }
      }
    }
    return {
      sourceCount: list.length,
      totalSelectable: totalSelectable,
      selectedCount: selectedCount,
      selectedDownloaded: selectedDownloaded,
      anyDownloaded: anyDownloaded,
      allSelected: totalSelectable > 0 && selectedCount === totalSelectable,
      someSelected: selectedCount > 0 && selectedCount < totalSelectable
    };
  }

  function applyBatchSelection(sources, predicate) {
    var list = Array.isArray(sources) ? sources : [];
    var fn = typeof predicate === 'function' ? predicate : function () { return false; };
    var count = 0;
    for (var i = 0; i < list.length; i++) {
      var src = list[i];
      var items = (src && Array.isArray(src.items)) ? src.items : [];
      for (var j = 0; j < items.length; j++) {
        var it = items[j];
        if (!isItemSelectable(it)) continue;
        it.selected = !!fn(it, src);
        if (it.selected) count += 1;
      }
    }
    return count;
  }

  /**
   * Collect selected selectable items across all parsed sources, grouped by target folder.
   * Deduplicates identical itemKey(item, mode) across sources while keeping first occurrence.
   */
  function buildBatchGroups(sources, mode, pickFn) {
    var list = Array.isArray(sources) ? sources : [];
    var seen = new Set();
    var groupMap = new Map();
    var groups = [];
    var selectedCount = 0;
    var duplicateCount = 0;
    var picker = typeof pickFn === 'function' ? pickFn : function (x) { return x; };
    var effMode = mode === 'audio' ? 'audio' : 'video';

    for (var i = 0; i < list.length; i++) {
      var src = list[i];
      var folder = folderForSource(src);
      var items = (src && Array.isArray(src.items)) ? src.items : [];
      for (var j = 0; j < items.length; j++) {
        var it = items[j];
        if (!isItemSelectable(it) || !it.selected) continue;
        selectedCount += 1;
        var key = itemKey(it, effMode);
        if (key && seen.has(key)) {
          duplicateCount += 1;
          continue;
        }
        if (key) seen.add(key);
        if (!groupMap.has(folder)) {
          var g = { folder: folder, items: [] };
          groupMap.set(folder, g);
          groups.push(g);
        }
        groupMap.get(folder).items.push(picker(it));
      }
    }
    return { groups: groups, selectedCount: selectedCount, duplicateCount: duplicateCount };
  }

  function groupSkippedByFolder(skipped) {
    var list = Array.isArray(skipped) ? skipped : [];
    var groupMap = new Map();
    var groups = [];
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (!entry || !entry.item) continue;
      var folder = typeof entry.folder === 'string' ? entry.folder : '';
      if (!groupMap.has(folder)) {
        var g = { folder: folder, items: [] };
        groupMap.set(folder, g);
        groups.push(g);
      }
      groupMap.get(folder).items.push(entry.item);
    }
    return groups;
  }

  function batchSummaryText(info) {
    var o = info || {};
    var started = Math.max(0, Number(o.started) || 0);
    var skippedCount = Math.max(0, Number(o.skippedCount) || 0);
    var duplicateCount = Math.max(0, Number(o.duplicateCount) || 0);
    var extras = [];
    if (skippedCount > 0) extras.push('跳过 ' + skippedCount + ' 个已下载');
    if (duplicateCount > 0) extras.push('去重 ' + duplicateCount + ' 个重复项');
    if (started > 0) {
      var msg = '已加入 ' + started + ' 个下载任务' + (extras.length ? '（' + extras.join('，') + '）' : '');
      if (o.anonymousWarn) {
        msg += '。当前未登录，画质会降到匿名能下载的最高一档，登录后可下载更高画质';
      }
      return msg;
    }
    if (extras.length) return '没有新增任务：' + extras.join('，');
    return '没有可加入的下载任务';
  }

  return {
    isItemSelectable: isItemSelectable,
    itemKey: itemKey,
    folderForSource: folderForSource,
    sourceSelectionState: sourceSelectionState,
    summarizeSelection: summarizeSelection,
    applyBatchSelection: applyBatchSelection,
    buildBatchGroups: buildBatchGroups,
    groupSkippedByFolder: groupSkippedByFolder,
    batchSummaryText: batchSummaryText
  };
});
