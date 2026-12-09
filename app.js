import { PoseLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';
import { SwingDetector, analyze, addressCheck, REF } from './analysis.js?v=3';

const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('golf.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('golf.' + k, JSON.stringify(v)); return true; } catch { return false; } },
};
const S = Object.assign({ hand: 'R', view: 'face', model: 'lite', voice: '1', cam: 'environment' }, store.get('settings', {}));
const saveS = () => store.set('settings', S);

// ---------- 姿勢模型 ----------
let pose = null, fileset = null, lastTs = 0;
const nextTs = () => (lastTs = Math.max(lastTs + 1, Math.round(performance.now())));
async function loadPose() {
  status('載入模型…');
  fileset ??= await FilesetResolver.forVisionTasks('./vendor/wasm');
  const opts = d => ({ baseOptions: { modelAssetPath: `./models/pose_${S.model}.task`, delegate: d }, runningMode: 'VIDEO', numPoses: 1, minPoseDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
  try { pose = await PoseLandmarker.createFromOptions(fileset, opts('GPU')); }
  catch (e) { console.warn('GPU 失敗，改用 CPU', e); pose = await PoseLandmarker.createFromOptions(fileset, opts('CPU')); }
  status('準備好了');
}

// ---------- 影格暫存（小尺寸畫面，用於重播與關鍵影格） ----------
const POOL = 140, SNAP_W = 200;
let pool = [], pi = 0;
function snap(src, w, h) {
  const H = Math.round(SNAP_W * h / w);
  if (!pool.length || pool[0].height !== H) pool = Array.from({ length: POOL }, () => { const c = document.createElement('canvas'); c.width = SNAP_W; c.height = H; return c; });
  const c = pool[pi++ % POOL]; c.getContext('2d').drawImage(src, 0, 0, c.width, c.height); return c;
}
const cloneCanvas = c => { const d = document.createElement('canvas'); d.width = c.width; d.height = c.height; d.getContext('2d').drawImage(c, 0, 0); return d; };

// ---------- 繪圖 ----------
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 31], [28, 32]];
function drawSkel(ctx, lm, w, h, color = '#ffd23f', lw = 3) {
  if (!lm) return;
  ctx.lineWidth = lw; ctx.strokeStyle = color; ctx.lineCap = 'round';
  for (const [a, b] of BONES) { if ((lm[a].visibility ?? 1) < 0.3 || (lm[b].visibility ?? 1) < 0.3) continue; ctx.beginPath(); ctx.moveTo(lm[a].x * w, lm[a].y * h); ctx.lineTo(lm[b].x * w, lm[b].y * h); ctx.stroke(); }
  ctx.fillStyle = '#fff';
  for (const i of [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) { ctx.beginPath(); ctx.arc(lm[i].x * w, lm[i].y * h, lw * 1.1, 0, 7); ctx.fill(); }
}
function frameCanvas(img, lm, ghost) {
  const c = document.createElement('canvas'); c.width = img.width * 2; c.height = img.height * 2;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0, c.width, c.height);
  if (ghost) drawSkel(x, ghost, c.width, c.height, 'rgba(126,224,138,.9)', 3);
  drawSkel(x, lm, c.width, c.height, '#ffd23f', 3); return c;
}
const video = $('video'), ov = $('overlay'), octx = ov.getContext('2d');
function fitOverlay() { const r = ov.getBoundingClientRect(), d = devicePixelRatio || 1; if (ov.width !== Math.round(r.width * d)) { ov.width = Math.round(r.width * d); ov.height = Math.round(r.height * d); } }
function drawLive(f) {
  fitOverlay(); const w = ov.width, h = ov.height; octx.clearRect(0, 0, w, h);
  const d = det;
  if (d.addr && d.state !== 'idle') { // 頭部基準圈
    const n = d.addr.lm[0]; octx.strokeStyle = 'rgba(255,255,255,.7)'; octx.setLineDash([6, 6]); octx.lineWidth = 2;
    octx.beginPath(); octx.arc(n.x * w, n.y * h, d.addr.F.torso * 0.2 * h, 0, 7); octx.stroke(); octx.setLineDash([]);
  }
  if (['back', 'down', 'follow'].includes(d.state)) { // 手部軌跡
    const i0 = d.buf.indexOf(d.take); octx.strokeStyle = 'rgba(255,122,89,.9)'; octx.lineWidth = 4; octx.beginPath();
    d.buf.slice(Math.max(0, i0)).forEach((b, i) => { if (!b.lm) return; const x = (b.lm[15].x + b.lm[16].x) / 2 * w, y = (b.lm[15].y + b.lm[16].y) / 2 * h; i ? octx.lineTo(x, y) : octx.moveTo(x, y); }); octx.stroke();
  }
  drawSkel(octx, f.lm, w, h, '#ffd23f', 3 * (devicePixelRatio || 1));
}

// ---------- 聲音 ----------
let actx = null, zhVoice = null;
function unlockAudio() {
  try { actx ??= new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch {}
  try { const u = new SpeechSynthesisUtterance(''); speechSynthesis.speak(u); } catch {}
}
function pickVoice() { try { const v = speechSynthesis.getVoices(); zhVoice = v.find(x => /zh[-_]TW/i.test(x.lang)) || v.find(x => /zh/i.test(x.lang)) || null; } catch {} }
try { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; } catch {}
function say(t) {
  if (S.voice !== '1' || !t) return;
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(t); u.lang = 'zh-TW'; if (zhVoice) u.voice = zhVoice; u.rate = 1.05; speechSynthesis.speak(u); } catch {}
}
function beep(freq = 880, dur = 0.09, n = 1) {
  if (!actx) return;
  for (let i = 0; i < n; i++) { const o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + i * (dur + 0.06); o.frequency.value = freq; g.gain.setValueAtTime(0.25, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur); o.connect(g).connect(actx.destination); o.start(t0); o.stop(t0 + dur); }
}

// ---------- 揮桿偵測 ----------
const PH = { idle: '', address: '準備姿勢 ✓', back: '上桿', down: '下桿', follow: '收桿', done: '分析中' };
let det, addrSaid = '';
function newDetector(handlers = {}) {
  return new SwingDetector({
    bufMax: POOL - 10,
    onPhase: p => { if (handlers.quiet) return; $('phase').textContent = PH[p] || ''; if (p === 'address') { beep(1046, 0.08); } },
    onCue: c => { if (handlers.quiet) return; if (c === 'head') { beep(220, 0.12, 2); flash('頭部移動太多'); } },
    onSwing: sw => (handlers.onSwing || onMySwing)(sw),
  });
}
det = newDetector();
function flash(t, ms = 1800) { const el = $('flash'); el.textContent = t; el.style.display = 'block'; clearTimeout(flash.t); flash.t = setTimeout(() => el.style.display = 'none', ms); }

function process(src, tSec, d) {
  const w = src.videoWidth, h = src.videoHeight; if (!w) return null;
  const r = pose.detectForVideo(src, nextTs());
  const f = { t: tSec, lm: r.landmarks?.[0] || null, wl: r.worldLandmarks?.[0] || null, asp: w / h, img: snap(src, w, h) };
  d.push(f); return f;
}

// ---------- 即時模式 ----------
let running = false, stream = null, wake = null, lastVT = -1, frames = 0, fpsT = performance.now(), replaying = false;
async function startLive() {
  unlockAudio();
  if (running) return stopLive();
  try {
    if (!pose) await loadPose();
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: S.cam }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) { status('無法開啟鏡頭'); $('stageMsg').textContent = '無法開啟鏡頭：' + (e.message || e) + '。請確認是用 https 網址開啟，並允許相機權限。'; return; }
  video.srcObject = stream; await video.play();
  $('stage').classList.toggle('mirror', S.cam === 'user');
  $('stage').style.aspectRatio = `${video.videoWidth}/${video.videoHeight}`;
  $('stageMsg').style.display = 'none'; running = true; det = newDetector(); addrSaid = '';
  $('btnStart').textContent = '停止'; status('偵測中', true);
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  say('擺好準備姿勢就可以開始揮桿');
  requestAnimationFrame(loop);
}
function stopLive() {
  running = false; stream?.getTracks().forEach(t => t.stop()); video.srcObject = null; wake?.release?.(); wake = null;
  $('btnStart').textContent = '開始即時教練'; status('已停止'); $('phase').textContent = '';
}
function loop() {
  if (!running) return;
  if (!replaying && video.readyState >= 2 && video.currentTime !== lastVT) {
    lastVT = video.currentTime;
    const f = process(video, performance.now() / 1000, det);
    if (f) {
      drawLive(f); frames++;
      if (det.state === 'address' && !addrSaid) { const c = addressCheck(det.addr, S.view); if (c) { addrSaid = c; say(c); } else addrSaid = 'ok'; }
      if (det.state === 'idle') addrSaid = '';
    }
    const now = performance.now(); if (now - fpsT > 1000) { $('fps').textContent = frames + ' fps'; frames = 0; fpsT = now; }
  }
  requestAnimationFrame(loop);
}

