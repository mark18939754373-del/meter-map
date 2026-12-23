import * as maplibregl from './vendor/maplibre-gl.mjs';
import * as DB from './db.js';
import { dist, cluster, bestFix, readExif, ZipWriter, openZip } from './lib.js';

if (navigator.standalone) document.documentElement.classList.add('ios-app');
const $ = id => document.getElementById(id);
const uid = () => Date.now().toString(36) + '-' + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e ? e[k] = v : e.setAttribute(k, v);
  e.append(...kids.flat().filter(x => x != null && x !== false)); return e;
};
const day = t => t ? new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
const STATE = { todo: '未抄', done: '已抄', blocked: '抄不到' };
const routes = new Map(), meters = new Map(), tracks = new Map();
let cur = localStorage.cur || null, map, mapReady = false, toastT;

function toast(s, ms = 2600) { $('toast').textContent = s; $('toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => $('toast').hidden = true, ms); }
const fail = e => { console.error(e); alert('發生問題，這個動作可能沒有存到：\n' + (e?.message || e)); };
const safe = fn => async (...a) => { try { return await fn(...a); } catch (e) { fail(e); } };
const inRoute = (id = cur) => [...meters.values()].filter(m => m.routeId === id).sort((a, b) => a.seq - b.seq);
const nextSeq = id => inRoute(id).reduce((n, m) => Math.max(n, m.seq), 0) + 1;
const label = m => m.number || '號碼待補';

async function saveMeter(m, patch, extra = []) {
  const n = { ...m, ...patch, updatedAt: Date.now() };
  await DB.write([['meters', n], ...extra]);
  meters.set(n.id, n); refresh(); return n;
}
function refresh() {
  const r = routes.get(cur), ms = r ? inRoute() : [];
  $('routeName').textContent = r ? r.name : '選擇路線';
  const left = ms.filter(m => m.status !== 'done').length, noNum = ms.filter(m => !m.number).length;
  $('routeCount').textContent = r ? `未抄 ${left} / 共 ${ms.length}` + (noNum ? `，待補號碼 ${noNum}` : '') : '點這裡建立或選擇';
  const last = +localStorage.backupAt || 0, un = [...meters.values()].filter(m => m.updatedAt > last).length;
  $('backupBtn').textContent = un ? `備份 (${un})` : '備份';
  if (!mapReady) return;
  map.getSource('groups').setData(fc(cluster(ms).map((g, i) => {
    const t = g.items.filter(m => m.status === 'todo').length, b = g.items.filter(m => m.status === 'blocked').length;
    return pt([g.lon, g.lat], { icon: `G|${t ? 'red' : b ? 'amber' : 'off'}|${t + b || '✓'}`, ids: g.items.map(m => m.id).join(','), z: t ? 3 : b ? 2 : 1 });
  })));
  map.getSource('order').setData(fc([line(ms.filter(m => m.lat != null).map(m => [m.lon, m.lat]))].filter(Boolean)));
  map.getSource('tracks').setData(fc([...tracks.values()].filter(t => t.routeId === cur).map(t => line(t.pts)).filter(Boolean)));
}
const fc = features => ({ type: 'FeatureCollection', features });
const pt = (coordinates, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates } });
const line = c => c.length > 1 ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c.map(p => [p[0], p[1]]) } } : null;

