/* ===== 天气预报 weather-pro · 页面交互 =====
 * 两个标签页：天气（城市栏 + 今日大卡 + 逐日列表 15/30 天切换）/ 我的（同步与备份）。
 * 数据源：Open-Meteo 免费无 key（支持 CORS），forecast_days=16；
 * 30 天模式 = 前 16 天实况预报 + 后 14 天趋势估算（tmax/tmin 最小二乘线性外推，降水概率取均值）。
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
    cityIdx: 0,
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

  /* ---------- 拉取 ---------- */
  function fetchData(city) {
    var url = 'https://api.open-meteo.com/v1/forecast' +
      '?latitude=' + city.lat + '&longitude=' + city.lon +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max' +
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
        return { city: city.name, lat: city.lat, lon: city.lon, daily: days, fetchedAt: Date.now() };
      });
  }

  function loadData(force) {
    if (state.loading) return;
    var city = cities()[state.cityIdx] || cities()[0];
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
    var c = cacheSource(cities()[state.cityIdx]);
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

  /* ---------- 渲染：天气页 ---------- */
  function renderWeather() {
    var city = cities()[state.cityIdx] || cities()[0];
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
        '降水量 ' + (d.prcp == null ? '—（估算日无降水量）' : r1(d.prcp) + ' mm') +
        ' · 降水概率 ' + r0(d.prob) + '%' +
        ' · ' + esc(d.date) +
        (d.est ? ' · 趋势估算值' : '') +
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
      var n = cities().length;
      state.cityIdx = (state.cityIdx - 1 + n) % n;
      state.expanded = {};
      loadData(false);
    });
    $('btnCityNext').addEventListener('click', function () {
      var n = cities().length;
      state.cityIdx = (state.cityIdx + 1) % n;
      state.expanded = {};
      loadData(false);
    });

    $('btnR15').addEventListener('click', function () { state.range = 15; render(); });
    $('btnR30').addEventListener('click', function () { state.range = 30; render(); });

    // 逐日行：点行展开/收起详情
    $('dayList').addEventListener('click', function (e) {
      var row = e.target.closest('.day-row');
      if (!row) return;
      var d = row.dataset.date;
      if (state.expanded[d]) delete state.expanded[d];
      else state.expanded[d] = true;
      row.classList.toggle('open', !!state.expanded[d]);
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
  }

  function init() {
    state.share = loadShare();
    // 初始城市：宿主模式默认 XJ.getCity()（按名称匹配城市表），否则首个
    var want = window.XJ ? window.XJ.getCity() : null;
    var cs = cities();
    state.cityIdx = 0;
    if (want) {
      cs.forEach(function (c, i) {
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
