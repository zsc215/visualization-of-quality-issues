#!/usr/bin/env node
/**
 * 每日问题收集表 → 质量看板数据同步
 * ------------------------------------------------------------------
 * 用法：
 *   node scripts/sync.mjs                 云端模式：用飞书自建应用凭证读表（GitHub Actions 走这个）
 *   node scripts/sync.mjs --offline        离线模式：读 data/ndjson/rec_*.ndjson（本地自测用，无需凭证）
 *
 * 依赖：仅 Node 18+ 内置模块（fetch/fs），无需 npm install。
 *
 * 环境变量（云端模式必填，GitHub Actions 从 secrets 注入）：
 *   FEISHU_APP_ID     飞书自建应用 app_id
 *   FEISHU_APP_SECRET 飞书自建应用 app_secret
 *   FEISHU_BASE_TOKEN 多维表格 app_token（每日问题收集表）
 *   SOURCE_URL        (可选) 源表 wiki 链接
 *
 * 产出：
 *   dashboard_data.js        window.LIVE_DATA = {...}   （看板优先读这个）
 *   index.html               把内嵌 payload 更新为最新（fallback）
 *   data/sync_status.json    同步状态，cloud-watch.js 读它做健康告警
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OFFLINE = process.argv.includes('--offline');
const APP_ID = process.env.FEISHU_APP_ID;
const APP_SECRET = process.env.FEISHU_APP_SECRET;
const BASE_TOKEN = process.env.FEISHU_BASE_TOKEN;
const SOURCE_URL = process.env.SOURCE_URL ||
  'https://ai2robotics.feishu.cn/wiki/O9CgwmQqlimfXLkNmYTctwbUnUb';
const SOURCE_TITLE = '每日问题收集表';
const API = 'https://open.feishu.cn/open-apis';

if (!OFFLINE) {
  for (const [n, v] of [['FEISHU_APP_ID', APP_ID], ['FEISHU_APP_SECRET', APP_SECRET], ['FEISHU_BASE_TOKEN', BASE_TOKEN]]) {
    if (!v) { console.error(`缺少环境变量 ${n}`); process.exit(1); }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 带限流重试的 HTTP 请求：飞书偶发 1254290/429 TooManyRequest 时指数退避重试
async function http(url, opts = {}, attempt = 0) {
  const MAX_RETRY = 5;
  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`非JSON响应 ${res.status}: ${text.slice(0, 200)}`); }
  if (json.code !== undefined && json.code !== 0) {
    const isRateLimit = json.code === 1254290 || json.code === 1254291 || json.code === 1254607 || json.code === 429 || res.status === 429;
    if (isRateLimit && attempt < MAX_RETRY) {
      const wait = Math.min(3000 * Math.pow(2, attempt), 30000);
      console.log(`[sync] 飞书限流(code=${json.code})，${(wait / 1000).toFixed(1)}s 后重试 ${attempt + 1}/${MAX_RETRY}`);
      await sleep(wait);
      return http(url, opts, attempt + 1);
    }
    const hint = json.code === 99991663 || json.code === 99991672
      ? '（请确认自建应用已开通「多维表格」读取权限，并将该多维表格添加为应用可用范围）' : '';
    throw new Error(`API code=${json.code} msg=${json.msg} ${hint}`);
  }
  return json;
}

async function tenantToken() {
  const j = await http(`${API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
  });
  return j.tenant_access_token;
}

async function listTables(token) {
  const out = [];
  let pageToken = '';
  do {
    const url = `${API}/bitable/v1/apps/${BASE_TOKEN}/tables?page_size=100` +
      (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '');
    const j = await http(url, { headers: { Authorization: `Bearer ${token}` } });
    (j.data.items || []).forEach(t => out.push({ id: t.table_id, name: t.name }));
    pageToken = j.data.has_more ? (j.data.page_token || '') : '';
  } while (pageToken);
  return out;
}

async function listRecords(token, tableId) {
  const out = [];
  let pageToken = '';
  do {
    const url = `${API}/bitable/v1/apps/${BASE_TOKEN}/tables/${tableId}/records?page_size=100` +
      (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '');
    const j = await http(url, { headers: { Authorization: `Bearer ${token}` } });
    for (const item of (j.data.items || [])) {
      const norm = { ...(item.fields || {}) };
      norm.record_id = item.record_id;
      out.push(norm);
    }
    pageToken = j.data.has_more ? (j.data.page_token || '') : '';
  } while (pageToken);
  return out;
}

/* ---------------- 归一化（与现有看板 100% 一致的映射规则） ---------------- */
// 兼容两种数据源：标准 API（select=[{text}]、datetime=毫秒）与离线 ndjson（select=["文本"]、datetime=ISO 字符串）
const first = v => {
  if (Array.isArray(v)) {
    if (!v.length) return '';
    const x = v[0];
    if (x && typeof x === 'object') return x.text ?? x.name ?? x.en ?? '';
    return x ?? '';
  }
  return v ?? '';
};
const asDate = v => {
  if (!v) return null;
  // 飞书日期是东八区零点的毫秒时间戳；toISOString() 按 UTC 会少一天，先 +8h 再取日期
  if (typeof v === 'number') return new Date(v + 8 * 3600 * 1000).toISOString().slice(0, 10);
  // ISO 字符串带 +08:00 时区时也按东八区取日期，避免被当成 UTC
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : String(v).slice(0, 10);
};
function isoWeek(date) {
  if (!date) return null;
  const dt = new Date(`${date}T00:00:00Z`);
  const day = dt.getUTCDay() || 7;                       // 周一=1..周日=7
  const mon = new Date(dt); mon.setUTCDate(dt.getUTCDate() - day + 1);
  const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
  const target = new Date(mon); target.setUTCDate(target.getUTCDate() + 3);
  const firstThu = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const fd = firstThu.getUTCDay() || 7;
  firstThu.setUTCDate(firstThu.getUTCDate() - fd + 1);
  const weekNo = 1 + Math.round((target - firstThu) / (7 * 86400000));
  const p2 = n => String(n).padStart(2, '0');
  return {
    week_start: mon.toISOString().slice(0, 10),
    week_end: sun.toISOString().slice(0, 10),
    week_label: `${target.getUTCFullYear()}-W${p2(weekNo)}`,
    week_range: `${p2(mon.getUTCMonth()+1)}/${p2(mon.getUTCDate())}\u2013${p2(sun.getUTCMonth()+1)}/${p2(sun.getUTCDate())}`,
  };
}
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const hasArr = v => Array.isArray(v) ? v.length > 0 : !!v;