// ---------- 定位、軌跡 ----------
let fixes = [], watch = null, here = null, seg = null, tracking = false, follow = false, lock = null;
const waiting = new Map(); // 剛拍完、還在等更準座標的電表
function startGps() {
  if (!navigator.geolocation) return gpsChip('無定位', 'bad');
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(onFix, e => gpsChip(e.code === 1 ? '定位未允許' : '找不到定位', 'bad'), { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}
function gpsChip(s, c = '') { $('gps').textContent = s; $('gps').className = 'chip ' + c; }
function onFix(p) {
  const f = { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), t: Date.now() };
  here = f; fixes = fixes.filter(x => f.t - x.t < 60000); fixes.push(f);
  gpsChip(`誤差 ${f.acc} 公尺`, f.acc <= 20 ? 'ok' : 'bad');
  if (mapReady) { map.getSource('me').setData(fc([pt([f.lon, f.lat])])); if (follow) map.easeTo({ center: [f.lon, f.lat], duration: 500 }); }
  for (const [id, w] of waiting) {
    const m = meters.get(id);
    if (!m || f.t > w) { waiting.delete(id); continue; }
    if (m.lat == null || (f.acc < m.acc && dist(m, f) <= Math.min(m.acc, 40))) saveMeter(m, { lat: f.lat, lon: f.lon, acc: f.acc }).then(showLoc, fail);
  }
  if (tracking && cur && f.acc <= 40) addTrack(f).catch(fail);
}
async function addTrack(f) {
  const last = seg?.pts.at(-1);
  if (!seg || seg.routeId !== cur || f.t - last[2] > 60000) seg = { id: uid(), routeId: cur, pts: [] };
  else if (dist({ lon: last[0], lat: last[1] }, f) < 8) { last[2] = f.t; return; }
  seg.pts.push([f.lon, f.lat, f.t]); tracks.set(seg.id, seg);
  await DB.write([['tracks', seg]]); refresh();
}
async function keepAwake() { try { if (tracking && document.visibilityState === 'visible') lock = await navigator.wakeLock?.request('screen'); } catch { /* 低耗電模式可能拒絕 */ } }
async function setTracking(on) {
  if (on && !cur) return openRoutes();
  tracking = on; localStorage.tracking = on ? 1 : ''; seg = null;
  $('track').setAttribute('aria-pressed', on); $('track').innerHTML = on ? '記錄中' : '記錄<br>軌跡';
  if (on) { await keepAwake(); toast('開始記錄。請讓畫面保持開著'); } else { lock?.release(); lock = null; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { startGps(); keepAwake(); } });

// ---------- 拍照 ----------
let tapT = 0;
function shoot() {
  if (!cur) { toast('請先建立今天的路線'); return openRoutes(); }
  tapT = Date.now(); $('cam').value = ''; $('cam').click();
}
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const s = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.72)); c.width = c.height = 0;
    if (!b) throw Error('照片處理失敗，請再拍一次');
    return b.arrayBuffer();
  } finally { URL.revokeObjectURL(url); }
}
async function newMeter(buf, loc, extra = {}) {
  const now = Date.now(), id = uid();
  const m = { id, routeId: cur, seq: nextSeq(cur), number: '', hint: '', note: '', status: 'todo', doneAt: null, lastDoneAt: null, createdAt: now, lat: loc?.lat ?? null, lon: loc?.lon ?? null, acc: loc?.acc ?? null, ...extra };
  return saveMeter(m, {}, [['photos', { id, buf }]]);
}
$('cam').onchange = safe(async () => {
  const file = $('cam').files[0]; if (!file) return;
  const fix = bestFix(fixes, tapT - 4000);
  const m = await newMeter(await shrink(file), fix);
  if (!fix) { waiting.set(m.id, Date.now() + 20000); startGps(); } else if (fix.acc > 15) waiting.set(m.id, Date.now() + 8000);
  openMeter(m.id, true);
});

// ---------- 面板 ----------
let photoUrl = null, leave = null, shown = null;
async function sheet(title, kids, onLeave) {
  await closeSheet();
  leave = onLeave || null;
  $('sheetIn').replaceChildren(h('div', { className: 'top' }, h('h2', {}, title), h('button', { onclick: safe(closeSheet) }, '關閉')), ...kids.flat().filter(Boolean));
  $('sheet').hidden = false; $('sheetIn').scrollTop = 0;
}
async function closeSheet() {
  const l = leave; leave = null; if (l) await l();
  $('sheet').hidden = true; shown = null; $('sheetIn').replaceChildren();
  if (photoUrl) { URL.revokeObjectURL(photoUrl); photoUrl = null; }
}
$('sheet').onclick = e => { if (e.target === $('sheet')) safe(closeSheet)(); };

const locText = m => m.lat == null ? (waiting.has(m.id) ? '正在等待定位，請先不要離開…' : '沒有座標，請按「移動位置」手動放上地圖') : m.acc == null ? '座標來自照片或手動放置' : `定位誤差約 ${m.acc} 公尺`;
function showLoc(m) { if (shown === m?.id && $('loc')) $('loc').textContent = locText(m); }
setInterval(() => { for (const [id, w] of waiting) if (Date.now() > w) { waiting.delete(id); showLoc(meters.get(id)); } }, 2000);

