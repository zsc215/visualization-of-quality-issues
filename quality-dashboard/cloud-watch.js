/* 公网看板 · 云端自动刷新  v1
   挂在线上（surge）三张看板上，不依赖任何后端 API：
     1. 顶部状态条：在线状态、最近更新时间、记录/表/件数、下次检查倒计时
     2. 每 60 秒拉一次 dashboard_data.js，比对 meta.generated_at
     3. 数据变了就自动重载页面（保留筛选条件），读者不用手动 F5
   本机同步引擎检测到飞书变化 → 重新发布 → CDN 内容更新 → 所有已打开的页面自动刷新。
   配置：window.CLOUD_CONFIG = { pollMs: 60000 }
*/
(function () {
  "use strict";

  var CFG = window.CLOUD_CONFIG || {};
  var POLL = CFG.pollMs || 20000;
  var DATA_URL = CFG.dataUrl || "dashboard_data.js";
  var SRC = (window.LIVE_DATA && window.LIVE_DATA.meta && window.LIVE_DATA.meta.source_url)
    || "https://ai2robotics.feishu.cn/wiki/O9CgwmQqlimfXLkNmYTctwbUnUb";
  var BASE = (window.LIVE_DATA && window.LIVE_DATA.meta && window.LIVE_DATA.meta.generated_at) || "";
  var FILTER_KEY = "cloud_watch_filters";
  var VIEW_KEY = "cloud_watch_view";
  var nextAt = Date.now() + POLL;
  var busy = false, reloadPending = false;

  /* ---------------- 样式 ---------------- */
  var css = [
    '.cwbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;background:#fff;',
    'border:1px solid #e6eaf1;border-left:3px solid #12996b;border-radius:10px;',
    'padding:10px 16px;margin:0 0 16px;box-shadow:0 1px 3px rgba(20,40,80,.04);',
    'font-size:12.5px;color:#6d7a90;line-height:1.5}',
    '.cwbar.off{border-left-color:#e14b4b}',
    '.cw-dot{width:8px;height:8px;border-radius:50%;background:#12996b;',
    'box-shadow:0 0 0 3px #e8f7f1;flex:none}',
    '.cwbar.off .cw-dot{background:#e14b4b;box-shadow:0 0 0 3px #fdeeee}',
    '.cw-mode{font-weight:700;color:#1b2436;white-space:nowrap}',
    '.cw-sep{width:1px;height:14px;background:#e6eaf1}',
    '.cw-item b{color:#1b2436;font-weight:700;font-variant-numeric:tabular-nums}',
    '.cw-next{color:#8a95a8;font-variant-numeric:tabular-nums}',
    '.cw-spacer{flex:1}',
    '.cw-link{color:#3a6df0;text-decoration:none;font-weight:600;white-space:nowrap}',
    '.cw-link:hover{text-decoration:underline}',
    '.cw-btn{border:1px solid #e6eaf1;background:#fbfcfe;color:#1b2436;border-radius:7px;',
    'padding:5px 11px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap}',
    '.cw-btn:hover{border-color:#3a6df0;color:#3a6df0}',
    '.cw-btn:disabled{opacity:.55;cursor:default}',
    '.cw-toast{position:fixed;top:18px;right:18px;z-index:9999;padding:11px 16px;',
    'border-radius:9px;font-size:13px;box-shadow:0 6px 22px rgba(20,40,80,.18);',
    'background:#e8f7f1;color:#12996b;border:1px solid #b8e6d2;max-width:420px}',
    '@media(max-width:760px){.cwbar{gap:6px 10px;padding:9px 12px}}',
    '.cw-alert{display:none;background:#fdeeee;border:1px solid #f4c9c9;border-left:4px solid #e14b4b;',
    'color:#b32d2d;border-radius:9px;padding:11px 15px;margin:0 0 14px;font-size:13px;line-height:1.6}',
    '.cw-alert b{font-weight:700}',
    '.cw-alert.show{display:block}',
    '@media print{.cwbar,.cw-alert{display:none}}'
  ].join("");
  var st = document.createElement("style");
  st.textContent = css;
  document.head.appendChild(st);

  /* ---------------- 状态条 ---------------- */
  var bar = document.createElement("div");
  bar.className = "cwbar";
  bar.innerHTML =
    '<span class="cw-dot"></span><span class="cw-mode" id="cw-mode">在线看板 · 自动同步</span>' +
    '<span class="cw-sep"></span>' +
    '<span class="cw-item">最近更新 <b id="cw-time">—</b></span>' +
    '<span class="cw-item" id="cw-count"></span>' +
    '<span class="cw-item cw-next" id="cw-next"></span>' +
    '<span class="cw-spacer"></span>' +
    '<a class="cw-link" id="cw-src" href="#" target="_blank" rel="noopener">打开飞书表格 ↗</a>' +
    '<button class="cw-btn" id="cw-check" type="button">检查更新</button>';
  var alertBox = document.createElement("div");
  alertBox.className = "cw-alert";
  alertBox.id = "cw-alert";
  var anchor = document.querySelector(".filters") || document.querySelector("header.top");
  if (anchor && anchor.parentNode) {
    anchor.parentNode.insertBefore(alertBox, anchor);
    anchor.parentNode.insertBefore(bar, anchor);
  } else {
    document.body.insertBefore(bar, document.body.firstChild);
    document.body.insertBefore(alertBox, bar);
  }
  document.getElementById("cw-src").href = SRC;

  function $(id) { return document.getElementById(id); }
  function set(id, txt) { var e = $(id); if (e) e.textContent = txt; }

  function render(gen, offline) {
    bar.className = "cwbar" + (offline ? " off" : "");
    set("cw-mode", offline ? "连接异常 · 稍后重试" : "在线看板 · 自动同步");
    set("cw-time", gen || BASE || "—");
    if (window.LIVE_DATA && window.LIVE_DATA.meta) {
      var m = window.LIVE_DATA.meta;
      set("cw-count", m.total_records + " 条 · " + m.table_count + " 张表 · " + m.total_qty + " 件");
    }
  }

  function esc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function toastEl(msg) {
    var e = document.createElement("div");
    e.className = "cw-toast";
    e.textContent = msg;
    document.body.appendChild(e);
    setTimeout(function () { if (e.parentNode) e.parentNode.removeChild(e); }, 4500);
  }

  /* ---------------- 同步健康告警 ----------------
     线上没有后端，但同步引擎每次都会把 data/sync_status.json 一起发布。
     读它就能知道飞书授权是否失效、本机同步服务是否停了，
     避免页面一直展示旧数据却看起来「一切正常」。 */
  function checkStatus() {
    var a = $("cw-alert");
    if (!a) return;
    fetch("data/sync_status.json?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (s) {
        var stale = false, reason = "";
        if (s.ok === false) {
          stale = true;
          var err = String(s.last_error || "").replace(/\s+/g, " ").slice(0, 160);
          reason = "飞书同步失败" + (err ? "（" + err + "）" : "") + "。";
        }
        if (s.last_checked_at) {
          var t = new Date(String(s.last_checked_at).replace(/-/g, "/")).getTime();
          if (!isNaN(t) && Date.now() - t > 30 * 60 * 1000) {
            stale = true;
            reason += " 云端定时任务已超过 30 分钟未同步，可能延迟或暂停。";
          }
        }
        if (stale) {
          a.innerHTML = "<b>⚠ 数据更新延迟</b> —— 当前显示的仍是 " + esc(BASE || "—") +
            " 的数据，飞书里的最新改动还没有上来。" + esc(reason) +
            " 如需立即更新，请到 GitHub Actions 手动运行一次同步任务。";
          a.className = "cw-alert show";
          bar.className = "cwbar off";
          set("cw-mode", "数据同步异常");
        } else {
          a.className = "cw-alert";
        }
      })
      .catch(function () { /* 静态托管没带状态文件时忽略 */ });
  }

  /* ---------------- 筛选条件 / 视图状态跨刷新保留 ----------------
     保存：三个筛选框 +「显示全部」展开状态 + 当前滚动位置。
     这样自动重载后，读者之前看到的视图原样还原，不用重新点一遍。 */
  function snapshotFilters() {
    var out = {}, els = document.querySelectorAll(".filters select[id], .filters input[id]");
    for (var i = 0; i < els.length; i++) out[els[i].id] = els[i].value;
    // 「显示全部」按钮：文本为「仅显示前 40 条」代表处于展开态
    var more = document.getElementById("btn-more");
    out.__showAll = !!(more && more.textContent && more.textContent.indexOf("仅显示前") >= 0);
    // 滚动位置（兼容各浏览器）
    out.__scrollY = Math.round(window.pageYOffset || document.documentElement.scrollTop || document.body.scrollTop || 0);
    try { sessionStorage.setItem(FILTER_KEY, JSON.stringify(out)); } catch (e) {}
  }
  function restoreFilters() {
    var raw;
    try { raw = sessionStorage.getItem(FILTER_KEY); sessionStorage.removeItem(FILTER_KEY); }
    catch (e) { return; }
    if (!raw) return;
    var snap;
    try { snap = JSON.parse(raw); } catch (e) { return; }
    Object.keys(snap || {}).forEach(function (id) {
      if (id.indexOf("__") === 0) return; // 跳过以 __ 开头的视图状态字段
      var el = document.getElementById(id);
      if (!el || el.value === snap[id]) return;
      el.value = snap[id];
      try { el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); }
      catch (e) {}
    });
    // 还原「显示全部」：若之前是展开态，自动点一下按钮切回全部
    if (snap.__showAll) {
      var more = document.getElementById("btn-more");
      if (more && more.style.display !== "none" && more.textContent.indexOf("显示全部") >= 0) {
        try { more.click(); } catch (e) {}
      }
    }
    // 还原滚动位置（表格展开后高度变化，延迟一拍再滚更稳）
    if (typeof snap.__scrollY === "number" && snap.__scrollY > 0) {
      var y = snap.__scrollY;
      setTimeout(function () {
        try { window.scrollTo(0, y); } catch (e) {}
      }, 200);
    }
  }

  /* ---------------- 检查数据更新 ---------------- */
  function check(manual) {
    if (busy || reloadPending) return;
    busy = true;
    var btn = $("cw-check");
    if (manual) { btn.disabled = true; btn.textContent = "检查中…"; }
    var url = DATA_URL + (DATA_URL.indexOf("?") >= 0 ? "&" : "?") + "t=" + Date.now();
    fetch(url, { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })
      .then(function (t) {
        var m = /"generated_at"\s*:\s*"([^"]+)"/.exec(t);
        var gen = m ? m[1] : "";
        busy = false;
        if (manual) { btn.disabled = false; btn.textContent = "检查更新"; }
        render(gen, false);
        checkStatus();
        if (gen && BASE && gen !== BASE && !reloadPending) {
          reloadPending = true;
          snapshotFilters();
          toastEl("检测到飞书新数据，正在更新看板…");
          setTimeout(function () { location.reload(); }, 900);
        } else if (manual && gen === BASE) {
          toastEl("已是最新数据");
        }
        nextAt = Date.now() + POLL;
      })
      .catch(function () {
        busy = false;
        if (manual) { btn.disabled = false; btn.textContent = "检查更新"; }
        render(BASE, true);
        nextAt = Date.now() + POLL;
      });
  }

  function countdown() {
    if (reloadPending) return;
    var left = Math.max(0, Math.ceil((nextAt - Date.now()) / 1000));
    set("cw-next", "每 " + Math.round(POLL / 1000) + " 秒自动检查 · 下次 " + left + "s");
  }

  /* ---------------- 启动 ---------------- */
  render(BASE, false);
  checkStatus();
  countdown();
  setInterval(countdown, 1000);
  setInterval(function () { check(false); }, POLL);
  $("cw-check").addEventListener("click", function () { check(true); });

  // 用户从别的窗口/标签切回看板时立刻查一次，不用等倒计时
  function onShow() { if (!document.hidden) { check(false); checkStatus(); } }
  document.addEventListener("visibilitychange", onShow);
  window.addEventListener("focus", onShow);

  window.addEventListener("load", function () { setTimeout(restoreFilters, 60); });

  /* 实时留存视图状态：用户点「显示全部」或滚动时立即记一笔，
     这样自动重载、手动 F5、关标签再打开都能还原，不用重新点回去。 */
  var moreBtn = document.getElementById("btn-more");
  if (moreBtn) {
    moreBtn.addEventListener("click", function () { setTimeout(snapshotFilters, 0); });
  }
  var scrollTimer = null;
  window.addEventListener("scroll", function () {
    if (scrollTimer) return;
    scrollTimer = setTimeout(function () { scrollTimer = null; snapshotFilters(); }, 400);
  }, { passive: true });
  window.addEventListener("beforeunload", snapshotFilters);
})();