// ---------- 一桿結束 ----------
let current = null; // {sw, an, rec}
function packKeys(sw) {
  const out = {};
  for (const k of ['addr', 'top', 'impact', 'finish']) { const f = sw.key[k]; out[k] = { img: f.img.toDataURL('image/jpeg', 0.8), lm: f.lm.map(p => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), visibility: +(p.visibility ?? 1).toFixed(2) })), asp: f.asp }; }
  return out;
}
function onMySwing(sw, opt = {}) {
  sw.frames.forEach(f => f.img = cloneCanvas(f.img));
  const an = analyze(sw, { hand: S.hand, view: S.view, timeScale: 1 });
  const rec = { id: Date.now(), t: Date.now(), score: an.score, m: an.m, tip: an.tip.text, view: S.view, hand: S.hand, keys: packKeys(sw) };
  current = { sw, an, rec };
  const hist = store.get('hist', []); hist.unshift(rec); while (hist.length > 30) hist.pop();
  while (!store.set('hist', hist) && hist.length > 1) hist.pop();
  showResult(current);
  const sc = an.score != null ? `${an.score} 分。` : '';
  say(sc + an.tip.text); flash(an.tip.text, 4000);
  if (store.get('apiKey', '')) aiCoach(current);
}
const fmt = (r, v) => v == null || !isFinite(v) ? '–' : (+v).toFixed(r.d) + (r.unit === '°' ? '°' : r.unit === ': 1' ? '' : ' ' + r.unit);
const refTxt = r => r.k === 'tempo' ? `${r.lo}–${r.hi}` : `${r.lo}–${r.hi}${r.unit === '°' ? '°' : ' ' + r.unit}`;
function showResult(c) {
  const { an } = c;
  $('score').textContent = an.score ?? '–'; $('scoreLbl').textContent = '分（越接近職業參考範圍越高）';
  $('tip').textContent = an.tip.text; $('ai').textContent = '';
  $('resBtns').hidden = false; $('keysCard').hidden = false; $('metricsCard').hidden = false;
  $('btnReplay').hidden = !c.sw;
  $('metrics').innerHTML = '<tr><th>項目</th><th>這一桿</th><th>職業參考</th></tr>' + an.rows.map(r => `<tr><td>${r.label}</td><td class="${r.s == null ? '' : r.s === 100 ? 'g' : r.s < 60 ? 'b' : ''}">${fmt(r, r.v)}</td><td>${refTxt(r)}</td></tr>`).join('');
  const k = $('keys'); k.innerHTML = '';
  renderKeys(c.rec.keys).forEach(([lbl, cv]) => { const fg = document.createElement('figure'); fg.append(cv); const cap = document.createElement('figcaption'); cap.textContent = lbl; fg.append(cap); k.append(fg); });
}
const KEYLBL = { addr: '準備', top: '頂點', impact: '擊球', finish: '收桿' };
function loadImg(src) { return new Promise(r => { const i = new Image(); i.onload = () => r(i); i.src = src; }); }
function renderKeys(keys, ghostKeys) {
  return Object.keys(KEYLBL).map(k => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 712;
    loadImg(keys[k].img).then(img => { c.width = img.width * 2; c.height = img.height * 2; const x = c.getContext('2d'); x.drawImage(img, 0, 0, c.width, c.height); if (ghostKeys) drawSkel(x, alignGhost(ghostKeys[k].lm, keys[k].lm, img.width / img.height, ghostKeys[k].asp), c.width, c.height, 'rgba(126,224,138,.9)', 3); drawSkel(x, keys[k].lm, c.width, c.height); });
    return [KEYLBL[k], c];
  });
}
// 把對象的骨架平移、縮放到我的身體位置上（以髖中點與軀幹長對齊）
function alignGhost(g, me, aspMe = 1, aspG = aspMe) {
  const c = (l, a) => { const hx = (l[23].x + l[24].x) / 2 * a, hy = (l[23].y + l[24].y) / 2, sx = (l[11].x + l[12].x) / 2 * a, sy = (l[11].y + l[12].y) / 2; return { hx, hy, s: Math.hypot(sx - hx, sy - hy) }; };
  const A = c(me, aspMe), B = c(g, aspG || aspMe), k = A.s / (B.s || 1);
  return g.map(p => ({ x: (A.hx + (p.x * (aspG || aspMe) - B.hx) * k) / aspMe, y: A.hy + (p.y - B.hy) * k, visibility: p.visibility }));
}