async function openMeter(id, fresh = false) {
  const photo = await DB.get('photos', id), m = meters.get(id); if (!m) return;
  const num = h('input', { type: 'text', value: m.number, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, placeholder: '可先存檔，晚上再補' });
  const hint = h('input', { type: 'text', value: m.hint, placeholder: '例如：屋後豬舍旁' });
  const note = h('input', { type: 'text', value: m.note, placeholder: '例如：有狗、要先叫人' });
  const sel = h('select', {}, [...routes.values()].map(r => h('option', { value: r.id, selected: r.id === m.routeId }, r.name)));
  const dup = h('p', { className: 'warn', hidden: true });
  const check = () => { const v = num.value.trim().toUpperCase(), o = v && [...meters.values()].find(x => x.id !== id && x.number === v); dup.hidden = !o; if (o) dup.textContent = `這個號碼已經記錄在「${routes.get(o.routeId)?.name}」第 ${o.seq} 顆`; };
  num.oninput = check; check();
  const save = async () => {
    const x = meters.get(id); if (!x) return;
    const p = { number: num.value.trim().toUpperCase(), hint: hint.value.trim(), note: note.value.trim() };
    if (sel.value !== x.routeId) { p.routeId = sel.value; p.seq = nextSeq(sel.value); }
    if (Object.keys(p).some(k => p[k] !== x[k])) await saveMeter(x, p);
  };
  // 切到別的 APP 時也先存起來
  const onHide = () => { if (document.visibilityState === 'hidden') save().catch(console.error); };
  const setState = s => safe(async () => {
    await save(); await saveMeter(meters.get(id), { status: s, doneAt: s === 'done' ? Date.now() : null });
    leave = null; document.removeEventListener('visibilitychange', onHide); await closeSheet();
    toast(`${label(meters.get(id))}：${STATE[s]}`);
  });
  await sheet(fresh ? `第 ${m.seq} 顆已存檔` : `第 ${m.seq} 顆`, [
    photo && h('img', { className: 'photo', alt: '電表照片', id: 'photo', onclick: e => e.target.classList.toggle('big') }),
    h('p', { className: 'mute', id: 'loc' }, locText(m)),
    !fresh && h('div', { className: 'state' }, Object.entries(STATE).map(([k, v]) => h('button', { className: `${k} ${m.status === k ? 'on' : ''}`, onclick: setState(k) }, v))),
    !fresh && (m.doneAt || m.lastDoneAt) && h('p', { className: 'mute' }, m.doneAt ? `這期完成：${day(m.doneAt)}` : `上期完成：${day(m.lastDoneAt)}`),
    h('label', {}, '電表號碼（必填）', num), dup, h('label', {}, '位置提示', hint), h('label', {}, '注意事項', note),
    h('div', { className: 'row' }, h('button', { onclick: safe(closeSheet) }, '存檔'), fresh && h('button', { className: 'main', onclick: () => { shoot(); safe(closeSheet)(); } }, '存檔，拍下一顆')),
    h('label', {}, '所屬路線', sel),
    h('div', { className: 'row' }, h('button', { onclick: safe(async () => { await closeSheet(); startMove(id); }) }, '移動位置'),
      h('button', { className: 'danger', onclick: safe(async () => {
        if (!confirm('確定刪除這顆電表和照片？刪除後無法復原。')) return;
        leave = null; document.removeEventListener('visibilitychange', onHide);
        await DB.write([], [['meters', id], ['photos', id]]); meters.delete(id); waiting.delete(id); refresh(); await closeSheet();
      }) }, '刪除')),
  ], async () => { document.removeEventListener('visibilitychange', onHide); await save(); });
  if (photo) $('photo').src = photoUrl = URL.createObjectURL(new Blob([photo.buf], { type: 'image/jpeg' }));
  shown = id; showLoc(meters.get(id));
  document.addEventListener('visibilitychange', onHide);
}
const meterRow = m => h('button', { className: 'item', onclick: safe(() => openMeter(m.id)) }, h('i', { className: 'lamp ' + m.status }),
  h('span', {}, h('b', {}, `${m.seq}. ${label(m)}`), h('small', {}, [m.lat == null && '沒有座標', m.hint, m.note].filter(Boolean).join('，') || STATE[m.status])));

