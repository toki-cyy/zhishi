import fs from 'fs';
import { JSDOM } from '/tmp/node_modules/jsdom/lib/api.js';

const html = fs.readFileSync('static/index.html', 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
const doc = window.document;
window.confirm = () => true;
window.alert = () => {};

const wait = ms => new Promise(r => setTimeout(r, ms));
const $ = s => doc.querySelector(s);
let pass = 0, fail = 0;
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + ' ' + extra); }
};

(async () => {
  window.eval(fs.readFileSync('static/core.js', 'utf8'));
  window.eval(fs.readFileSync('static/app.js', 'utf8'));
  await wait(300);

  console.log('[1] 首次打开自动放示例');
  t('卡片数 = 3', $('.cards') && $('.cards').children.length === 3, '实际 ' + ($('.cards') || {}).children?.length);
  t('侧栏计数 = 3', $('#navCount').textContent === '3', $('#navCount').textContent);

  console.log('[2] 剪藏 → 结构化');
  const art = '收藏，是这代人最常见的错觉。点一下收藏，大脑就收到了一次我已经处理过这件事的回报，于是内容被丢进一个再也没人打开的地方。' +
    '有研究显示，超过六成的收藏内容在收藏后从未被再次打开。问题不在检索，检索的前提是你知道它存在。' +
    '真正的问题是唤起：你在写东西的时候，想不起来自己曾经看过什么。所以产品要做的，不是把收藏夹整理得更漂亮，而是把存量内容送到你眼前。';
  $('#clipRaw').value = art;
  $('#clipTitle').value = '收藏的错觉';
  $('#btnExtract').click();
  await wait(50);
  t('结构化面板出现', $('#reviewPanel').hidden === false);
  const pts = $('#revPoints').querySelectorAll('input').length;
  t('抽到观点 >= 1', pts >= 1, '实际 ' + pts);
  t('摘要非空', $('#revSummary').value.length > 10);
  const tags = [...$('#revTags').querySelectorAll('.tag')].map(e => e.textContent.replace(' ×', ''));
  t('标签非空且干净', tags.length >= 1 && tags.every(x => x.length <= 6), JSON.stringify(tags));

  console.log('[2b] 整段分享文案能不能认出链接');
  $('#clipUrl').value = '【我可以报工伤吗  - 酱酱 | 小红书】 😆 eGjV5ER9McVThMK 😆 https://www.xiaohongshu.com/discovery/item/6b11532900000000250395c3?xsec_token=ABr6&xsec_source=pc_share';
  $('#btnFetch').click();
  await wait(50);
  const filled = $('#clipUrl').value;
  t('回填成了干净链接', filled.startsWith('https://www.xiaohongshu.com/') && !filled.includes('小红书'), filled);

  console.log('[2c] 抓不到正文时，只靠分享文案存链接卡');
  const before = $('#navCount').textContent;
  $('#clipUrl').value = '【我可以报工伤吗  - 酱酱 | 小红书 - 你的生活兴趣社区】 😆 eGjV5ER9McVThMK 😆 https://www.xiaohongshu.com/discovery/item/6b11532900000000250395c3?xsec_token=ABr6&xsec_source=pc_share';
  $('#clipTitle').value = '';
  $('#btnFetch').click();
  await wait(60);
  $('#btnQuickSave').click();
  await wait(200);
  t('多了一张卡', Number($('#navCount').textContent) === Number(before) + 1, $('#navCount').textContent);
  const titles = [...doc.querySelectorAll('.cards .card b')].map(e => e.textContent);
  t('标题取到了「我可以报工伤吗」', titles.some(x => x.includes('我可以报工伤吗')), JSON.stringify(titles.slice(0, 4)));
  t('列表标了仅链接', doc.querySelectorAll('.kindtag').length >= 1);

  console.log('[3] 存进知识库');
  const n3 = Number($('#navCount').textContent);
  $('#btnSaveCard').click();
  await wait(200);
  t('卡片数 +1', Number($('#navCount').textContent) === n3 + 1, $('#navCount').textContent);

  console.log('[4] 写作唤起');
  const doc2 = '很多学生的收藏夹里堆了几百条链接，但从来不会回去看。这说明问题不是检索效率，而是内容没有被唤起。';
  $('#docBody').value = doc2;
  $('#docBody').dispatchEvent(new window.Event('input'));
  await wait(700);
  const sugN = $('#sugList').querySelectorAll('.sug').length;
  t('推了卡片', sugN >= 1, '实际 ' + sugN);
  t('显示识别到的主题词', $('#writingKeys').children.length >= 1);

  console.log('[5] 插入引用');
  const btn = $('#sugList').querySelector('.sug .primary');
  if (btn) {
    btn.click();
    await wait(100);
    const body = $('#docBody').value;
    t('正文出现 [1]', body.includes('[1]'));
    t('文末生成参考文献', body.includes('参考文献') && body.includes('1. '), body.slice(-80));
  } else { t('插入引用', false, '没有可点的按钮'); }

  console.log('[6] 数据页');
  doc.querySelectorAll('.navitem').forEach(b => { if (b.dataset.view === 'data') b.click(); });
  await wait(100);
  const kpis = $('#kpis').children.length;
  t('KPI 卡片渲染', kpis >= 5, '实际 ' + kpis);
  const rates = [...$('#kpis').children].map(k => k.textContent);
  t('有采纳率指标', rates.some(x => x.includes('采纳率')));
  t('埋点表有记录', $('#eventTable').querySelectorAll('tbody tr').length >= 1);

  console.log('[7] 检索');
  $('#globalSearch').value = '收藏';
  $('#globalSearch').dispatchEvent(new window.Event('input'));
  await wait(100);
  t('检索命中', $('.cards').children.length >= 1);

  console.log('[8] 编辑卡片');
  const c0 = doc.querySelector('.cards .card');
  c0.click();
  await wait(120);
  t('抽屉打开', $('#drawer').hidden === false);
  $('#drTitle').value = '改过的标题';
  $('#drSave').click();
  await wait(200);
  t('列表已更新', [...doc.querySelectorAll('.cards .card b')].some(e => e.textContent === '改过的标题'));

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