// ---------- 慢動作重播 ----------
function replay() {
  if (!current?.sw) return;
  const fr = current.sw.frames.filter(f => f.lm), t0 = fr[0].t, start = performance.now(), SPEED = 0.25;
  replaying = true; $('stageMsg').style.display = 'none'; if (!running) $('stage').classList.remove('mirror');
  const step = () => {
    const el = (performance.now() - start) / 1000 * SPEED; let f = fr[fr.length - 1];
    for (const x of fr) if (x.t - t0 >= el) { f = x; break; }
    fitOverlay(); const w = ov.width, h = ov.height; octx.drawImage(f.img, 0, 0, w, h); drawSkel(octx, f.lm, w, h, '#ffd23f', 3 * (devicePixelRatio || 1));
    $('phase').textContent = '慢動作 1/4';
    if (el <= fr[fr.length - 1].t - t0 && replaying) requestAnimationFrame(step); else { replaying = false; $('phase').textContent = ''; octx.clearRect(0, 0, w, h); }
  };
  if (!running) $('stage').style.aspectRatio = `${fr[0].img.width}/${fr[0].img.height}`;
  requestAnimationFrame(step);
}
$('stage').onclick = () => { if (replaying) replaying = false; };

// ---------- 影片分析（自己的影片或職業選手影片） ----------
async function analyzeFile(file, { timeScale = 1, bar, onSwing }) {
  if (!pose) await loadPose();
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = URL.createObjectURL(file);
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('無法讀取影片')); });
  const dur = v.duration, stepV = Math.max(1 / 30, 1 / (60 * timeScale));
  let found = null; const d = newDetector({ quiet: true, onSwing: sw => found = sw });
  bar.hidden = false;
  for (let t = 0; t <= dur && !found; t += stepV) {
    v.currentTime = t; await new Promise(r => v.addEventListener('seeked', r, { once: true }));
    process(v, t * timeScale, d); bar.firstElementChild.style.width = (t / dur * 100).toFixed(1) + '%';
  }
  if (!found && d.state === 'follow') { d.complete(d.buf[d.buf.length - 1]); }
  bar.hidden = true; URL.revokeObjectURL(v.src);
  if (!found) throw new Error('沒有偵測到完整的揮桿。影片需要包含靜止的準備姿勢、看得到全身。');
  return onSwing(found);
}
$('btnUpload').onclick = () => { unlockAudio(); $('file').click(); };
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (running) stopLive(); status('分析影片中');
  try { await analyzeFile(f, { bar: $('prog'), onSwing: sw => onMySwing(sw) }); status('完成'); } catch (err) { status('分析失敗'); $('tip').textContent = err.message; }
};