function openList(f = 'all') {
  if (!cur) return openRoutes();
  const ms = inRoute(), T = { all: ['全部', () => true], left: ['還沒抄', m => m.status !== 'done'], blocked: ['抄不到', m => m.status === 'blocked'], num: ['待補號碼', m => !m.number], loc: ['沒有座標', m => m.lat == null] };
  const show = ms.filter(T[f][1]);
  return sheet(routes.get(cur).name, [h('div', { className: 'tabs' }, Object.entries(T).map(([k, [n, t]]) => h('button', { className: k === f ? 'on' : '', onclick: safe(() => openList(k)) }, `${n} ${ms.filter(t).length}`))),
    show.length ? show.map(meterRow) : h('p', { className: 'mute' }, ms.length ? '沒有符合的電表。' : '還沒有電表。按下方「拍電表」開始記錄。')]);
}
function fit() { const c = inRoute().filter(m => m.lat != null); if (!mapReady || !c.length) return; const b = new maplibregl.LngLatBounds(); c.forEach(m => b.extend([m.lon, m.lat])); setFollow(false); map.fitBounds(b, { padding: 60, maxZoom: 17, duration: 0 }); }
function useRoute(id) { cur = id; localStorage.cur = id || ''; seg = null; refresh(); }
function openRoutes() {
  const inp = h('input', { type: 'text', placeholder: '例如：南庄－第 1 天' }), r = routes.get(cur);
  const add = safe(async () => {
    const name = inp.value.trim(); if (!name) return toast('請輸入路線名稱');
    if ([...routes.values()].some(x => x.name === name)) return toast('已經有同名的路線');
    const n = { id: uid(), name, cycle: 1, startedAt: Date.now(), history: [], updatedAt: Date.now() };
    await DB.write([['routes', n]]); routes.set(n.id, n); useRoute(n.id); await closeSheet(); toast('路線已建立，可以開始拍電表');
  });
  return sheet('路線', [h('label', {}, '建立新路線', inp), h('button', { className: 'main', onclick: add }, '建立'),
    r && h('div', {}, h('h3', {}, `目前：${r.name}`), h('p', { className: 'mute' }, `第 ${r.cycle} 期，${day(r.startedAt)} 開始` + (r.history.length ? `。上一期 ${day(r.history.at(-1).endedAt)} 結束，已抄 ${r.history.at(-1).done} / ${r.history.at(-1).total}` : '')),
      h('div', { className: 'row' }, h('button', { onclick: safe(() => newCycle(r)) }, '開始新一期'), h('button', { onclick: safe(async () => {
        const name = prompt('新的路線名稱', r.name)?.trim(); if (!name) return;
        const n = { ...r, name, updatedAt: Date.now() }; await DB.write([['routes', n]]); routes.set(n.id, n); refresh(); await openRoutes();
      }) }, '改名'), h('button', { className: 'danger', onclick: safe(() => delRoute(r)) }, '刪除'))),
    h('h3', {}, '所有路線'), [...routes.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true })).map(x => {
      const ms = inRoute(x.id); return h('button', { className: 'item ' + (x.id === cur ? 'cur' : ''), onclick: safe(async () => { useRoute(x.id); await closeSheet(); fit(); }) }, h('span', {}, h('b', {}, x.name), h('small', {}, `未抄 ${ms.filter(m => m.status !== 'done').length} / 共 ${ms.length}`)));
    })]);
}
async function newCycle(r) {
  const ms = inRoute(r.id), done = ms.filter(m => m.status === 'done').length;
  if (!confirm(`「${r.name}」的 ${ms.length} 顆電表會全部重新亮燈。\n` + (done < ms.length ? `注意：這期還有 ${ms.length - done} 顆沒抄完。\n` : '') + '確定開始新一期？')) return;
  const now = Date.now(), n = { ...r, cycle: r.cycle + 1, startedAt: now, updatedAt: now, history: [...r.history, { cycle: r.cycle, startedAt: r.startedAt, endedAt: now, done, total: ms.length }] };
  const up = ms.map(m => ({ ...m, status: 'todo', lastDoneAt: m.doneAt || m.lastDoneAt, doneAt: null, updatedAt: now }));
  await DB.write([['routes', n], ...up.map(m => ['meters', m])]);
  routes.set(n.id, n); up.forEach(m => meters.set(m.id, m)); refresh(); await closeSheet(); toast('已重新亮燈');
}
async function delRoute(r) {
  const ms = inRoute(r.id), ts = [...tracks.values()].filter(t => t.routeId === r.id);
  if (!confirm(`確定刪除「${r.name}」？\n${ms.length} 顆電表、照片和軌跡都會刪除，無法復原。`)) return;
  await DB.write([], [['routes', r.id], ...ms.flatMap(m => [['meters', m.id], ['photos', m.id]]), ...ts.map(t => ['tracks', t.id])]);
  ms.forEach(m => meters.delete(m.id)); ts.forEach(t => tracks.delete(t.id)); routes.delete(r.id); useRoute(null); await openRoutes();
}

