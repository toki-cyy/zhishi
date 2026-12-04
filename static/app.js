/* 知拾 V1 — 剪藏 / 结构化 / 写作唤起 / 埋点
   纯前端可独立运行（localStorage）；若检测到 /api/ping，则切到服务端 SQLite + API。 */
(() => {
'use strict';

/* ---------------- 存储层 ---------------- */
/* 安全存储：内嵌 iframe 里 localStorage 可能被浏览器禁用，
   一旦禁用直接抛 SecurityError，整个页面就点不动了。这里改成可用则用、不可用退内存。 */
const S = (() => {
  try {
    const ls = window.localStorage;
    const probe = '__zs_probe__';
    ls.setItem(probe, '1'); ls.removeItem(probe);
    return ls;
  } catch (e) {
    const mem = new Map();
    return {
      getItem: k => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: k => { mem.delete(k); }
    };
  }
})();

function fatal(msg) {
  try {
    let el = document.getElementById('fatal');
    if (!el) { el = document.createElement('div'); el.id = 'fatal'; document.body.prepend(el); }
    el.style.cssText = 'background:#b42318;color:#fff;padding:10px 14px;font:13px/1.6 system-ui;position:relative;z-index:999999';
    el.textContent = '页面出错：' + msg + '（把这句发给我就能定位）';
  } catch (e) {}
}
window.addEventListener('error', e => fatal(e.message || '脚本错误'));
window.addEventListener('unhandledrejection', e => fatal((e.reason && e.reason.message) || '异步错误'));

/* 用户粘进来的往往不是干净的网址，而是整段分享文案：
   「【我可以报工伤吗 - 酱酱 | 小红书】😆 eGjV5ER9McVThMK 😆 https://www.xiaohongshu.com/discovery/item/xxx?xsec_token=…」
   所以要先从文案里把链接捞出来，再把分享用的 token 参数去掉，否则同一篇文章会被当成多条。 */
function pickUrl(text) {
  const s = String(text || '');
  const m = s.match(/https?:\/\/[^\s"'<>，。、；：）】\]]+/i);
  if (m) return m[0].replace(/[.,;:!?)\]]+$/, '');
  const m2 = s.match(/((?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s"'<>，。、；：）】\]]+)/i);
  if (m2) return 'https://' + m2[1].replace(/[.,;:!?)\]]+$/, '');
  return '';
}

function normalizeUrl(u) {
  try {
    const url = new URL(u);
    const drop = /^(utm_|xsec_|share|spm|from|source|scene|sharer_|sharetime|clicktime|enterid|isappinstalled|appuid|apptime|author_share|wxshare|tt_from|timestamp|_t|_r)/i;
    [...url.searchParams.keys()].forEach(k => { if (drop.test(k)) url.searchParams.delete(k); });
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch (e) { return String(u || ''); }
}

const K = { cards: 'zs.cards.v1', events: 'zs.events.v1', doc: 'zs.doc.v1' };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const LocalStore = {
  mode: 'local',
  async all() { try { return JSON.parse(S.getItem(K.cards) || '[]'); } catch { return []; } },
  async save(list) { S.setItem(K.cards, JSON.stringify(list)); },
  async add(card) { const l = await this.all(); l.unshift(card); await this.save(l); return card; },
  async update(id, patch) { const l = await this.all(); const i = l.findIndex(c => c.id === id); if (i > -1) { l[i] = { ...l[i], ...patch }; await this.save(l); } },
  async remove(id) { const l = await this.all(); await this.save(l.filter(c => c.id !== id)); },
  async events() { try { return JSON.parse(S.getItem(K.events) || '[]'); } catch { return []; } },
  async logEvent(e) { const l = await this.events(); l.push(e); if (l.length > 500) l.splice(0, l.length - 500); S.setItem(K.events, JSON.stringify(l)); },
  async clear() { S.removeItem(K.cards); S.removeItem(K.events); },
  async fetchUrl() { return { ok: false, reason: 'cors' }; }
};

const RemoteStore = {
  mode: 'remote',
  async all() { const r = await fetch('/api/cards'); return (await r.json()).cards || []; },
  async add(card) { const r = await fetch('/api/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card) }); return (await r.json()).card; },
  async update(id, patch) { await fetch('/api/cards/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); },
  async remove(id) { await fetch('/api/cards/' + id, { method: 'DELETE' }); },
  async events() { const r = await fetch('/api/events'); return (await r.json()).events || []; },
  async logEvent(e) { fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(e) }); },
  async clear() { await fetch('/api/clear', { method: 'POST' }); },
  async fetchUrl(url) {
    const r = await fetch('/api/fetch?url=' + encodeURIComponent(url));
    return await r.json();
  }
};

let store = LocalStore;

/* ---------------- 文本处理 ---------------- */
const { cleanText, structure, suggest, ngrams, docKeywords } = ZSCore;

/* ---------------- UI ---------------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
let CARDS = [];
let EVENTS = [];
let currentFilter = null;
let pending = null;   // 待保存的卡片
const exposed = new Set();  // 本次页面会话已计入曝光的卡
let citeMap = {};     // 文档内引用编号

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, 2200);
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmtTime(ts) { const d = new Date(ts); const p = n => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; }

async function load() {
  CARDS = await store.all();
  EVENTS = await store.events();
  $('#navCount').textContent = CARDS.length;
  renderLib(); renderData();
  $('#storeBadge').textContent = store.mode === 'remote' ? 'SQLite + API' : '本地浏览器';
  $('#storeBadge').classList.toggle('remote', store.mode === 'remote');
  $('#mdStore').textContent = store.mode === 'remote'
    ? '当前：服务端 SQLite（zhishi.db），接口 /api/*，可跨设备。'
    : '当前：浏览器 localStorage。数据不出这台设备，换浏览器会丢；启动 api 服务后自动切换。';
}

function switchView(v) {
  $$('.navitem').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  $$('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v));
  if (v === 'lib') renderLib();
  if (v === 'data') renderData();
  if (v === 'write') { $('#docBody').focus(); runSuggest(); }
}

/* —— 剪藏 —— */

/* 分享文案里其实自带标题：小红书是【标题 - 作者 | 小红书 …】，抖音是「看看【xx的作品】」。
   抓不到正文的时候，这两样（标题 + 链接）已经够建一张能被唤起的卡了。 */
function pickTitle(text) {
  const s = String(text || '');
  const m = s.match(/【([^】]{2,80})】/);
  let t = m ? m[1] : s.split(/https?:/i)[0];
  t = t.replace(/[【】]/g, '')
       .split(/\s+[-–—|]\s+/)[0]
       .replace(/\s*[-–—|]\s*(小红书|抖音|知乎|微博|B站|快手|哔哩哔哩).*$/i, '')
       .replace(/[😆😂🤣✨💕🔥👍🎉\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
       .trim();
  return t.slice(0, 40);
}

async function saveLinkOnly() {
  const box = $('#clipUrl');
  const raw = box.value.trim();
  if (!raw) return toast('先贴链接，或者整段分享文案');
  const url = normalizeUrl(pickUrl(raw));
  if (!url) return toast('没从里面找到链接');
  const dup = CARDS.find(c => c.url && normalizeUrl(c.url) === url);
  if (dup) { toast('这条已经存过了：' + dup.title); return openDrawer(dup.id); }
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
  const guessed = $('#clipTitle').value.trim() || pickTitle(box.dataset.raw || raw) || host;
  const tags = ngrams(guessed, 3).slice(0, 3).map(x => x.w);
  const card = {
    id: uid(), createdAt: Date.now(), kind: 'link',
    title: guessed, url, site: host,
    summary: '只存了链接，没抓正文。写作时按标题和标签认它，点开可回原文。',
    points: [], evidence: [],
    tags: tags.length ? tags : [host],
    keywords: tags.length ? tags : [host]
  };
  await store.add(card);
  await load();
  toast('已存为链接卡片');
  switchView('lib');
}

async function doFetch() {
  const raw = $('#clipUrl').value.trim();
  if (!raw) return toast('先贴链接，或者直接把正文粘到下面');
  const url = pickUrl(raw);
  $('#clipUrl').dataset.raw = raw;
  if (!url) {
    toast('没从这段文字里找到链接，直接把正文粘到下面就行');
    $('#clipRaw').focus(); return;
  }
  const norm = normalizeUrl(url);
  if ($('#clipUrl').value !== url) $('#clipUrl').value = url;  // 回填干净链接，让人看见识别结果
  const dup = CARDS.find(c => c.url && normalizeUrl(c.url) === norm);
  if (dup) { toast('这条已经存过了：' + dup.title); return openDrawer(dup.id); }
  if (store.mode !== 'remote') {
    toast('已识别链接。在线版抓不到跨域网页，把正文粘到下面一样能用');
    $('#clipRaw').focus(); return;
  }
  toast('抓取中…');
  const r = await store.fetchUrl(norm);
  if (!r.ok) { toast(r.reason || '抓不到正文，把正文粘进来吧'); $('#clipRaw').focus(); return; }
  $('#clipRaw').value = r.text || '';
  $('#clipTitle').value = r.title || '';
  toast(`抓到 ${(r.text || '').length} 字，点「结构化」`);
}

function doExtract() {
  const raw = $('#clipRaw').value.trim();
  if (raw.length < 40) return toast('正文太短，至少 40 字');
  const url = normalizeUrl(pickUrl($('#clipUrl').value));
  const built = structure(raw, $('#clipTitle').value.trim(), url);
  if (!built) return toast('没切出句子，检查一下内容');
  pending = { ...built, id: uid(), createdAt: Date.now(), site: url ? new URL(url).hostname.replace(/^www\./, '') : '手动粘贴' };
  $('#reviewPanel').hidden = false;
  $('#reviewMeta').textContent = `${built.sentenceCount} 句 → 观点 ${built.points.length} · 论据 ${built.evidence.length}`;
  $('#revSummary').value = built.summary;
  renderEditable('#revPoints', built.points);
  renderEditable('#revEvidence', built.evidence);
  renderTagEditor(built.tags);
  if ($('#reviewPanel').scrollIntoView) $('#reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderEditable(sel, list) {
  const box = $(sel); box.innerHTML = '';
  list.forEach(txt => {
    const li = document.createElement('li');
    const inp = document.createElement('input');
    inp.value = txt;
    const del = document.createElement('button'); del.textContent = '×';
    del.onclick = () => li.remove();
    li.append(inp, del); box.append(li);
  });
  const add = document.createElement('button');
  add.className = 'ghost'; add.style.marginTop = '4px'; add.textContent = '+ 加一条';
  add.onclick = () => {
    const li = document.createElement('li');
    const inp = document.createElement('input'); inp.placeholder = '手写一条';
    const del = document.createElement('button'); del.textContent = '×'; del.onclick = () => li.remove();
    li.append(inp, del); box.append(li);
  };
  box.append(add);
}

let editingTags = [];
function renderTagEditor(tags) {
  editingTags = [...tags];
  const box = $('#revTags');
  const draw = () => {
    box.innerHTML = '';
    editingTags.forEach((t, i) => {
      const s = document.createElement('span'); s.className = 'tag';
      s.textContent = t + ' ×'; s.style.cursor = 'pointer';
      s.onclick = () => { editingTags.splice(i, 1); draw(); };
      box.append(s);
    });
    const inp = document.createElement('input'); inp.placeholder = '+ 标签';
    inp.onkeydown = e => { if (e.key === 'Enter' && inp.value.trim()) { editingTags.push(inp.value.trim()); inp.value = ''; draw(); } };
    box.append(inp);
  };
  draw();
}

async function saveCard() {
  if (!pending) return;
  const points = [...$('#revPoints').querySelectorAll('input')].map(i => i.value.trim()).filter(Boolean);
  const evidence = [...$('#revEvidence').querySelectorAll('input')].map(i => i.value.trim()).filter(Boolean);
  const card = {
    ...pending,
    summary: $('#revSummary').value.trim(),
    points, evidence,
    tags: editingTags.slice(0, 8),
    keywords: [...new Set([...(pending.keywords || []), ...editingTags])]
  };
  await store.add(card);
  pending = null;
  $('#reviewPanel').hidden = true;
  $('#clipRaw').value = ''; $('#clipTitle').value = ''; $('#clipUrl').value = '';
  await load();
  toast('已存进知识库');
  switchView('lib');
}

/* —— 知识库 —— */
function renderLib() {
  const q = $('#globalSearch').value.trim().toLowerCase();
  const cloud = $('#tagCloud'); cloud.innerHTML = '';
  const tagCount = new Map();
  CARDS.forEach(c => (c.tags || []).forEach(t => tagCount.set(t, (tagCount.get(t) || 0) + 1)));
  [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).forEach(([t, n]) => {
    const el = document.createElement('span');
    el.className = 'tag plain' + (currentFilter === t ? ' on' : '');
    el.textContent = `${t} ${n}`;
    el.onclick = () => { currentFilter = currentFilter === t ? null : t; renderLib(); };
    cloud.append(el);
  });

  let list = CARDS;
  if (currentFilter) list = list.filter(c => (c.tags || []).includes(currentFilter));
  if (q) list = list.filter(c => [c.title, c.summary, ...(c.tags || []), ...(c.points || []), ...(c.evidence || [])].join(' ').toLowerCase().includes(q));

  const box = $('#cardList'); box.innerHTML = '';
  $('#libEmpty').hidden = list.length > 0;
  list.forEach(c => {
    const el = document.createElement('div'); el.className = 'card';
    el.innerHTML = `<b>${esc(c.title)}</b><p>${esc(c.summary)}</p>
      <div class="cf">${c.kind === 'link' ? '<span class="kindtag">仅链接</span>' : ''}${(c.tags || []).slice(0, 4).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <div class="src">${esc(c.site || '')} · ${c.points ? c.points.length : 0} 观点 / ${c.evidence ? c.evidence.length : 0} 论据 · ${fmtTime(c.createdAt)}</div>`;
    el.onclick = () => openDrawer(c.id);
    box.append(el);
  });
}

let drawerTags = [];

function renderDrawerTags() {
  const box = $('#drTags');
  box.innerHTML = '';
  drawerTags.forEach((t, i) => {
    const sp = document.createElement('span');
    sp.className = 'tag'; sp.textContent = t + ' ×'; sp.style.cursor = 'pointer';
    sp.onclick = () => { drawerTags.splice(i, 1); renderDrawerTags(); };
    box.append(sp);
  });
  const inp = document.createElement('input');
  inp.placeholder = '+ 标签';
  inp.onkeydown = e => {
    if (e.key === 'Enter' && inp.value.trim()) { drawerTags.push(inp.value.trim()); inp.value = ''; renderDrawerTags(); }
  };
  box.append(inp);
}

function openDrawer(id) {
  const c = CARDS.find(x => x.id === id); if (!c) return;
  $('#drTitle').value = c.title;
  $('#drSource').textContent = [c.site, c.url, c.createdAt ? fmtTime(c.createdAt) : ''].filter(Boolean).join(' · ');
  drawerTags = [...(c.tags || [])];
  renderDrawerTags();
  const openA = $('#drOpen');
  if (c.url) { openA.href = c.url; openA.hidden = false; } else { openA.hidden = true; }
  $('#drSummary').textContent = c.summary || '（无摘要）';
  $('#drPoints').innerHTML = (c.points || []).map(t => `<li>${esc(t)}</li>`).join('') || '<li class="meta">无</li>';
  $('#drEvidence').innerHTML = (c.evidence || []).map(t => `<li>${esc(t)}</li>`).join('') || '<li class="meta">无</li>';
  const rel = CARDS.filter(x => x.id !== c.id).map(x => {
    const hay = (x.tags || []).join(' ');
    const common = (c.tags || []).filter(t => hay.includes(t));
    return { x, common };
  }).filter(o => o.common.length).slice(0, 3);
  $('#drRelated').innerHTML = rel.length
    ? rel.map(o => `<div>${esc(o.x.title)}<br><span class="meta">共同标签：${esc(o.common.join('、'))}</span></div>`).join('')
    : '<span class="meta">暂无共同标签的卡片</span>';
  $('#drSave').onclick = async () => {
    const t = $('#drTitle').value.trim();
    if (!t) { toast('标题不能空'); return; }
    await store.update(id, {
      title: t,
      tags: drawerTags.slice(0, 8),
      keywords: [...new Set([...(c.keywords || []), ...drawerTags])]
    });
    await load();
    toast('已保存');
  };
  $('#drDelete').onclick = async () => {
    if (!confirm('删除后不能恢复，确定？')) return;
    await store.remove(id); await load(); $('#drawer').hidden = true; toast('已删除');
  };
  $('#drawer').hidden = false;
}

/* —— 写作唤起 —— */
let sugTimer = null;
function runSuggest() {
  clearTimeout(sugTimer);
  sugTimer = setTimeout(async () => {
    const text = $('#docBody').value;
    $('#wordCount').textContent = (text.replace(/\s/g, '').length) + ' 字';
    const { keys, hits } = suggest(text, CARDS);
    $('#writingKeys').innerHTML = keys.map(k => `<span>${esc(k)}</span>`).join('') || '';
    const box = $('#sugList');
    if (!hits.length) {
      box.innerHTML = '<p class="hint">' + (keys.length ? '识别到主题词，但库里没有足够相关的卡——不推，避免打扰。' : '还没识别到主题词。多写两句。') + '</p>';
      updateSugStat(); return;
    }
    box.innerHTML = '';
    hits.forEach(h => {
      const c = h.card;
      if (!exposed.has(c.id + '|' + h.words.join(''))) {
        exposed.add(c.id + '|' + h.words.join(''));
        store.logEvent({ t: 'expose', cardId: c.id, at: Date.now(), words: h.words });
      }
      const el = document.createElement('div'); el.className = 'sug';
      el.innerHTML = `<div class="why">你正在写「${esc(h.words.join('、'))}」，这张卡里有</div>
        <b>${esc(c.title)}</b>
        <p>${esc((c.points && c.points[0]) || c.summary || '')}</p>
        <div class="acts"><button class="primary">插入引用</button><button class="ghost">不相关</button></div>`;
      el.querySelector('.primary').onclick = () => insertCitation(c, h.words);
      el.querySelector('.ghost').onclick = () => {
        store.logEvent({ t: 'dismiss', cardId: c.id, at: Date.now(), words: h.words });
        el.remove(); updateSugStat();
      };
      box.append(el);
    });
    updateSugStat();
  }, 420);
}

function insertCitation(card, words) {
  const ta = $('#docBody');
  let n = citeMap[card.id];
  if (!n) { n = Object.keys(citeMap).length + 1; citeMap[card.id] = n; }
  const body = ta.value;
  const splitter = '\n\n参考文献\n';
  const idx = body.indexOf(splitter);
  const main = idx > -1 ? body.slice(0, idx) : body;
  const refs = idx > -1 ? body.slice(idx + splitter.length) : '';
  const pos = ta.selectionStart <= main.length ? ta.selectionStart : main.length;
  const marker = `[${n}]`;
  const newMain = main.slice(0, pos) + marker + main.slice(pos);
  const refLine = `${n}. ${card.title}${card.site ? '（' + card.site + '）' : ''}`;
  const refLines = refs.split('\n').filter(Boolean);
  if (!refLines.includes(refLine)) refLines.push(refLine);
  ta.value = newMain + splitter + refLines.sort((a, b) => parseInt(a) - parseInt(b)).join('\n');
  ta.focus();
  ta.selectionStart = ta.selectionEnd = pos + marker.length;
  store.logEvent({ t: 'insert', cardId: card.id, at: Date.now(), words });
  updateSugStat();
  toast('已插入 ' + marker + '，文末自动生成参考文献');
}

function updateSugStat() {
  const today = EVENTS.filter(e => Date.now() - e.at < 86400000);
  const ex = today.filter(e => e.t === 'expose').length;
  const ins = today.filter(e => e.t === 'insert').length;
  $('#sugStat').textContent = `近 24 小时唤起 ${ex} 次 · 采纳 ${ins} 次`;
}

function exportMd() {
  const title = $('#docTitle').value.trim() || '未命名';
  const body = $('#docBody').value;
  const blob = new Blob([`# ${title}\n\n${body}\n`], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = title.replace(/[\\/:*?"<>|]/g, '_') + '.md';
  a.click();
  toast('已导出 Markdown');
}

/* —— 数据 —— */
async function renderData() {
  EVENTS = await store.events();
  const cards = CARDS.length;
  const ex = EVENTS.filter(e => e.t === 'expose').length;
  const ins = EVENTS.filter(e => e.t === 'insert').length;
  const dis = EVENTS.filter(e => e.t === 'dismiss').length;
  const cover = cards ? Math.round(CARDS.filter(c => (c.tags || []).length >= 3).length / cards * 100) : 0;
  const adopt = ex ? Math.round(ins / ex * 100) : 0;
  const kpis = [
    ['知识存量', cards, '张卡片'],
    ['唤起次数', ex, '自动推送，不含手动检索'],
    ['采纳次数', ins, '点了「插入引用」'],
    ['采纳率', adopt + '%', '判断标准：过低=没用，过高=打扰'],
    ['被判定不相关', dis, '用户主动点了「不相关」'],
    ['标签完整度', cover + '%', '≥3 个标签的卡占比']
  ];
  $('#kpis').innerHTML = kpis.map(([k, v, s]) => `<div class="kpi"><span>${k}</span><b>${v}</b><small>${s}</small></div>`).join('');
  const tb = $('#eventTable').querySelector('tbody');
  const list = [...EVENTS].reverse().slice(0, 60);
  $('#dataEmpty').hidden = list.length > 0;
  tb.innerHTML = list.map(e => {
    const c = CARDS.find(x => x.id === e.cardId);
    const label = { expose: '唤起', insert: '采纳', dismiss: '不相关' }[e.t] || e.t;
    const cls = e.t === 'insert' ? 'ins' : (e.t === 'dismiss' ? 'dis' : '');
    return `<tr><td>${fmtTime(e.at)}</td><td><span class="pill ${cls}">${label}</span></td><td>${esc(c ? c.title : '（已删除）')}</td></tr>`;
  }).join('');
}

/* —— 示例数据 —— */
const SEED = [
  {
    title: '用户不会主动想起一个知识库',
    summary: '深访里最关键的一句不是数据，是一个人的原话：我不是找不到，我是压根想不起来我存过这个东西。这说明瓶颈不在检索，在唤起。',
    points: ['用户不是找不到，是想不起来自己存过——问题在唤起，不在检索。', '主动检索这条主线假设了用户会主动来用，而这个假设在深访里是断的。'],
    evidence: ['深访 6 人，6 个人里 5 个描述过“需要时想不起存过”的场景。'],
    tags: ['唤起', '用户研究', '深访', '检索'],
    keywords: ['唤起', '想不起来', '深访', '检索'],
    site: '课程深访记录', url: ''
  },
  {
    title: '收藏即完成的错觉',
    summary: '60 份问卷里 87% 收藏过学习资料，其中 60% 收藏后几乎不看。收藏这个动作本身给了“我学过了”的心理回报，于是内容再也不被打开。',
    points: ['收藏给人的回报是“已经处理过”的错觉，这是产品要打的靶子。', '如果激励点不变，任何降低收藏门槛的优化都会加重囤积。'],
    evidence: ['87% 收藏过学习资料，其中 60% 收藏后几乎不看或很少回看。', '53% 需要旧资料时找不到，直接重新搜一遍。'],
    tags: ['数字仓鼠症', '问卷', '行为数据'],
    keywords: ['数字仓鼠症', '问卷', '收藏', '不看'],
    site: '课程问卷（60 份）', url: ''
  },
  {
    title: '整理是一次性成本，唤起才有复利',
    summary: '整理知识库的收益是延后的，用户在做整理的那一刻感受不到回报，所以整理永远排在最后。写作时被唤起，是把收益挪到当下。',
    points: ['整理的价值发生在未来，唤起的价值发生在当下——这是两者留存差异的根源。', '产品不该要求用户先整理，应该在用户产出时替他调用存量。'],
    evidence: ['47% 认为手动分类太耗时，于是干脆不整理。'],
    tags: ['整理成本', '产品判断', '唤起'],
    keywords: ['整理', '成本', '唤起', '复利'],
    site: '竞品与机制分析', url: ''
  }
];

async function seed(quiet) {
  for (const s of SEED) {
    await store.add({ ...s, id: uid(), createdAt: Date.now() - Math.floor(Math.random() * 8) * 3600000 });
  }
  await load();
  if (!quiet) toast('已导入 ' + SEED.length + ' 张示例卡');
}

async function exportJson() {
  const data = { exportedAt: new Date().toISOString(), cards: CARDS, events: EVENTS };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'zhishi-backup.json'; a.click();
  toast('已导出 JSON');
}

/* ---------------- 绑定 ---------------- */
function bind() {
  $$('.navitem').forEach(b => b.onclick = () => switchView(b.dataset.view));
  $('#btnFetch').onclick = doFetch;
  $('#btnExtract').onclick = doExtract;
  $('#btnQuickSave').onclick = saveLinkOnly;
  $('#btnSaveCard').onclick = saveCard;
  $('#btnDiscard').onclick = () => { pending = null; $('#reviewPanel').hidden = true; toast('已丢弃'); };
  $('#globalSearch').oninput = () => { if (!$('#view-lib').classList.contains('active')) switchView('lib'); renderLib(); };
  $('#docBody').oninput = runSuggest;
  $('#docTitle').oninput = () => { S.setItem(K.doc, JSON.stringify({ title: $('#docTitle').value, body: $('#docBody').value })); };
  $('#btnExportMd').onclick = exportMd;
  $('#drClose').onclick = () => { $('#drawer').hidden = true; };
  $('#drawer').onclick = e => { if (e.target.id === 'drawer') $('#drawer').hidden = true; };
  $('#btnSettings').onclick = () => { $('#modal').hidden = false; };
  $('#mdClose').onclick = () => { $('#modal').hidden = true; };
  $('#modal').onclick = e => { if (e.target.id === 'modal') $('#modal').hidden = true; };
  $('#btnSeed').onclick = seed;
  $('#btnSeedEmpty').onclick = () => seed();
  $('#guideClose').onclick = () => { $('#guide').hidden = true; S.setItem('zs.guide', '1'); };
  if (!S.getItem('zs.guide')) $('#guide').hidden = false;
  $('#btnImport').onclick = () => $('#fileImport').click();
  $('#fileImport').onchange = async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const list = Array.isArray(data) ? data : (data.cards || []);
      let added = 0;
      for (const c of list) {
        if (!c || !c.title) continue;
        const dup = CARDS.find(x => c.url && x.url && normalizeUrl(x.url) === normalizeUrl(c.url));
        if (dup) continue;
        await store.add({ ...c, id: uid(), createdAt: c.createdAt || Date.now() });
        added++;
      }
      await load();
      toast(`导入 ${added} 张卡${added < list.length ? '，跳过重复 ' + (list.length - added) + ' 张' : ''}`);
    } catch (err) {
      toast('这个文件读不了，需要之前导出的 JSON');
    }
    e.target.value = '';
  };
  $('#btnExportJson').onclick = exportJson;
  $('#btnClear').onclick = async () => {
    if (!confirm('清空所有卡片与埋点数据？')) return;
    await store.clear(); await load(); $('#modal').hidden = true; toast('已清空');
  };
  $('#mdApi').textContent = `GET    /api/cards            列表
POST   /api/cards            新建
PATCH  /api/cards/:id        改标题/标签/摘要
DELETE /api/cards/:id        删除
GET    /api/fetch?url=       抓取并清洗网页正文
POST   /api/events           埋点
GET    /api/metrics          指标汇总
GET    /api/export           全量导出`;
  // 恢复草稿
  try {
    const d = JSON.parse(S.getItem(K.doc) || 'null');
    if (d) { $('#docTitle').value = d.title || ''; $('#docBody').value = d.body || ''; }
  } catch {}
}

(async function init() {
  try {
    const r = await fetch('/api/ping', { cache: 'no-store' });
    if (r.ok) { const j = await r.json(); if (j && j.ok) store = RemoteStore; }
  } catch {}
  bind();
  await load();
  if (store.mode === 'local') {
    const b = $('#btnFetch');
    if (b) b.textContent = '抓取（需服务端）';
    const h = $('#clipHint');
    if (h) h.textContent = '在线试用版跑在浏览器里，受跨域限制抓不到别的网站正文，请把正文粘贴到下方；本地启动服务端后可直接贴链接抓取。';
  }
  // 第一次打开、库里还是空的：放三张示例卡，让人能立刻试通「写一句 → 被唤起」
  if (!CARDS.length && !S.getItem('zs.welcomed')) {
    S.setItem('zs.welcomed', '1');
    await seed(true);
    setTimeout(() => toast('已放入 3 张示例卡，可在设置里清空'), 400);
  }
  $('#wordCount').textContent = ($('#docBody').value.replace(/\s/g, '').length) + ' 字';
  runSuggest();
})().catch(e => fatal((e && e.message) || '初始化失败'));
})();