// ---------- 職業選手比較 ----------
$('btnPro').onclick = () => $('proFile').click();
$('proFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const ts = +$('proSpeed').value; status('分析職業影片');
  try {
    await analyzeFile(f, {
      timeScale: ts, bar: $('prog2'), onSwing: sw => {
        sw.frames.forEach(x => x.img = cloneCanvas(x.img));
        const an = analyze(sw, { hand: S.hand, view: S.view, timeScale: 1 });
        const keys = packKeys(sw); for (const k in keys) keys[k].asp = sw.key[k].asp;
        const name = f.name.replace(/\.[^.]+$/, '').slice(0, 24) || '職業選手';
        const pros = store.get('pros', []); pros.unshift({ id: 'p' + Date.now(), name, m: an.m, view: S.view, keys }); while (pros.length > 5) pros.pop();
        while (!store.set('pros', pros) && pros.length > 1) pros.pop();
        fillTargets(pros[0].id); renderCmp();
      }
    });
    status('完成');
  } catch (err) { status('分析失敗'); $('cmpBody').innerHTML = ''; const p = document.createElement('p'); p.className = 'small'; p.textContent = err.message; $('cmpBody').append(p); }
};
function fillTargets(sel) {
  const pros = store.get('pros', []), best = store.get('best', null), s = $('cmpTarget'); s.innerHTML = '';
  const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; s.append(o); };
  pros.forEach(p => add(p.id, '職業：' + p.name));
  if (best) add('best', '我的最佳一桿（' + (best.score ?? '–') + ' 分）');
  add('ref', '只看職業參考數值');
  if (sel) s.value = sel;
}
$('cmpTarget').onchange = () => renderCmp();
function renderCmp() {
  const body = $('cmpBody'); body.innerHTML = '';
  const me = current?.rec; if (!me) { body.innerHTML = '<p class="small">先揮一桿，或從「紀錄」選一桿。</p>'; return; }
  const v = $('cmpTarget').value; let tg = null, tName = '參考';
  if (v === 'best') { tg = store.get('best', null); tName = '我的最佳'; } else if (v && v !== 'ref') { tg = store.get('pros', []).find(p => p.id === v); tName = tg?.name || '職業'; }
  if (tg) {
    const grid = document.createElement('div'); grid.className = 'card';
    const mine = renderKeys(me.keys, tg.keys), theirs = renderKeys(tg.keys);
    mine.forEach(([lbl, cv], i) => {
      const h = document.createElement('h3'); h.textContent = lbl; grid.append(h);
      const row = document.createElement('div'); row.className = 'cmp'; row.append(cv, theirs[i][1]); grid.append(row);
    });
    const p = document.createElement('p'); p.className = 'small'; p.textContent = `左：我（黃色骨架，綠色是${tName}的骨架疊上來對位）；右：${tName}`; grid.append(p);
    body.append(grid);
  }
  const t = document.createElement('div'); t.className = 'card';
  const rows = REF.filter(r => !(r.face && me.view !== 'face'));
  t.innerHTML = `<table><tr><th>項目</th><th>我</th>${tg ? '<th></th>' : ''}<th>參考</th></tr>${rows.map(r => `<tr><td>${r.label}</td><td>${fmt(r, me.m[r.k])}</td>${tg ? `<td>${fmt(r, tg.m[r.k])}</td>` : ''}<td>${refTxt(r)}</td></tr>`).join('')}</table>`;
  if (tg) t.querySelector('tr').children[2].textContent = tName;
  body.append(t);
}

