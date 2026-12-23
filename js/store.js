/* ===== 天气预报 weather-pro · 数据存储层 =====
 * localStorage 即时写兜底；宿主模式（window.XJ 存在，../../js/sync.js 提供 XJSync）
 * 注册单对象分区：weather.cache —— 最近一次成功拉取的预报缓存，家庭多端共享一份结果。
 * 独立运行（直接打开模块页）为纯 localStorage，无服务器配置。
 * 数据模型：
 *   原始缓存 wp_cache_v1（不参与分区同步，主页天气引用此键）：
 *     { city:'城市名', lat, lon,
 *       daily:[{ date:'YYYY-MM-DD', code, tmax, tmin, prcp, prob }],
 *       hourly:{ time:['YYYY-MM-DDTHH:00'], temp:[], prob:[], prcp:[], code:[], wind:[] } 或 null,
 *       fetchedAt:毫秒 }
 *     hourly 为 16 天逐小时数据（温度/降水概率/降水量/天气码/风速），逐日展开用。
 *   分区对象 weather.cache：{ id:'固定', cache: wp_cache_v1 同构对象, ts }
 *   meta：{ ver, ts, dirty }
 * 合并策略：单对象分区，两端各取 cache.fetchedAt 较新者。
 */
window.WP = window.WP || {};
window.WP.version = '1.1.0';