function normalize(raw, tableName) {
  const o = raw;
  const date = asDate(first(o['日期']));
  const ret = first(o['返回时间']);
  const ship = first(o['寄出返修日期']) || first(o['寄出快递单号']) || first(o['寄回快递单号']);
  const hasReturn = !!ret, hasShip = !!ship;
  const closure = hasReturn ? '已返回' : (hasShip ? '已寄出返修' : '未闭环');
  const strategy0 = first(o['临时应对策略']);
  return {
    id: o.record_id || '',
    date,
    week: isoWeek(date),
    product: first(o['不良品']) || first(o['物料名称']) || '未填写',
    qty: num(first(o['不良数量'])),
    defect_type: first(o['不良类型']) || '未分类',
    batch: first(o['批次']) || '未标注',
    supplier: first(o['供应商']) || tableName,
    supplier_table: tableName,
    status: first(o['处理状态']) || '未填写',
    strategy: String(strategy0).startsWith('更换SN') ? '' : strategy0,
    desc: first(o['问题描述']),
    sn: String(first(o['SN']) || ''),
    device: first(o['设备编号']),
    robot: first(o['机器人编号']),
    inspect_qty: num(first(o['检验数量'])),
    has_return: hasReturn,
    has_ship: hasShip,
    has_8d: hasArr(o['8D报告']),
    has_img: hasArr(o['不良图片']),
    closure,
  };
}