// ---------- 移動位置 ----------
let moving = null;
function startMove(id) { const m = meters.get(id), c = m.lat != null ? m : here; moving = id; setFollow(false); if (c) map.jumpTo({ center: [c.lon, c.lat], zoom: Math.max(17, map.getZoom()) }); $('cross').hidden = $('move').hidden = false; }
function endMove() { moving = null; $('cross').hidden = $('move').hidden = true; }
$('moveNo').onclick = endMove;
$('moveOk').onclick = safe(async () => { const c = map.getCenter(), id = moving; waiting.delete(id); await saveMeter(meters.get(id), { lat: c.lat, lon: c.lng, acc: null }); endMove(); toast('位置已更新'); });

// ---------- 備份、還原、匯入 ----------
function openBackup() {
  const last = +localStorage.backupAt;
  return sheet('備份', [
    h('p', {}, '資料只在這支手機裡。每天收工請備份一次，再把檔案複製到電腦或隨身碟。'),
    h('p', { className: 'mute' }, last ? `上次完整備份：${day(last)}` : '還沒有做過完整備份'),
    h('div', { className: 'row' }, h('button', { className: 'main', onclick: safe(() => makeBackup(null)) }, '備份全部')),
    cur && h('div', { className: 'row' }, h('button', { onclick: safe(() => makeBackup(cur)) }, `只備份「${routes.get(cur).name}」`)),
    h('h3', {}, '還原'), h('p', { className: 'mute' }, '會和手機裡的資料合併；同一顆電表保留較新的內容。'), h('button', { onclick: () => { $('zip').value = ''; $('zip').click(); } }, '選擇備份檔'),
    h('h3', {}, '匯入相機照片'), h('p', { className: 'mute' }, '照片會依拍攝時間加入目前路線，並使用照片裡的座標。選照片時，請在「選項」開啟「位置」。'),
    h('button', { onclick: () => { if (!cur) { toast('請先建立路線'); return safe(openRoutes)(); } $('pick').value = ''; $('pick').click(); } }, '選擇照片'),
    h('p', { className: 'mute' }, `地圖資料 © OpenStreetMap 貢獻者${mapDate ? `，${mapDate}` : ''}`)]);
}
async function makeBackup(routeId) {
  const at = Date.now(), pick = x => !routeId || (x.routeId ?? x.id) === routeId;
  const data = { app: 'meter-map', version: 1, exportedAt: at, routes: [...routes.values()].filter(pick), meters: [...meters.values()].filter(pick), tracks: [...tracks.values()].filter(pick) };
  if (!data.routes.length) return toast('還沒有資料可以備份');
  const prog = h('p', {}, '準備中…'); await sheet('製作備份', [prog]);
  const z = new ZipWriter(); z.add('data.json', new TextEncoder().encode(JSON.stringify(data)));
  let i = 0;
  for (const m of data.meters) { const p = await DB.get('photos', m.id); if (p) z.add(`photos/${m.id}.jpg`, new Uint8Array(p.buf)); if (++i % 10 === 0) prog.textContent = `已處理 ${i} / ${data.meters.length} 顆`; }
  const d = new Date(at), p2 = n => String(n).padStart(2, '0');
  const name = `電表備份-${routeId ? routes.get(routeId).name.replace(/[\\/:*?"<>|]/g, '_') + '-' : ''}${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.zip`;
  const file = new File([z.finish()], name, { type: 'application/zip' });
  const ok = async () => { if (!routeId) localStorage.backupAt = at; refresh(); await closeSheet(); toast('備份已交給手機儲存，請到「檔案」確認', 4000); };
  await sheet('備份已準備好', [h('p', {}, `${data.meters.length} 顆電表，${(file.size / 1e6).toFixed(1)} MB`), h('p', { className: 'mute' }, '按下後選「儲存到檔案」。'),
    h('button', { className: 'main', onclick: safe(async () => {
      if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); } catch (e) { if (e.name === 'AbortError') return toast('尚未儲存備份'); throw e; } return ok(); }
      const url = URL.createObjectURL(file); h('a', { href: url, download: name }).click(); setTimeout(() => URL.revokeObjectURL(url), 60000); return ok();
    }) }, '儲存備份檔')]);
}
$('zip').onchange = safe(async () => {
  const f = $('zip').files[0]; if (!f) return;
  const z = await openZip(f), raw = await z.read('data.json'), d = raw && JSON.parse(new TextDecoder().decode(raw));
  if (d?.app !== 'meter-map' || d.version !== 1) throw Error('這不是電表地圖的備份檔');
  const prog = h('p', {}, '還原中，請不要關閉…'); await sheet('還原備份', [prog]);
  const newer = (map, x) => !map.has(x.id) || (x.updatedAt || 0) > (map.get(x.id).updatedAt || 0);
  const rs = d.routes.filter(x => newer(routes, x)); await DB.write(rs.map(x => ['routes', x])); rs.forEach(x => routes.set(x.id, x));
  let n = 0, i = 0;
  for (const m of d.meters) {
    if (newer(meters, m)) { const p = await z.read(`photos/${m.id}.jpg`); await DB.write([['meters', m], ...(p ? [['photos', { id: m.id, buf: p.buffer }]] : [])]); meters.set(m.id, m); n++; }
    if (++i % 10 === 0) prog.textContent = `已處理 ${i} / ${d.meters.length} 顆`;
  }
  const ts = d.tracks.filter(t => !tracks.has(t.id) || t.pts.length > tracks.get(t.id).pts.length); await DB.write(ts.map(t => ['tracks', t])); ts.forEach(t => tracks.set(t.id, t));
  if (!cur && d.routes[0]) cur = localStorage.cur = d.routes[0].id;
  refresh(); await closeSheet(); fit(); toast(`還原完成，更新 ${n} 顆電表`, 4000);
});
$('pick').onchange = safe(async () => {
  const files = [...$('pick').files]; if (!files.length) return;
  const prog = h('p', {}, '讀取照片…'); await sheet('匯入照片', [prog]);
  const list = []; for (const f of files) list.push({ f, x: readExif(await f.arrayBuffer()) });
  list.sort((a, b) => (a.x.takenAt || a.f.lastModified) - (b.x.takenAt || b.f.lastModified));
  let n = 0, no = 0, dup = 0, bad = 0;
  for (const { f, x } of list) {
    prog.textContent = `匯入中 ${n + dup + bad + 1} / ${list.length}`;
    const src = x.takenAt ? `${f.name}|${x.takenAt}|${f.size}` : null;
    if (src && [...meters.values()].some(m => m.src === src)) { dup++; continue; }
    let buf; try { buf = await shrink(f); } catch { bad++; continue; }
    await newMeter(buf, x.lat != null ? { lat: x.lat, lon: x.lon } : null, { src, takenAt: x.takenAt }); n++; if (x.lat == null) no++;
  }
  fit();
  await sheet('匯入完成', [h('p', {}, `加入 ${n} 顆電表。`), no > 0 && h('p', { className: 'warn' }, `其中 ${no} 張照片沒有座標，可在清單的「沒有座標」中手動放置。`), dup > 0 && h('p', {}, `略過 ${dup} 張已匯入的照片。`), bad > 0 && h('p', { className: 'warn' }, `${bad} 張照片無法讀取，沒有匯入。`)]);
});