(function () {
  'use strict';

  var SEC = 'weather.cache';
  var KEY_CACHE = 'wp_cache_v1';
  var KEY_SEC = 'wp_sec_v1';
  var KEY_META = 'wp_meta_v1';

  function emptyMeta() { return { ver: '', ts: 0, dirty: false }; }

  function loadJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw != null) return JSON.parse(raw);
    } catch (e) { /* 忽略损坏数据 */ }
    return fallback;
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); }
    catch (e) { if (store.onQuota) store.onQuota(); }
  }
  function genVer() {
    var n = new Date();
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return 'v' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) +
      p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) +
      Math.random().toString(36).slice(2, 6);
  }
  function newId() {
    return 'w' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function todayStr() {
    var n = new Date();
    return n.getFullYear() + '-' + pad2(n.getMonth() + 1) + '-' + pad2(n.getDate());
  }
  function num(x) { x = +x; return isFinite(x) ? x : 0; }

  /* ---------- 规范化 ---------- */
  function normDay(d) {
    d = d || {};
    return {
      date: String(d.date || ''),
      code: num(d.code),
      tmax: num(d.tmax),
      tmin: num(d.tmin),
      prcp: num(d.prcp),
      prob: num(d.prob)
    };
  }
  // 逐小时数组规范化：以 time 为准，各数值数组按索引对齐，不足处补 0
  function normHourly(h) {
    if (!h || typeof h !== 'object' || !Array.isArray(h.time) || !h.time.length) return null;
    var out = { time: [], temp: [], prob: [], prcp: [], code: [], wind: [] };
    for (var i = 0; i < h.time.length; i++) {
      var t = String(h.time[i] || '');
      if (!t) continue;
      out.time.push(t);
      out.temp.push(h.temp && isFinite(+h.temp[i]) ? +h.temp[i] : 0);
      out.prob.push(h.prob && isFinite(+h.prob[i]) ? Math.min(100, Math.max(0, +h.prob[i])) : 0);
      out.prcp.push(h.prcp && isFinite(+h.prcp[i]) ? +h.prcp[i] : 0);
      out.code.push(h.code && isFinite(+h.code[i]) ? +h.code[i] : 0);
      out.wind.push(h.wind && isFinite(+h.wind[i]) ? +h.wind[i] : 0);
    }
    return out.time.length ? out : null;
  }
  function normCache(c) {
    c = c || {};
    var daily = (Array.isArray(c.daily) ? c.daily : []).map(normDay)
      .filter(function (r) { return r.date; });
    return {
      city: String(c.city || '').slice(0, 20),
      lat: num(c.lat),
      lon: num(c.lon),
      daily: daily,
      hourly: normHourly(c.hourly),
      fetchedAt: +c.fetchedAt || 0
    };
  }
  function normSec(s) {
    s = s || {};
    return {
      id: String(s.id || '固定'),
      cache: normCache(s.cache),
      ts: +s.ts || 0
    };
  }

  /* ---------- 主体 ---------- */
  var store = {
    cache: null,  // wp_cache_v1 同构（最新一份，含分区镜像）
    sec: null,    // 分区对象 { id:'固定', cache, ts }
    meta: emptyMeta(),
    onChange: null,
    onQuota: null,
    SEC: SEC,
    KEY_CACHE: KEY_CACHE,
    genVer: genVer,
    newId: newId,
    todayStr: todayStr
  };
  window.WP.store = store;

  function validCache(c) {
    return !!(c && Array.isArray(c.daily) && c.daily.length && c.fetchedAt > 0);
  }
  store.validCache = validCache;

  function persist() {
    saveJSON(KEY_CACHE, store.cache);
    saveJSON(KEY_SEC, store.sec);
    saveJSON(KEY_META, store.meta);
  }

  store.load = function () {
    var rc = loadJSON(KEY_CACHE, null);
    store.cache = rc ? normCache(rc) : null;
    if (!validCache(store.cache)) store.cache = null;
    var rs = loadJSON(KEY_SEC, null);
    store.sec = rs ? normSec(rs) : null;
    var m = loadJSON(KEY_META, null);
    store.meta = (m && typeof m.ts === 'number') ? m : emptyMeta();
    if (store.meta.dirty === undefined) store.meta.dirty = false;
    // 存量补版本号；有存量时标脏等待上传
    if (!store.meta.ver) {
      store.meta = { ver: genVer(), ts: Date.now(), dirty: validCache(store.cache) };
      saveJSON(KEY_META, store.meta);
    }
  };

  // 数据版本刷新 + 标脏（持久化 + meta + 防抖推送 + 本地刷新）
  function bump() {
    store.meta = { ver: genVer(), ts: Date.now(), dirty: true };
    persist();
    if (window.XJSync) window.XJSync.markDirty(SEC);
    if (store.onChange) store.onChange();
  }

  // 本地写入（本机拉取成功，共享开启）：cache + sec 镜像一起落库并推送
  store.setCache = function (c) {
    var nc = normCache(c);
    if (!nc.daily.length) return false;
    store.cache = nc;
    store.sec = { id: '固定', cache: nc, ts: Date.now() };
    bump();
    return true;
  };

  // 本地写入（共享关闭）：只更新原始缓存键，不进分区
  store.setCacheLocal = function (c) {
    var nc = normCache(c);
    if (!nc.daily.length) return false;
    store.cache = nc;
    saveJSON(KEY_CACHE, store.cache);
    if (store.onChange) store.onChange();
    return true;
  };

  // 远端数据落地（seq 分区协议 write）：整对象采纳；镜像 cache 仅在远端较新时覆盖本地键
  store.adoptCache = function (data, ts, ver) {
    var ns = normSec(data);
    store.sec = ns;
    if (validCache(ns.cache)) {
      if (!validCache(store.cache) || ns.cache.fetchedAt >= store.cache.fetchedAt) {
        store.cache = ns.cache;
      }
    }
    store.meta = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persist();
    if (store.onChange) store.onChange();
  };

  /* ---------- 冲突合并（单对象分区：取 fetchedAt 较新者） ---------- */
  function mergeSec(remote) {
    var r = normSec(remote);
    if (!validCache(r.cache)) return null;            // 远端无效 → 不合并
    if (!validCache(store.cache)) return r;           // 本地无 → 直接采用
    if (r.cache.fetchedAt > store.cache.fetchedAt) return r;   // 远端新
    if (r.cache.fetchedAt < store.cache.fetchedAt) {
      return { id: '固定', cache: store.cache, ts: Date.now() }; // 本地新 → 推本地
    }
    return null;                                      // 相同 → 不动
  }

  store.clearAll = function () {
    store.cache = null;
    store.sec = null;
    bump();
  };

  /* ---------- 备份 ---------- */
  store.exportJSON = function () {
    return {
      app: 'mini-family',
      module: 'weather-pro',
      version: window.WP.version,
      exportedAt: new Date().toISOString(),
      cache: store.cache,
      sec: store.sec
    };
  };
  // 导入：采纳缓存预报并写入分区共享（setCache 内部 bump）
  store.importJSON = function (obj) {
    if (!obj || typeof obj !== 'object') return false;
    var c = validCache(obj.cache) ? obj.cache
      : (obj.sec && validCache(obj.sec.cache) ? obj.sec.cache : null);
    if (!c) return false;
    return store.setCache(c);
  };

  /* ---------- 同步接入 ---------- */
  if (window.XJSync) {
    window.XJSync.register(SEC, {
      read: function () { return { ver: store.meta.ver, ts: store.meta.ts, data: store.sec }; },
      write: function (data, ts, ver) { store.adoptCache(data, ts, ver); },
      isDirty: function () { return store.meta.dirty === true; },
      setDirty: function (v) {
        store.meta.dirty = !!v;
        saveJSON(KEY_META, store.meta);
      },
      isEmpty: function (d) {
        return !(d && d.cache && Array.isArray(d.cache.daily) && d.cache.daily.length);
      },
      merge: function (remote) { return mergeSec(remote); }
    });
  }

  store.load();
})();
