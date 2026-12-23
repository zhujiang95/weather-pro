/* ===== 天气预报 weather-pro · 页面交互 =====
 * 两个标签页：天气（位置栏 + 今日大卡 + 逐日列表 15/30 天切换）/ 我的（同步与备份）。
 * 数据源：Open-Meteo 免费无 key（支持 CORS），forecast_days=16 + 逐小时曲线数据；
 * 30 天模式 = 前 16 天实况预报 + 后 14 天趋势估算（tmax/tmin 最小二乘线性外推，降水概率取均值）。
 * 逐日行点击展开：小时级温度曲线 + 降水概率柱 + 天气图标 + 风级（SVG 横向滚动）。
 * 位置：内置城市表 + 区县/乡镇搜索（Open-Meteo Geocoding 中文接口），自定义位置存 wp_loc_v1，
 *   同时回写宿主 XJ.setCity 保持主页天气一致。
 * 缓存共享：拉取成功写 wp_cache_v1（主页引用）+ 分区 weather.cache（全家共享，3 小时内复用）。
 */
(function () {
  'use strict';

  var VERSION = window.WP.version;
  var S = window.WP.store;

  var FRESH_MS = 3 * 60 * 60 * 1000;  // 缓存 3 小时内直接复用
  var REAL_DAYS = 16;                 // Open-Meteo 免费接口实况预报天数

  var state = {
    tab: 'weather',     // weather | me
    range: 15,          // 15 | 30
    custom: null,       // 自定义位置 { name, admin, lat, lon }（区县/乡镇搜索结果）
    cityIdx: 0,         // locs() 中的索引
    expanded: {},       // date -> true（逐日行展开）
    loading: false,
    lastFail: false,    // 上次拉取是否失败（显示「缓存 HH:mm 更新」）
    share: true         // 自动共享缓存（写入分区）
  };

  /* ---------- 城市表（独立运行 fallback，复制自 mini-family/js/host.js XJ.CITIES） ---------- */
  var FALLBACK_CITIES = [
    { name: '济南', lat: 36.6512, lon: 117.1201 },
    { name: '太原', lat: 37.8706, lon: 112.5489 },
    { name: '北京', lat: 39.9042, lon: 116.4074 },
    { name: '上海', lat: 31.2304, lon: 121.4737 },
    { name: '广州', lat: 23.1291, lon: 113.2644 },
    { name: '深圳', lat: 22.5431, lon: 114.0579 },
    { name: '杭州', lat: 30.2741, lon: 120.1551 },
    { name: '成都', lat: 30.5728, lon: 104.0668 },
    { name: '西安', lat: 34.3416, lon: 108.9398 },
    { name: '武汉', lat: 30.5928, lon: 114.3055 }
  ];
  function cities() { return (window.XJ && window.XJ.CITIES) ? window.XJ.CITIES : FALLBACK_CITIES; }

  /* ---------- 自定义位置（区县/乡镇，纯本机偏好） ---------- */
  var KEY_LOC = 'wp_loc_v1';
  function loadLoc() {
    try {
      var c = JSON.parse(localStorage.getItem(KEY_LOC));
      if (c && c.name && typeof c.lat === 'number') return c;
    } catch (e) { /* 忽略 */ }
    return null;
  }
  function saveLoc() {
    try {
      if (state.custom) localStorage.setItem(KEY_LOC, JSON.stringify(state.custom));
      else localStorage.removeItem(KEY_LOC);
    } catch (e) { /* 忽略 */ }
  }
  // 全部可选位置：自定义位置排最前，后接内置城市表
  function locs() {
    return state.custom ? [state.custom].concat(cities()) : cities();
  }
  function curLoc() { var L = locs(); return L[state.cityIdx] || L[0]; }
  // 应用位置：asCustom=true 存为自定义区县/乡镇；false 选内置城市（清自定义）
  function applyLoc(loc, asCustom) {
    if (asCustom) {
      state.custom = { name: String(loc.name || '').slice(0, 20), admin: loc.admin || '', lat: +loc.lat, lon: +loc.lon };
      state.cityIdx = 0;
    } else {
      state.custom = null;
      state.cityIdx = 0;
      var cs = cities();
      for (var i = 0; i < cs.length; i++) {
        if (cs[i].name === loc.name) { state.cityIdx = i; break; }
      }
    }
    saveLoc();
    syncHostCity();
    closeSheet();
    state.expanded = {};
    loadData(false);
    toast('位置已设为 ' + curLoc().name);
  }
  // 回写宿主城市，主页天气角标与模块保持一致
  function syncHostCity() {
    if (!window.XJ) return;
    var c = curLoc();
    window.XJ.setCity({ name: c.name, lat: c.lat, lon: c.lon });
  }

  /* ---------- 偏好（纯本机，不同步） ---------- */
  var KEY_SHARE = 'wp_share_v1';
  function loadShare() {
    try { return localStorage.getItem(KEY_SHARE) !== '0'; } catch (e) { return true; }
  }
  function saveShare() {
    try { localStorage.setItem(KEY_SHARE, state.share ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function r0(x) { return Math.round(+x || 0); }
  function r1(x) { return Math.round((+x || 0) * 10) / 10; }
  function hm(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  /* ---------- 底部弹层（位置选择） ---------- */
  function openSheet(html) {
    // 换新 sheetBody 节点：丢弃上一次弹层遗留的监听器
    var old = $('sheetBody');
    var fresh = old.cloneNode(false);
    fresh.innerHTML = html;
    old.parentNode.replaceChild(fresh, old);
    $('sheetMask').classList.add('show');
  }
  function closeSheet() {
    $('sheetMask').classList.remove('show');
    $('sheetBody').innerHTML = '';
  }

  /* ---------- 区县/乡镇位置搜索（Open-Meteo Geocoding 中文） ---------- */
  var geoTimer = null;
  function locRowHtml(name, sub, lat, lon, admin, preset) {
    return '<button type="button" class="loc-item' + (preset ? ' preset' : '') + '" data-name="' + esc(name) + '"' +
      (admin ? ' data-admin="' + esc(admin) + '"' : '') +
      ' data-lat="' + (+lat).toFixed(4) + '" data-lon="' + (+lon).toFixed(4) + '"' +
      (preset ? ' data-preset="1"' : '') + '>' +
      '<b>' + esc(name) + '</b>' + (sub ? '<i>' + esc(sub) + '</i>' : '') + '</button>';
  }
  function renderLocPresets() {
    var box = $('locList');
    if (!box) return;
    var html = '';
    if (state.custom) {
      html += '<button type="button" class="loc-item" data-act="reset">' +
        '<b>↩ 恢复内置城市列表</b><i>取消自定义位置「' + esc(state.custom.name) + '」</i></button>';
    }
    html += '<div class="loc-head">常用城市</div>';
    cities().forEach(function (c) {
      html += locRowHtml(c.name, '内置城市', c.lat, c.lon, '', true);
    });
    box.innerHTML = html;
  }
  // 带超时的 fetch（AbortController 兼容旧 WebView 时退化为普通 fetch）
  function fetchT(url, ms) {
    var opt = { cache: 'no-store' };
    if (typeof AbortController !== 'undefined') {
      var ac = new AbortController();
      opt.signal = ac.signal;
      setTimeout(function () { ac.abort(); }, ms || 6000);
    }
    return fetch(url, opt);
  }
  function searchLoc(q) {
    var box = $('locList');
    if (!box) return;
    box.innerHTML = '<div class="loc-tip">正在搜索…</div>';
    var rows = [], seen = {}, pending = 2;
    function push(name, sub, lat, lon) {
      name = String(name || '').trim().slice(0, 20);
      if (!name || !isFinite(+lat) || !isFinite(+lon)) return;
      var key = name + '|' + (+lat).toFixed(2) + ',' + (+lon).toFixed(2);
      if (seen[key]) return;
      seen[key] = 1;
      rows.push({ name: name, sub: String(sub || '').slice(0, 60), lat: +lat, lon: +lon });
    }
    function renderRows() {
      var b = $('locList');
      if (!b) return;
      if (!rows.length) {
        if (!pending) {
          b.innerHTML = '<div class="loc-tip">没有匹配「' + esc(q) + '」的地点<br>试试直接搜区县或街道名，如「历下区」「大明湖街道」</div>';
        }
        return;
      }
      var html = '<div class="loc-head">搜索结果（' + rows.length + '）</div>';
      rows.forEach(function (x) {
        html += locRowHtml(x.name, x.sub, x.lat, x.lon, x.sub, false);
      });
      b.innerHTML = html;
    }
    // 源 1：Open-Meteo Geocoding（全球城市，中文）
    fetchT('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(q) + '&count=10&language=zh&format=json', 6000)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        var rs = (d && Array.isArray(d.results)) ? d.results : [];
        rs.forEach(function (x) {
          var hier = [x.admin3, x.admin2, x.admin1, (x.country && x.country !== '中国' ? x.country : '')]
            .filter(function (s, i2, a) { return s && a.indexOf(s) === i2; }).join(' · ');
          push(x.name, hier || ('经纬度 ' + r1(x.latitude) + ' , ' + r1(x.longitude)), x.latitude, x.longitude);
        });
        pending--;
        renderRows();
      })
      .catch(function () { pending--; renderRows(); });
    // 源 2：Photon（OSM，区县/乡镇街道级中文结果，国内可直接访问）
    fetchT('https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=10', 6000)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        var fs = (d && Array.isArray(d.features)) ? d.features : [];
        fs.forEach(function (f) {
          var p = (f && f.properties) || {};
          var co = (f && f.geometry && f.geometry.coordinates) || [];
          var sub = [p.county, p.district, p.city, p.state].filter(function (s, i2, a) { return s && a.indexOf(s) === i2; }).join(' · ');
          push(p.name, sub, co[1], co[0]);
        });
        pending--;
        renderRows();
      })
      .catch(function () { pending--; renderRows(); });
  }
  function sheetLocPicker() {
    openSheet(
      '<div class="f-title">选择位置</div>' +
      '<div class="f-sub">可搜到省 / 市 / 区县 / 乡镇街道，选中后全家天气统一使用该位置</div>' +
      '<div class="loc-search"><input id="fLocQ" type="search" placeholder="如：历下区 / 大明湖街道 / 杭州" autocomplete="off">' +
      '<button type="button" class="loc-clear" id="fLocClear" style="display:none">✕</button></div>' +
      '<div class="loc-list" id="locList"></div>'
    );
    renderLocPresets();
    $('fLocQ').addEventListener('input', function () {
      var v = this.value.trim();
      $('fLocClear').style.display = v ? '' : 'none';
      clearTimeout(geoTimer);
      if (!v) { renderLocPresets(); return; }
      geoTimer = setTimeout(function () { searchLoc(v); }, 400);
    });
    $('fLocClear').addEventListener('click', function () {
      $('fLocQ').value = '';
      $('fLocClear').style.display = 'none';
      renderLocPresets();
      $('fLocQ').focus();
    });
    $('locList').addEventListener('click', function (e) {
      var item = e.target.closest('.loc-item');
      if (!item) return;
      if (item.dataset.act === 'reset') {
        applyLoc({ name: cities()[0].name, lat: cities()[0].lat, lon: cities()[0].lon }, false);
        return;
      }
      applyLoc({
        name: item.dataset.name,
        admin: item.dataset.admin || '',
        lat: +item.dataset.lat,
        lon: +item.dataset.lon
      }, !item.dataset.preset);
    });
    $('fLocQ').focus();
  }

  /* ---------- 确认框 ---------- */
  var confirmCb = null;
  function confirmDo(title, msg, danger, cb) {
    $('modalTitle').textContent = title;
    $('modalMsg').textContent = msg;
    $('modalOk').classList.toggle('danger', !!danger);
    confirmCb = cb;
    $('modalMask').classList.add('show');
  }
  function closeModal() {
    $('modalMask').classList.remove('show');
    confirmCb = null;
  }

  /* ---------- WMO weather_code 映射（内置） ---------- */
  function codeInfo(code) {
    code = +code || 0;
    if (code === 0) return { t: '晴', i: '☀️' };
    if (code === 1 || code === 2) return { t: '多云', i: '⛅' };
    if (code === 3) return { t: '阴', i: '☁️' };
    if (code === 45 || code === 48) return { t: '雾', i: '🌫️' };
    if (code >= 51 && code <= 57) return { t: '毛毛雨', i: '🌦️' };
    if (code >= 61 && code <= 67) return { t: '雨', i: '🌧️' };
    if (code >= 71 && code <= 77) return { t: '雪', i: '❄️' };
    if (code >= 80 && code <= 82) return { t: '阵雨', i: '🌧️' };
    if (code >= 85 && code <= 86) return { t: '阵雪', i: '🌨️' };
    if (code >= 95 && code <= 99) return { t: '雷阵雨', i: '⛈️' };
    return { t: '未知', i: '🌡️' };
  }

  /* ---------- 缓存来源（本机键与分区镜像取 fetchedAt 较新、城市匹配者） ---------- */
  function cacheSource(city) {
    var arr = [S.cache, (S.sec && S.sec.cache) || null];
    var best = null;
    arr.forEach(function (c) {
      if (!S.validCache(c)) return;
      if (city && c.city !== city.name) return;
      if (!best || c.fetchedAt > best.fetchedAt) best = c;
    });
    return best;
  }
  function isFresh(c) { return !!c && (Date.now() - c.fetchedAt) < FRESH_MS; }

  /* ---------- 拉取（逐日 + 逐小时） ---------- */
  function fetchData(city) {
    var url = 'https://api.open-meteo.com/v1/forecast' +
      '?latitude=' + city.lat + '&longitude=' + city.lon +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max' +
      '&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m' +
      '&forecast_days=16&timezone=auto';
    return fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        var dl = d && d.daily;
        if (!dl || !Array.isArray(dl.time) || !dl.time.length) throw new Error('bad data');
        var days = [];
        for (var i = 0; i < dl.time.length; i++) {
          days.push({
            date: dl.time[i],
            code: dl.weather_code ? dl.weather_code[i] : 0,
            tmax: dl.temperature_2m_max ? dl.temperature_2m_max[i] : 0,
            tmin: dl.temperature_2m_min ? dl.temperature_2m_min[i] : 0,
            prcp: dl.precipitation_sum ? dl.precipitation_sum[i] : 0,
            prob: dl.precipitation_probability_max ? dl.precipitation_probability_max[i] : 0
          });
        }
        // 逐小时数据（16 天 × 24h），温度/降水概率/降水量/天气码/风速
        var ho = d.hourly || {};
        var hourly = { time: [], temp: [], prob: [], prcp: [], code: [], wind: [] };
        var n = (ho.time && ho.time.length) || 0;
        for (var j = 0; j < n; j++) {
          if (!ho.time[j]) continue;
          hourly.time.push(ho.time[j]);
          hourly.temp.push(ho.temperature_2m && isFinite(+ho.temperature_2m[j]) ? +ho.temperature_2m[j] : 0);
          hourly.prob.push(ho.precipitation_probability && isFinite(+ho.precipitation_probability[j]) ? Math.min(100, Math.max(0, +ho.precipitation_probability[j])) : 0);
          hourly.prcp.push(ho.precipitation && isFinite(+ho.precipitation[j]) ? +ho.precipitation[j] : 0);
          hourly.code.push(ho.weather_code && isFinite(+ho.weather_code[j]) ? +ho.weather_code[j] : 0);
          hourly.wind.push(ho.wind_speed_10m && isFinite(+ho.wind_speed_10m[j]) ? +ho.wind_speed_10m[j] : 0);
        }
        return {
          city: city.name, lat: city.lat, lon: city.lon,
          daily: days,
          hourly: hourly.time.length ? hourly : null,
          fetchedAt: Date.now()
        };
      });
  }

  function loadData(force) {
    if (state.loading) return;
    var city = curLoc();
    var cached = cacheSource(city);
    if (!force && isFresh(cached)) { state.lastFail = false; render(); return; }
    state.loading = true;
    render();
    fetchData(city)
      .then(function (c) {
        state.loading = false;
        state.lastFail = false;
        var ok = state.share ? S.setCache(c) : S.setCacheLocal(c);
        toast(ok ? '预报已更新' : '预报数据无效');
        if (!ok) render();
      })
      .catch(function () {
        state.loading = false;
        if (S.validCache(cacheSource(city))) {
          state.lastFail = true;
          toast('天气获取失败，已显示缓存数据');
        } else {
          state.lastFail = true;
          toast('天气获取失败，请检查网络后点 ↻ 重试');
        }
        render();
      });
  }

  /* ---------- 30 天趋势估算：前 16 天均值线性外推（最小二乘） ---------- */
  function fit(xs, ys) {
    var n = xs.length, si = 0, st = 0, sit = 0, sii = 0, i;
    for (i = 0; i < n; i++) { si += xs[i]; st += ys[i]; sit += xs[i] * ys[i]; sii += xs[i] * xs[i]; }
    var den = n * sii - si * si;
    var slope = den ? (n * sit - si * st) / den : 0;
    return { slope: slope, intercept: (st - slope * si) / n };
  }
  function addDays(dateStr, k) {
    var p = String(dateStr).split('-');
    var d = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
    d.setDate(d.getDate() + k);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function estimateTail(real) {
    var n = real.length;
    var xs = [], tmaxs = [], tmins = [];
    var codeCnt = {}, probSum = 0, i;
    for (i = 0; i < n; i++) {
      xs.push(i);
      tmaxs.push(real[i].tmax);
      tmins.push(real[i].tmin);
      codeCnt[real[i].code] = (codeCnt[real[i].code] || 0) + 1;
      probSum += real[i].prob;
    }
    var fMax = fit(xs, tmaxs), fMin = fit(xs, tmins);
    var avgProb = Math.round(probSum / n);
    var modeCode = real[0].code, modeN = -1;
    Object.keys(codeCnt).forEach(function (k) {
      if (codeCnt[k] > modeN) { modeN = codeCnt[k]; modeCode = +k; }
    });
    var out = [];
    for (i = n; i < 30; i++) {
      out.push({
        date: addDays(real[n - 1].date, i - n + 1),
        code: modeCode,
        tmax: fMax.intercept + fMax.slope * i,
        tmin: fMin.intercept + fMin.slope * i,
        prcp: null,
        prob: avgProb,
        est: true
      });
    }
    return out;
  }

  function daysForRender() {
    var c = cacheSource(curLoc());
    if (!S.validCache(c)) return null;
    var real = c.daily.slice(0, REAL_DAYS);
    if (state.range === 15) return real.slice(0, 15);
    return real.concat(estimateTail(real));
  }

  /* ---------- 日期标签 ---------- */
  function dateLabel(dateStr, idx) {
    if (idx === 0) return '今天';
    if (idx === 1) return '明天';
    var p = String(dateStr).split('-');
    var d = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
    return '周' + '日一二三四五六'.charAt(d.getDay());
  }
  function mdLabel(dateStr) {
    var p = String(dateStr).split('-');
    return (+p[1] || 0) + '月' + (+p[2] || 0) + '日';
  }

  /* ---------- 风速 km/h → 蒲福风级 ---------- */
  function windLevel(kmh) {
    var v = +kmh || 0;
    var th = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
    for (var i = 0; i < th.length; i++) if (v < th[i]) return i;
    return 12;
  }

  /* ---------- 逐日展开：小时级温度曲线 + 降水概率柱（SVG 横向滚动条带） ---------- */
  var HR_W = 52;   // 每小时列宽 px
  var HR_H = 152;  // 画布高 px
  // 取某日的小时数据索引：今天从当前小时起截取；无数据返回 null
  function hourlyIdx(c, dateStr) {
    if (!c || !c.hourly || !Array.isArray(c.hourly.time)) return null;
    var H = c.hourly;
    var idxs = [];
    for (var i = 0; i < H.time.length; i++) {
      if (String(H.time[i]).slice(0, 10) === dateStr) idxs.push(i);
    }
    if (!idxs.length) return null;
    if (dateStr === S.todayStr()) {
      var curH = new Date().getHours();
      idxs = idxs.filter(function (k) { return +String(H.time[k]).slice(11, 13) >= curH; });
      if (!idxs.length) return null;
    }
    return idxs;
  }
  function hourlyHtml(c, dateStr) {
    var idxs = hourlyIdx(c, dateStr);
    if (!idxs) return '';
    var H = c.hourly;
    var n = idxs.length;
    var today = dateStr === S.todayStr();
    var temps = [], probs = [], codes = [], winds = [], hours = [];
    var peakProb = 0, sumPrcp = 0, i;
    for (i = 0; i < n; i++) {
      var k = idxs[i];
      temps.push(+H.temp[k] || 0);
      probs.push(+H.prob[k] || 0);
      codes.push(+H.code[k] || 0);
      winds.push(+H.wind[k] || 0);
      hours.push(+String(H.time[k]).slice(11, 13));
      if (probs[i] > peakProb) peakProb = probs[i];
      sumPrcp += (+H.prcp[k] || 0);
    }
    function tx(i2) { return i2 * HR_W + HR_W / 2; }
    // 温度 → y 映射（顶 34 / 底 78）
    var tmin = Math.min.apply(null, temps), tmax = Math.max.apply(null, temps);
    var span = (tmax - tmin) || 1;
    function yT(t) { return 78 - ((t - tmin) / span) * 44; }
    var W = n * HR_W;
    var parts = [];
    for (i = 1; i < n; i++) {
      parts.push('<line x1="' + i * HR_W + '" y1="22" x2="' + i * HR_W + '" y2="146" stroke="rgba(120,90,50,.15)"/>');
    }
    // 降水概率柱（0~100 映射 0~42px，基线 y=100）
    for (i = 0; i < n; i++) {
      var bh = probs[i] * 0.42;
      if (bh > 0) {
        parts.push('<rect x="' + (tx(i) - 7).toFixed(1) + '" y="' + (100 - bh).toFixed(1) + '" width="14" height="' + bh.toFixed(1) + '" rx="2.5" fill="#6f9ec9" opacity=".85"/>');
        if (probs[i] >= 10 && bh <= 32) {
          parts.push('<text x="' + tx(i).toFixed(1) + '" y="' + (100 - bh - 4).toFixed(1) + '" text-anchor="middle" font-size="9" fill="#4a78a8">' + r0(probs[i]) + '%</text>');
        }
      }
    }
    // 温度折线 + 圆点 + 数值
    var pts = [];
    for (i = 0; i < n; i++) pts.push(tx(i).toFixed(1) + ',' + yT(temps[i]).toFixed(1));
    parts.push('<polyline points="' + pts.join(' ') + '" fill="none" stroke="#b96a2e" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>');
    for (i = 0; i < n; i++) {
      var cy = yT(temps[i]);
      parts.push('<circle cx="' + tx(i).toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="3" fill="#b96a2e" stroke="#fdf4e7" stroke-width="1.5"/>');
      parts.push('<text x="' + tx(i).toFixed(1) + '" y="' + (cy - 9).toFixed(1) + '" text-anchor="middle" font-size="11.5" font-weight="700" fill="#3d3226">' + r0(temps[i]) + '°</text>');
    }
    // 小时标签 / 天气图标 / 风级
    for (i = 0; i < n; i++) {
      var lbl = (today && i === 0) ? '现在' : pad2(hours[i]) + ':00';
      parts.push('<text x="' + tx(i).toFixed(1) + '" y="14" text-anchor="middle" font-size="10" fill="#7a6a52">' + lbl + '</text>');
      parts.push('<text x="' + tx(i).toFixed(1) + '" y="128" text-anchor="middle" font-size="14">' + codeInfo(codes[i]).i + '</text>');
      parts.push('<text x="' + tx(i).toFixed(1) + '" y="146" text-anchor="middle" font-size="9" fill="#7a6a52">' + windLevel(winds[i]) + '级</text>');
    }
    // 降水概要
    var hasRain = peakProb >= 30 || sumPrcp >= 0.5;
    var sum = today
      ? '未来 ' + n + ' 小时' + (hasRain ? '可能有降水（峰值 ' + r0(peakProb) + '%，约 ' + r1(sumPrcp) + ' mm）' : '内无降水')
      : (hasRain ? '当天部分时段可能有降水（峰值 ' + r0(peakProb) + '%，约 ' + r1(sumPrcp) + ' mm）' : '全天无明显降水');
    return '<div class="hr-box"><div class="hr-sum">' + esc(sum) + '</div>' +
      '<div class="hr-scroll"><svg width="' + W + '" height="' + HR_H + '" viewBox="0 0 ' + W + ' ' + HR_H + '">' + parts.join('') + '</svg></div></div>';
  }

  /* ---------- 渲染：天气页 ---------- */
  function renderWeather() {
    var city = curLoc();
    $('cityName').textContent = city.name;

    var c = cacheSource(city);
    var days = daysForRender();

    // 状态行
    var st = $('statusLine');
    if (state.loading) st.textContent = '正在获取预报…';
    else if (!c) st.textContent = '暂无数据，点右上角 ↻ 拉取';
    else if (state.lastFail) st.textContent = '缓存 ' + hm(c.fetchedAt) + ' 更新（获取失败）';
    else if (isFresh(c)) st.textContent = hm(c.fetchedAt) + ' 更新 · 3 小时内直接复用';
    else st.textContent = hm(c.fetchedAt) + ' 更新';

    // 今日大卡（优先取日期=今天那条，缓存偏旧时退回首日）
    var today = null;
    if (c) {
      var ts = S.todayStr();
      for (var i = 0; i < c.daily.length; i++) {
        if (c.daily[i].date === ts) { today = c.daily[i]; break; }
      }
      if (!today) today = c.daily[0];
    }
    if (today) {
      var ci = codeInfo(today.code);
      $('todayIcon').textContent = ci.i;
      $('todayText').textContent = ci.t;
      $('todaySub').textContent = (today.date === S.todayStr() ? '今天 · ' : '') + mdLabel(today.date) +
        (today.date !== S.todayStr() ? '（缓存首日）' : '');
      $('todayTemp').textContent = r0(today.tmin) + ' ~ ' + r0(today.tmax) + '℃';
      $('todayProb').textContent = r0(today.prob) + '%';
      $('todayPrcp').textContent = r1(today.prcp) + ' mm';
      $('todayCard').style.display = '';
    } else {
      $('todayCard').style.display = 'none';
    }

    // 估算说明
    $('estNote').style.display = (state.range === 30 && days && days.length > 15) ? '' : 'none';

    // 逐日列表
    var wrap = $('dayList');
    if (!days) {
      wrap.innerHTML = '<div class="empty-tip"><div class="empty-art">🌦️</div>' +
        '还没有天气数据<br>点右上角 ↻ 立即拉取</div>';
      return;
    }
    // 温度条全局范围
    var gmin = Infinity, gmax = -Infinity;
    days.forEach(function (d) {
      if (d.tmin < gmin) gmin = d.tmin;
      if (d.tmax > gmax) gmax = d.tmax;
    });
    var span = (gmax - gmin) || 1;

    var html = '';
    days.forEach(function (d, idx) {
      var ci = codeInfo(d.code);
      var open = state.expanded[d.date];
      var bot = ((d.tmin - gmin) / span) * 100;
      var h = ((d.tmax - d.tmin) / span) * 100;
      if (h < 12) h = 12;
      html += '<div class="day-row' + (d.est ? ' est' : '') + (open ? ' open' : '') + '" data-date="' + esc(d.date) + '">' +
        '<div class="dr-main">' +
        '<span class="dr-date">' + dateLabel(d.date, idx) + '<em class="dr-md">' + mdLabel(d.date) + '</em></span>' +
        '<span class="dr-ico">' + ci.i + '</span>' +
        '<span class="dr-wx">' + ci.t + (d.est ? '<em class="est-badge">估算</em>' : '') + '</span>' +
        '<span class="dr-bar"><i style="bottom:' + bot.toFixed(1) + '%;height:' + h.toFixed(1) + '%"></i></span>' +
        '<span class="dr-temp">' + r0(d.tmin) + '° / ' + r0(d.tmax) + '°</span>' +
        '<span class="dr-prob">' + (d.est ? r0(d.prob) + '%' : (r0(d.prob) ? r0(d.prob) + '%' : '—')) + '</span>' +
        '<span class="dr-arrow">▾</span>' +
        '</div>' +
        '<div class="dr-detail">' +
        ((open && !d.est) ? hourlyHtml(c, d.date) : '') +
        '<div class="dd-line">降水量 ' + (d.prcp == null ? '—（估算日无降水量）' : r1(d.prcp) + ' mm') +
        ' · 降水概率 ' + r0(d.prob) + '%' +
        ' · ' + esc(d.date) +
        (d.est ? ' · 趋势估算值' : '') +
        '</div>' +
        '</div>' +
        '</div>';
    });
    wrap.innerHTML = html;
    $('dataVer').textContent = S.meta.ver || '';
  }

  /* ---------- 渲染：我的页 ---------- */
  function renderMe() {
    var server = window.XJ ? window.XJ.getServer() : '';
    var syncOn = window.XJSync && window.XJSync.state.on;
    $('meServer').textContent = server || '（本机模式）';
    $('meSyncState').textContent = syncOn ? '已连接，自动同步中' : '本地模式（未连接数据中心）';
    $('shareSwitch').classList.toggle('on', state.share);
    $('shareDesc').style.opacity = state.share ? '1' : '.6';
    $('meVer').textContent = VERSION;
    $('dataVer').textContent = S.meta.ver || '';
  }

  function render() {
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.tab === state.tab);
    });
    document.querySelectorAll('.view').forEach(function (v) {
      v.classList.toggle('active', v.id === 'view-' + state.tab);
    });
    document.querySelectorAll('.seg button').forEach(function (b) {
      b.classList.toggle('on', +b.dataset.range === state.range);
    });
    if (state.tab === 'weather') renderWeather();
    else renderMe();
  }

  /* ---------- 备份 ---------- */
  function exportBackup() {
    var name = 'weather-pro_' + S.todayStr().replace(/-/g, '') + '_v' + VERSION + '.json';
    var json = JSON.stringify(S.exportJSON(), null, 2);
    if (window.AndroidBridge && window.AndroidBridge.saveBackup) {
      try {
        window.AndroidBridge.saveBackup(json, name);
        toast('已保存到 bak 目录：' + name);
        return;
      } catch (e) { /* 回退浏览器下载 */ }
    }
    var blob = new Blob([json], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    toast('已下载备份文件');
  }

  /* ---------- 事件绑定 ---------- */
  function bind() {
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.tab = b.dataset.tab;
        render();
      });
    });

    $('btnRefresh').addEventListener('click', function () { loadData(true); });
    $('btnHome').addEventListener('click', function () {
      if (window.XJ) location.href = '../../index.html';
    });

    $('btnCityPrev').addEventListener('click', function () {
      var n = locs().length;
      state.cityIdx = (state.cityIdx - 1 + n) % n;
      state.expanded = {};
      syncHostCity();
      loadData(false);
    });
    $('btnCityNext').addEventListener('click', function () {
      var n = locs().length;
      state.cityIdx = (state.cityIdx + 1) % n;
      state.expanded = {};
      syncHostCity();
      loadData(false);
    });
    // 点城市名/搜索按钮：打开区县、乡镇级位置搜索弹层
    $('btnCitySearch').addEventListener('click', sheetLocPicker);
    $('cityName').addEventListener('click', sheetLocPicker);

    $('btnR15').addEventListener('click', function () { state.range = 15; render(); });
    $('btnR30').addEventListener('click', function () { state.range = 30; render(); });

    // 逐日行：点行展开/收起详情（重渲染注入小时级条带）
    $('dayList').addEventListener('click', function (e) {
      var row = e.target.closest('.day-row');
      if (!row) return;
      var d = row.dataset.date;
      if (state.expanded[d]) delete state.expanded[d];
      else state.expanded[d] = true;
      render();
    });

    // 我的页
    $('opShare').addEventListener('click', function () {
      state.share = !state.share;
      saveShare();
      renderMe();
      toast(state.share ? '已开启自动共享缓存' : '已关闭自动共享缓存');
    });
    $('opHome').addEventListener('click', function () {
      if (window.XJ) location.href = '../../index.html';
    });
    $('opExport').addEventListener('click', exportBackup);
    $('opImport').addEventListener('click', function () { $('importInput').click(); });
    $('opClear').addEventListener('click', function () {
      confirmDo('清空数据', '将删除本机缓存并清空分区 weather.cache（全家共享的预报也会清掉），确定？', true, function () {
        S.clearAll();
        toast('已清空');
      });
    });

    $('importInput').addEventListener('change', function () {
      var file = this.files[0];
      this.value = '';
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var obj = null;
        try { obj = JSON.parse(reader.result); } catch (e) { /* 忽略 */ }
        if (!obj || !S.importJSON(obj)) {
          toast('备份文件格式不对');
          return;
        }
        toast('导入完成，已写入共享分区');
      };
      reader.readAsText(file, 'utf-8');
    });

    // 弹层关闭
    $('modalCancel').addEventListener('click', closeModal);
    $('modalOk').addEventListener('click', function () {
      var cb = confirmCb;
      closeModal();
      if (cb) cb();
    });
    $('modalMask').addEventListener('click', function (e) {
      if (e.target === this) closeModal();
    });
    // 位置弹层：点遮罩关闭
    $('sheetMask').addEventListener('click', function (e) {
      if (e.target === this) closeSheet();
    });
  }

  function init() {
    state.share = loadShare();
    state.custom = loadLoc();
    // 初始位置：自定义区县/乡镇优先（locs() 首位），否则宿主 XJ.getCity()，再否则首个内置城市
    var want = window.XJ ? window.XJ.getCity() : null;
    var L = locs();
    state.cityIdx = 0;
    if (want) {
      L.forEach(function (c, i) {
        if (c.name === want.name || (c.lat === want.lat && c.lon === want.lon)) state.cityIdx = i;
      });
    }
    bind();
    render();
    S.onChange = render;
    if (window.XJSync) {
      window.XJSync.onChange = render;
      window.XJSync.init();
    }
    window.addEventListener('focus', render);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) render();
    });
    loadData(false); // 新鲜缓存直接复用，否则拉取
  }

  document.addEventListener('DOMContentLoaded', init);
})();