// ---------- 地圖 ----------
let mapDate = '';
function drawIcon(id) {
  const [t, k, s] = id.split('|'), c = document.createElement('canvas'), x = c.getContext('2d'), R = 3;
  if (t === 'G') {
    const w = s.length > 2 ? 42 : 34; c.width = w * R; c.height = 34 * R; x.scale(R, R);
    x.beginPath(); x.roundRect(2, 2, w - 4, 30, 15); x.fillStyle = { red: '#d3222a', amber: '#f2b01e', off: '#ffffff' }[k]; x.fill();
    x.lineWidth = 3; x.strokeStyle = k === 'off' ? '#8b9690' : '#fff'; x.stroke();
    x.font = '700 16px -apple-system,sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = { red: '#fff', amber: '#17211c', off: '#56625b' }[k]; x.fillText(s, w / 2, 17.5);
  } else {
    const size = { 1: 18, 2: 15, 3: 12, 4: 13, 5: 11.5 }[k], font = `${k < 3 ? 700 : 500} ${size}px -apple-system,"PingFang TC","Microsoft JhengHei",sans-serif`;
    x.font = font; const w = Math.ceil(x.measureText(s).width) + 8, H = size + 9; c.width = w * R; c.height = H * R; x.scale(R, R);
    x.font = font; x.textBaseline = 'middle'; x.lineJoin = 'round'; x.lineWidth = 3.5; x.strokeStyle = '#fff'; x.strokeText(s, 4, H / 2); x.fillStyle = { 1: '#17211c', 2: '#24332b', 3: '#6a4a1d', 4: '#7a4a00', 5: '#4b5750' }[k]; x.fillText(s, 4, H / 2);
  }
  map.addImage(id, x.getImageData(0, 0, c.width, c.height), { pixelRatio: R });
}
function setFollow(on) { follow = on; }
async function startMap() {
  const d = await (await fetch('data/map.json')).json(); mapDate = d.date;
  const geo = data => ({ type: 'geojson', data, tolerance: 0.3 }), wd = (...s) => ['interpolate', ['exponential', 1.5], ['zoom'], ...s];
  const road = (id, c, color, width, min = 0, dash) => ({ id, type: 'line', source: 'roads', minzoom: min, filter: ['==', ['get', 'c'], c], layout: { 'line-cap': dash ? 'butt' : 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': width, ...(dash && { 'line-dasharray': dash }) } });
  const lab = (k, min) => ({ id: 'lab' + k, type: 'symbol', source: 'labels', minzoom: min, filter: ['==', ['get', 'k'], k], layout: { 'icon-image': ['concat', 'L|', ['to-string', ['get', 'k']], '|', ['get', 'n']], 'icon-padding': 6 } });
  map = new maplibregl.Map({
    container: 'map', center: JSON.parse(localStorage.view || '[120.96,24.58,11]').slice(0, 2), zoom: JSON.parse(localStorage.view || '[0,0,11]')[2], minZoom: 9, maxZoom: 20, maxBounds: [[120.6, 24.25], [121.35, 24.9]], attributionControl: false, pitchWithRotate: false, touchPitch: false,
    style: {
      version: 8,
      sources: { bounds: geo(d.bounds), lakes: geo(d.lakes), water: geo(d.water), buildings: geo(d.buildings), roads: geo(d.roads), labels: geo(d.labels), tracks: geo(fc([])), order: geo(fc([])), groups: geo(fc([])), me: geo(fc([])) },
      layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eef3ea' } },
        { id: 'lakes', type: 'fill', source: 'lakes', paint: { 'fill-color': '#a9d3ea' } },
        { id: 'water', type: 'line', source: 'water', paint: { 'line-color': '#8cc3e2', 'line-width': wd(10, ['get', 'w'], 17, ['*', 3, ['get', 'w']]) } },
        { id: 'buildings', type: 'fill', source: 'buildings', minzoom: 14, paint: { 'fill-color': '#d5cfc4', 'fill-outline-color': '#b3aa9a' } },
        { id: 'bounds', type: 'line', source: 'bounds', paint: { 'line-color': '#7d6b99', 'line-width': 1.5, 'line-dasharray': [4, 3] } },
        road('r6', 6, '#9a7a55', wd(12, 0.8, 18, 3), 12.5, [2, 1.5]), road('r5', 5, '#a5672a', wd(11, 0.7, 18, 6), 11.5, [4, 1]),
        road('r4c', 4, '#8f9a93', wd(12, 1, 18, 9), 12.5), road('r3c', 3, '#7f8b84', wd(11, 1.2, 18, 13), 11), road('r2c', 2, '#a9861c', wd(9, 2, 18, 18)), road('r1c', 1, '#a85a10', wd(9, 2.6, 18, 21)),
        road('r4', 4, '#fff', wd(12, 0.4, 18, 7), 13), road('r3', 3, '#fff', wd(11, 0.5, 18, 10.5), 11.5), road('r2', 2, '#ffe28a', wd(9, 1.2, 18, 15)), road('r1', 1, '#ffb866', wd(9, 1.8, 18, 18)),
        { id: 'tracks', type: 'line', source: 'tracks', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1f5fd0', 'line-width': 5, 'line-opacity': 0.75 } },
        { id: 'order', type: 'line', source: 'order', paint: { 'line-color': '#d3222a', 'line-width': 2, 'line-opacity': 0.6, 'line-dasharray': [2, 2] } },
        lab(5, 14), lab(3, 14.5), lab(4, 11.5), lab(2, 11), lab(1, 8),
        { id: 'me', type: 'circle', source: 'me', paint: { 'circle-radius': 9, 'circle-color': '#1f7bff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
        { id: 'groups', type: 'symbol', source: 'groups', layout: { 'icon-image': ['get', 'icon'], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'symbol-sort-key': ['get', 'z'] } }]
    }
  });
  map.setMissingStyleImageResolver(id => { if (/^[GL]\|/.test(id) && !map.hasImage(id)) drawIcon(id); });
  map.on('error', e => console.error(e.error));
  map.on('dragstart', () => setFollow(false));
  map.on('moveend', () => { const c = map.getCenter(); localStorage.view = JSON.stringify([c.lng, c.lat, map.getZoom()]); });
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.on('click', safe(async e => {
    if (moving) return;
    const p = e.point, f = map.queryRenderedFeatures([[p.x - 8, p.y - 8], [p.x + 8, p.y + 8]], { layers: ['groups'] }); if (!f.length) return;
    const ids = [...new Set(f.flatMap(x => x.properties.ids.split(',')))];
    if (ids.length === 1) return openMeter(ids[0]);
    await sheet(`這裡有 ${ids.length} 顆電表`, ids.map(i => meters.get(i)).sort((a, b) => a.seq - b.seq).map(meterRow));
  }));
  await new Promise(r => map.once('load', r)); mapReady = true; refresh(); if (here) map.getSource('me').setData(fc([pt([here.lon, here.lat])]));
}

// ---------- 啟動 ----------
async function offlineReady() {
  const chip = (s, c = '') => { $('offline').textContent = s; $('offline').className = 'chip ' + c; };
  if (!navigator.serviceWorker) return chip('不能離線', 'bad');
  const reg = await navigator.serviceWorker.register('sw.js');
  const ask = async w => { await sheet('有新版本', [h('p', {}, '更新不會影響已記錄的電表。'), h('button', { className: 'main', onclick: () => { navigator.serviceWorker.addEventListener('controllerchange', () => location.reload()); w.postMessage('update'); } }, '更新')]); };
  if (reg.waiting && navigator.serviceWorker.controller) safe(ask)(reg.waiting);
  reg.addEventListener('updatefound', () => { const w = reg.installing; w.addEventListener('statechange', () => {
    if (w.state === 'installed' && navigator.serviceWorker.controller && $('sheet').hidden) safe(ask)(w);
    if (w.state === 'redundant' && !reg.active) chip('離線下載失敗', 'bad'); }); });
  await navigator.serviceWorker.ready; chip('可離線使用', 'ok');
}
$('routeBtn').onclick = safe(openRoutes); $('listBtn').onclick = safe(() => openList()); $('backupBtn').onclick = safe(openBackup);
$('shoot').onclick = shoot; $('track').onclick = safe(() => setTracking(!tracking));
$('locate').onclick = () => { startGps(); if (!here) return toast('還沒有定位。請到空曠處，並允許使用位置'); setFollow(true); map?.easeTo({ center: [here.lon, here.lat], zoom: Math.max(16, map.getZoom()) }); };

try {
  await DB.open();
  for (const [s, m] of [['routes', routes], ['meters', meters], ['tracks', tracks]]) for (const x of await DB.all(s)) m.set(x.id, x);
  if (!routes.has(cur)) cur = null;
  refresh(); navigator.storage?.persist?.();
  startGps(); if (localStorage.tracking && cur) safe(setTracking)(true);
  offlineReady().catch(e => { console.error(e); $('offline').textContent = '離線下載失敗'; $('offline').className = 'chip bad'; });
  const ios = /iPhone|iPad/.test(navigator.userAgent), app = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  if (ios && !app) await sheet('先加到主畫面', [h('p', {}, '請按 Safari 的「分享」，再選「加入主畫面」，之後都從主畫面的「電表地圖」開啟。'), h('p', { className: 'warn' }, '不要在這裡開始記錄：瀏覽器和主畫面 APP 的資料不相通。')]);
  await startMap();
} catch (e) { fail(e); }
