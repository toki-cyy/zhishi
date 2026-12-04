/* 知拾 · 结构与唤起算法（纯函数，可在 Node 里单测） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ZSCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const STOP = new Set(('的了和与及或是在有就都而及其这那这个那个我们你们他们它们一个一种一些可以不是没有不会不能因为所以但是然后如果虽然还是已经非常很多比较这样那样什么怎么为什么自己别人东西时候问题方法情况部分方面通过以及对于关于根据由于目前现在这种那种的话来说也就是只是不过其实真的确实当然可能应该需要必须一定有点一直起来下来出来上去过来过去知道觉得认为说着为以从向于把被让给跟同之则而且也还再又更最很太每各该此上下内外的地得着过每').split('')); 

const BAD_EDGE = new Set(('的了和与及或是在有就都而及其这那这个那个我你他她它们个种些'
  + '最更很太没不别要会能可以把被让给跟同从向对于以为之则也还再又非常每各某该此上下中内外的地得着过').split(''));
const NUMRE = new RegExp('(\\d+(\\.\\d+)?\\s*(%|％|份|人|位|个|次|倍|万|元|天|小时|分钟|条|篇|门|年|月))'
  + '|([一二三四五六七八九十百千万两]+(成|分之[一二三四五六七八九十]+|份|人|位|个|倍|条|篇))');
const VIEW = /(应该|需要|必须|核心|本质|关键在于|要解决|不是.{0,14}而是|意味着|说明|真正|根本不|问题不在|判断|取舍|我倾向|结论是)/;
const EVID = /(数据显示|研究|调查|问卷|访谈|统计|其中|占比|平均|样本|发现|结果表明|根据.{0,8}报告)/;
const METH = /(方法|步骤|流程|做法|通过|首先|其次|最后|路径|机制|策略)/;

function cleanText(raw) {
  let t = String(raw || '').replace(/\r/g, '');
  t = t.replace(/[ \t\u00a0]+/g, ' ');
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let cur = lines[i];
    // 网页正文常见断行：短行、不以句末标点结尾，则与下一行合并
    while (cur.length < 24 && !/[。！？；：!?;:”"]$/.test(cur) && i + 1 < lines.length) {
      cur += lines[++i];
    }
    out.push(cur);
  }
  let s = out.join('\n');
  // 去广告/导航常见噪声行
  s = s.split('\n').filter(l => {
    if (l.length <= 3) return false;
    if (/^(广告|登录|注册|首页|上一篇|下一篇|相关阅读|推荐阅读|版权声明|免责声明|扫码|关注我们|分享到)/.test(l)) return false;
    if (/(点击|长按).{0,6}(查看|关注|下载|阅读原文)/.test(l)) return false;
    return true;
  }).join('\n');
  return s.trim();
}

function splitSentences(text) {
  return text.replace(/([。！？；!?;\n])/g, '$1\u0001')
    .split('\u0001').map(s => s.trim()).filter(s => s.length >= 8 && s.length <= 220);
}

function ngrams(input, max = 3) {
  const useDf = Array.isArray(input);
  const docs = useDf ? input : [input];
  const freq = new Map(), df = new Map();
  for (const doc of docs) {
    const s = String(doc).replace(/[^\u4e00-\u9fa5A-Za-z0-9%.]/g, ' ').replace(/\s+/g, ' ');
    const seen = new Set();
    for (const ch of s.split(' ').filter(Boolean)) {
      if (!/[\u4e00-\u9fa5]/.test(ch)) continue;
      for (let n = 2; n <= max; n++) {
        for (let i = 0; i + n <= ch.length; i++) {
          const g = ch.slice(i, i + n);
          if (STOP.has(g)) continue;
          if ([...g].every(c => STOP.has(c))) continue;
          if (BAD_EDGE.has(g[0]) || BAD_EDGE.has(g[g.length - 1])) continue;
          freq.set(g, (freq.get(g) || 0) + 1);
          seen.add(g);
        }
      }
    }
    for (const g of seen) df.set(g, (df.get(g) || 0) + 1);
  }
  const arr = [...freq.entries()].map(([w, f]) => {
    const d = df.get(w) || 1;
    return { w, f, df: d, s: d * f * Math.pow(w.length, 0.5) };
  });
  arr.sort((a, b) => b.s - a.s);
  const kept = [];
  for (const it of arr) {
    if (kept.some(k => (k.w.includes(it.w) || it.w.includes(k.w)) && k.df === it.df)) continue;
    kept.push(it);
    if (kept.length >= 12) break;
  }
  // 多句文本里只在单句出现的片段，多是跨词的偶发组合，不该当标签
  if (useDf) {
    const INNER = /[的了着过是在就都而及其这那那我你他她它们个种些不没别把被让给跟同从向于以为之则也还再又每各此已]/;
    const clean = kept.filter(k => !INNER.test(k.w));
    const strong = clean.filter(k => k.df >= 2);
    if (strong.length >= 2) return strong.slice(0, 12);
    return clean.slice(0, 12);
  }
  return kept;
}

function classify(s) {
  const hasNum = NUMRE.test(s);
  if (EVID.test(s) && (hasNum || /样本|数据|结果|调查|访谈/.test(s))) return 'evidence';
  if (hasNum && /\d+\s*(%|％)/.test(s)) return 'evidence';
  if (VIEW.test(s)) return 'point';
  if (METH.test(s)) return 'method';
  return 'other';
}

function scoreSentence(s, idx, total) {
  let sc = 0;
  const pos = idx / Math.max(total, 1);
  if (pos < 0.35) sc += 1.2; else if (pos > 0.85) sc += 0.2;
  if (NUMRE.test(s)) sc += 1.4;
  if (VIEW.test(s)) sc += 1.1;
  if (EVID.test(s)) sc += 1.0;
  if (s.length >= 20 && s.length <= 95) sc += 0.9;
  else if (s.length > 140) sc -= 0.8;
  if (/[“”「」"]/.test(s)) sc += 0.5;
  if (/^(图|表|来源|编辑|作者|责编)/.test(s)) sc -= 2;
  return sc;
}

function structure(rawText, title, url) {
  const text = cleanText(rawText);
  const sents = splitSentences(text);
  if (!sents.length) return null;
  const scored = sents.map((s, i) => ({ s, i, sc: scoreSentence(s, i, sents.length), t: classify(s) }));
  const points = scored.filter(x => x.t === 'point').sort((a, b) => b.sc - a.sc).slice(0, 3).map(x => x.s);
  const evidence = scored.filter(x => x.t === 'evidence').sort((a, b) => b.sc - a.sc).slice(0, 3).map(x => x.s);
  const methods = scored.filter(x => x.t === 'method').sort((a, b) => b.sc - a.sc).slice(0, 2).map(x => x.s);
  const top = [...scored].sort((a, b) => b.sc - a.sc);
  const summaryBase = top.slice(0, 2).sort((a, b) => a.i - b.i).map(x => x.s).join('');
  const summary = summaryBase.length > 110 ? summaryBase.slice(0, 108) + '…' : summaryBase;
  const kw = ngrams(sents, 3).slice(0, 5).map(x => x.w);
  return {
    title: (title || '').trim() || (sents[0] || '').slice(0, 28),
    url: url || '',
    summary,
    points: points.length ? points : top.slice(0, 2).map(x => x.s),
    evidence: evidence.length ? evidence : (methods.length ? methods : []),
    tags: kw,
    keywords: kw,
    textLen: text.length,
    sentenceCount: sents.length
  };
}

function docKeywords(text, limit = 8) {
  return ngrams(text, 3).slice(0, limit).map(x => x.w);
}

/* 唤起：只在与卡片真实相关时才推 */
function suggest(docText, cards) {
  const t = String(docText || '').replace(/\s+/g, '');
  if (t.length < 12 || !cards.length) return { keys: [], hits: [] };
  const hits = [];
  const keySet = new Map();
  for (const c of cards) {
    const vocab = [...new Set([...(c.tags || []), ...(c.keywords || [])])]
      .filter(w => w && w.length >= 2);
    // 卡片没打标签时，用标题里的词兜底
    if (vocab.length < 3 && c.title) {
      ngrams(c.title, 2).slice(0, 3).forEach(x => vocab.push(x.w));
    }
    const matched = [...new Set(vocab)].filter(w =>
      t.includes(w) || (w.length > 2 && t.includes(w.slice(0, 2)) && t.includes(w.slice(-2))));
    if (!matched.length) continue;
    let sc = 0;
    for (const w of matched) {
      sc += 1 + (w.length >= 3 ? 0.4 : 0) + ((c.title || '').includes(w) ? 0.6 : 0);
    }
    sc = sc / Math.max(4, vocab.length * 0.6);
    if (sc < 0.22) continue;
    hits.push({ card: c, score: sc, words: matched.slice(0, 3) });
    matched.forEach(w => keySet.set(w, (keySet.get(w) || 0) + 1));
  }
  hits.sort((a, b) => b.score - a.score);
  return { keys: [...keySet.keys()].slice(0, 5), hits: hits.slice(0, 2) };
}

return { cleanText, splitSentences, ngrams, structure, suggest, docKeywords, classify, scoreSentence };
});