// ---------- 紀錄 ----------
function renderHist() {
  const hist = store.get('hist', []), el = $('hist'); el.innerHTML = '';
  if (!hist.length) { el.innerHTML = '<p class="small">還沒有紀錄。</p>'; return; }
  const best = store.get('best', null);
  hist.forEach(h => {
    const it = document.createElement('div'); it.className = 'item';
    const c = renderKeys(h.keys)[1][1]; it.append(c);
    const d = document.createElement('div'); const dt = new Date(h.t);
    d.textContent = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}　${h.score ?? '–'} 分${best?.id === h.id ? '　★最佳' : ''}\n`;
    const s = document.createElement('div'); s.className = 'small'; s.textContent = h.tip; d.append(s); it.append(d);
    const b = document.createElement('button'); b.textContent = '查看'; b.onclick = () => { current = { rec: h, an: reAnalyze(h) }; showResult(current); go('live'); }; it.append(b);
    el.append(it);
  });
}
function reAnalyze(h) { const rows = REF.filter(r => !(r.face && h.view !== 'face')).map(r => ({ ...r, v: h.m[r.k], s: null })); return { rows, score: h.score, tip: { text: h.tip } }; }

// ---------- AI 教練 ----------
async function aiCoach(c) {
  const key = store.get('apiKey', ''); if (!key) return;
  $('ai').textContent = 'AI 教練分析中…';
  try {
    const { default: Anthropic } = await import('./vendor/anthropic.mjs');
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
    const pros = store.get('pros', []); const pro = pros.find(p => p.view === c.rec.view);
    const content = [];
    const img = (k, src) => { content.push({ type: 'text', text: k }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: src.split(',')[1] } }); };
    for (const k in KEYLBL) img('我的 ' + KEYLBL[k], c.rec.keys[k].img);
    if (pro) for (const k in KEYLBL) img('職業選手 ' + KEYLBL[k], pro.keys[k].img);
    content.push({ type: 'text', text: `拍攝角度：${c.rec.view === 'face' ? '正面' : '側面'}，${c.rec.hand === 'L' ? '左打' : '右打'}。\n這一桿的量測數據（手機單鏡頭估算）：${JSON.stringify(c.an.rows.map(r => ({ 項目: r.label, 數值: r.v == null ? null : +(+r.v).toFixed(2), 單位: r.unit, 參考: [r.lo, r.hi] })))}${pro ? '\n職業選手數據：' + JSON.stringify(pro.m) : ''}\n請給我這一桿的教練回饋。` });
    const r = await client.beta.messages.create({
      model: 'claude-opus-5-5', max_tokens: 2000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'low' },
      system: '你是在練習場旁邊的高爾夫教練，用繁體中文回答。根據關鍵影格與數據，先用一句話說出這一桿最重要的一個修正（適合直接念出來，30 字內），再換行給一個下一桿就能做的簡單練習。不要列清單、不要客套。數據是手機估算，有誤差，以畫面為主。',
      messages: [{ role: 'user', content }],
    });
    if (r.stop_reason === 'refusal') { $('ai').textContent = 'AI 教練這次沒有回覆。'; return; }
    const text = r.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    $('ai').textContent = 'AI 教練：' + text; say(text.split('\n')[0]);
    if (current === c) { c.rec.ai = text; const hist = store.get('hist', []); const h = hist.find(x => x.id === c.rec.id); if (h) { h.tip = h.tip + '｜AI：' + text.split('\n')[0]; store.set('hist', hist); } }
  } catch (e) {
    $('ai').textContent = 'AI 教練連線失敗：' + (e.status === 401 ? 'API key 不正確' : e.status === 429 ? '請求太頻繁，稍後再試' : (e.message || e));
  }
}

// ---------- 介面 ----------
function status(t, live) { $('status').textContent = t; $('status').classList.toggle('live', !!live); }
function go(v) {
  document.querySelectorAll('.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v === 'cmp') { fillTargets($('cmpTarget').value); renderCmp(); }
  if (v === 'hist') renderHist();
}
document.querySelectorAll('#nav button').forEach(b => b.onclick = () => go(b.dataset.v));
document.querySelectorAll('.seg').forEach(seg => {
  const k = seg.dataset.k, paint = () => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === S[k]));
  seg.querySelectorAll('button').forEach(b => b.onclick = () => { S[k] = b.dataset.v; saveS(); paint(); if (k === 'model' && pose) { pose.close(); pose = null; if (running) { stopLive(); } loadPose(); } });
  paint();
});
$('apiKey').value = store.get('apiKey', '');
$('apiKey').onchange = () => store.set('apiKey', $('apiKey').value.trim());
$('btnStart').onclick = startLive;
const camLbl = () => $('btnCam').textContent = S.cam === 'user' ? '鏡頭：前' : '鏡頭：後';
camLbl();
$('btnCam').onclick = async () => { S.cam = S.cam === 'user' ? 'environment' : 'user'; saveS(); camLbl(); if (running) { stopLive(); await startLive(); } };
$('btnReplay').onclick = replay;
$('btnBest').onclick = () => { if (current?.rec) { store.set('best', current.rec); flash('已設為我的最佳一桿'); } };
$('btnCmp').onclick = () => go('cmp');
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && running) { try { wake = await navigator.wakeLock?.request('screen'); } catch {} } });
loadPose().catch(e => { status('模型載入失敗'); $('stageMsg').textContent = '模型載入失敗：' + (e.message || e); });