function uniq(a) { return [...new Set(a)]; }
function buildMeta(records, tableCount) {
  const dated = records.filter(r => r.date);
  const dates = dated.map(r => r.date).sort();
  const p2 = n => String(n).padStart(2, '0');
  const now = new Date(Date.now() + 8 * 3600000);
  const stamp = `${now.getUTCFullYear()}-${p2(now.getUTCMonth()+1)}-${p2(now.getUTCDate())} ` +
    `${p2(now.getUTCHours())}:${p2(now.getUTCMinutes())}:${p2(now.getUTCSeconds())}`;
  const suppliers = uniq(records.map(r => r.supplier)).sort();
  const weeks = uniq(records.filter(r => r.week).map(r => r.week.week_start)).sort();
  return {
    source_title: SOURCE_TITLE, source_url: SOURCE_URL,
    total_records: records.length, dated_records: dated.length,
    undated_records: records.length - dated.length,
    date_min: dates[0] || null, date_max: dates[dates.length - 1] || null,
    table_count: tableCount, supplier_count: suppliers.length, week_count: weeks.length,
    total_qty: records.reduce((s, r) => s + r.qty, 0),
    weeks, suppliers, tables: uniq(records.map(r => r.supplier_table)).sort(),
    generated_at: stamp,
  };
}

function writeOutputs(records, meta) {
  const payload = JSON.stringify({ meta, records });
  fs.writeFileSync(path.join(ROOT, 'dashboard_data.js'), 'window.LIVE_DATA = ' + payload + ';\n', 'utf8');
  const idxPath = path.join(ROOT, 'index.html');
  if (fs.existsSync(idxPath)) {
    let html = fs.readFileSync(idxPath, 'utf8');
    html = html.replace(/(<script id="payload" type="application\/json">)[\s\S]*?(<\/script>)/,
      (m, a, b) => a + payload.replace(/<\//g, '<\\/') + b);
    fs.writeFileSync(idxPath, html, 'utf8');
  }
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'sync_status.json'), JSON.stringify({
    ok: true, last_error: '', last_checked_at: meta.generated_at,
    total_records: meta.total_records, generated_at: meta.generated_at,
  }, null, 2), 'utf8');
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const started = Date.now();
  const records = [];
  let tableCount = 0;

  if (OFFLINE) {
    console.log('[sync] 离线模式：读取 data/ndjson/rec_*.ndjson');
    const dir = path.join(ROOT, 'data', 'ndjson');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.ndjson'));
    for (const f of files) {
      const name = f.replace(/^rec_/, '').replace(/\.ndjson$/, '');
      let n = 0;
      for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        records.push(normalize(JSON.parse(line), name)); n++;
      }
      tableCount++;
      console.log(`[sync]   ${name}: ${n} 条`);
    }
  } else {
    console.log('[sync] 获取 tenant_access_token ...');
    const token = await tenantToken();
    console.log('[sync] 列出数据表 ...');
    const tables = await listTables(token);
    tableCount = tables.length;
    console.log(`[sync] 共 ${tableCount} 张表`);
    for (const t of tables) {
      const rows = await listRecords(token, t.id);
      rows.forEach(r => records.push(normalize(r, t.name)));
      console.log(`[sync]   ${t.name}: ${rows.length} 条`);
    }
  }

  const meta = buildMeta(records, tableCount);
  writeOutputs(records, meta);
  console.log(`[sync] 完成：${records.length} 条，${meta.table_count} 张表，生成于 ${meta.generated_at}，耗时 ${((Date.now()-started)/1000).toFixed(1)}s`);
})().catch(err => {
  console.error('[sync] 失败：', err);
  try {
    fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
    const p2 = n => String(n).padStart(2, '0');
    const d = new Date(Date.now() + 8 * 3600000);
    const stamp = `${d.getUTCFullYear()}-${p2(d.getUTCMonth()+1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
    fs.writeFileSync(path.join(ROOT, 'data', 'sync_status.json'), JSON.stringify({
      ok: false, last_error: String(err?.message || err).slice(0, 300), last_checked_at: stamp,
    }, null, 2), 'utf8');
  } catch {}
  process.exit(1);
});
