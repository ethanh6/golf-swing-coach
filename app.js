import { PoseLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';
import { SwingDetector, analyze, addressCheck, REF, scoreOf } from './analysis.js?v=7';
import { t, setLang, getLang, applyStatic } from './i18n.js?v=7';

const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('golf.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('golf.' + k, JSON.stringify(v)); return true; } catch { return false; } },
};
const S = Object.assign({ hand: 'R', view: 'face', model: 'lite', voice: '1', cam: 'environment', lang: /^zh/i.test(navigator.language || '') ? 'zh' : 'en' }, store.get('settings', {}));
setLang(S.lang);
let current = null; // {sw, an, rec}
const saveS = () => store.set('settings', S);

// ---------- 姿勢模型 ----------
let pose = null, fileset = null, lastTs = 0;
const nextTs = () => (lastTs = Math.max(lastTs + 1, Math.round(performance.now())));
async function loadPose() {
  status(t('loadingModel'));
  fileset ??= await FilesetResolver.forVisionTasks('./vendor/wasm');
  const opts = d => ({ baseOptions: { modelAssetPath: `./models/pose_${S.model}.task`, delegate: d }, runningMode: 'VIDEO', numPoses: 1, minPoseDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
  try { pose = await PoseLandmarker.createFromOptions(fileset, opts('GPU')); }
  catch (e) { console.warn('GPU 失敗，改用 CPU', e); pose = await PoseLandmarker.createFromOptions(fileset, opts('CPU')); }
  status(t('ready'));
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
function setAR(a) { $('stage').style.setProperty('--ar', a); }
function fitOverlay() { const r = ov.getBoundingClientRect(), d = devicePixelRatio || 1; if (ov.width !== Math.round(r.width * d)) { ov.width = Math.round(r.width * d); ov.height = Math.round(r.height * d); } }
// 分析畫面：分段上色骨架、編號關節、頭部與髖部基準線
const SEGS = { torso: '#ffa62b', leg: '#b6f24a', arm: '#f3f7f2' };
function sideIx() { const l = S.hand === 'L' ? 1 : 0; return { lEl: [13, 14][l], lSh: [11, 12][l], lWr: [15, 16][l], lHip: [23, 24][l], tHip: [24, 23][l], lKn: [25, 26][l], tKn: [26, 25][l], lAn: [27, 28][l], tAn: [28, 27][l], tSh: [12, 11][l] }; }
function drawAnalyzer(ctx, lm, w, h, ref, trail) {
  if (!lm) return;
  const d = devicePixelRatio || 1, P = i => ({ x: lm[i].x * w, y: lm[i].y * h }), M = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const line = (a, b, c, lw) => { ctx.strokeStyle = c; ctx.lineWidth = lw * d; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); };
  if (ref) { // 準備姿勢時的頭部、髖部垂直基準線
    ctx.setLineDash([2 * d, 6 * d]); ctx.font = `${13 * d}px "Barlow Condensed",sans-serif`; ctx.fillStyle = 'rgba(255,255,255,.85)';
    const hx = ref[0].x * w; line({ x: hx, y: 0 }, { x: hx, y: h }, 'rgba(255,255,255,.75)', 2); ctx.fillText(t('refHead'), hx + 4 * d, 56 * d);
    if (S.view === 'face') { const px = (ref[23].x + ref[24].x) / 2 * w; line({ x: px, y: 0 }, { x: px, y: h }, 'rgba(63,208,255,.7)', 2); ctx.fillText(t('refHip'), px + 4 * d, 72 * d); }
    ctx.setLineDash([]);
  }
  if (trail && trail.length > 1) { ctx.strokeStyle = 'rgba(255,122,89,.9)'; ctx.lineWidth = 4 * d; ctx.beginPath(); trail.forEach((p, i) => i ? ctx.lineTo(p.x * w, p.y * h) : ctx.moveTo(p.x * w, p.y * h)); ctx.stroke(); }
  const v = i => (lm[i].visibility ?? 1) > 0.3;
  for (const [a, b] of [[23, 25], [25, 27], [24, 26], [26, 28], [27, 31], [28, 32], [23, 24]]) if (v(a) && v(b)) line(P(a), P(b), SEGS.leg, 4);
  for (const [a, b] of [[11, 13], [13, 15], [12, 14], [14, 16]]) if (v(a) && v(b)) line(P(a), P(b), SEGS.arm, 3);
  const sh = M(P(11), P(12)), hp = M(P(23), P(24));
  line(P(11), P(12), SEGS.torso, 4); line(sh, hp, SEGS.torso, 5); line(P(0), sh, SEGS.torso, 3);
  ctx.fillStyle = '#fff'; for (const i of [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) if (v(i)) { ctx.beginPath(); ctx.arc(P(i).x, P(i).y, 3.5 * d, 0, 7); ctx.fill(); }
  const I = sideIx(), marks = [P(I.lEl), M(sh, hp), P(I.lKn), P(I.tKn)];
  marks.forEach((p, i) => { // 編號標記，往外側偏移一點並畫短線
    const q = { x: p.x + 26 * d, y: p.y }; line(p, q, 'rgba(255,255,255,.8)', 1.5);
    ctx.fillStyle = '#ffc23d'; ctx.beginPath(); ctx.arc(q.x, q.y, 11 * d, 0, 7); ctx.fill(); ctx.strokeStyle = '#1a1a1a'; ctx.lineWidth = 1.5 * d; ctx.stroke();
    ctx.fillStyle = '#1a1a1a'; ctx.font = `800 ${14 * d}px "Barlow Condensed",sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), q.x, q.y + 1); ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
  });
}
function handTrail(frames) { return frames.filter(b => b.lm).map(b => ({ x: (b.lm[15].x + b.lm[16].x) / 2, y: (b.lm[15].y + b.lm[16].y) / 2 })); }
function drawLive(f) {
  fitOverlay(); const w = ov.width, h = ov.height; octx.clearRect(0, 0, w, h);
  const d = det, ref = d.addr && d.state !== 'idle' ? d.addr.lm : null;
  const tr = ['back', 'down', 'follow'].includes(d.state) ? handTrail(d.buf.slice(Math.max(0, d.buf.indexOf(d.take)))) : null;
  drawAnalyzer(octx, f.lm, w, h, ref, tr);
}

// ---------- 聲音 ----------
let actx = null, voice = null;
function unlockAudio() {
  try { actx ??= new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch {}
  try { const u = new SpeechSynthesisUtterance(''); speechSynthesis.speak(u); } catch {}
}
function pickVoice() { try { const v = speechSynthesis.getVoices(); voice = getLang() === 'en' ? (v.find(x => /^en[-_]US/i.test(x.lang)) || v.find(x => /^en/i.test(x.lang)) || null) : (v.find(x => /zh[-_]TW/i.test(x.lang)) || v.find(x => /zh/i.test(x.lang)) || null); } catch {} }
try { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; } catch {}
function say(txt) {
  if (S.voice !== '1' || !txt) return;
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(txt); u.lang = getLang() === 'en' ? 'en-US' : 'zh-TW'; if (voice) u.voice = voice; u.rate = 1.05; speechSynthesis.speak(u); } catch {}
}
function beep(freq = 880, dur = 0.09, n = 1) {
  if (!actx) return;
  for (let i = 0; i < n; i++) { const o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + i * (dur + 0.06); o.frequency.value = freq; g.gain.setValueAtTime(0.25, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur); o.connect(g).connect(actx.destination); o.start(t0); o.stop(t0 + dur); }
}

// ---------- 揮桿偵測 ----------
const PH = p => p === 'idle' ? '' : t('ph_' + p);
let det, addrSaid = '';
function newDetector(handlers = {}) {
  return new SwingDetector({
    bufMax: POOL - 10,
    onPhase: p => { if (handlers.quiet) return; $('phase').textContent = PH(p); if (p === 'address') { beep(1046, 0.08); } dashPhase(p); },
    onCue: c => { if (handlers.quiet) return; if (c === 'head') { beep(220, 0.12, 2); flash(t('headCue')); } },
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
let frozenUntil = 0, running = false, stream = null, wake = null, lastVT = -1, frames = 0, fpsT = performance.now(), replaying = false;
async function startLive() {
  unlockAudio();
  if (running) return stopLive();
  try {
    if (!pose) await loadPose();
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: S.cam }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) { status(t('camFail')); $('stageMsg').textContent = t('camFailMsg', { e: e.message || e }); return; }
  video.srcObject = stream; await video.play();
  $('stage').classList.toggle('mirror', S.cam === 'user');
  setAR(video.videoWidth / video.videoHeight);
  $('stageMsg').style.display = 'none'; running = true; det = newDetector(); addrSaid = '';
  $('btnStart').textContent = t('stop'); status(t('detecting'), true);
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  say(t('getReady'));
  requestAnimationFrame(loop);
}
function stopLive() {
  running = false; stream?.getTracks().forEach(t => t.stop()); video.srcObject = null; wake?.release?.(); wake = null;
  $('btnStart').textContent = t('start'); status(t('stopped')); $('phase').textContent = '';
}
function loop() {
  if (!running) return;
  if (!replaying && video.readyState >= 2 && video.currentTime !== lastVT) {
    lastVT = video.currentTime;
    const f = process(video, performance.now() / 1000, det);
    if (f) {
      if (performance.now() > frozenUntil) drawLive(f); frames++; dashLive(f);
      if (det.state === 'address' && !addrSaid) { const c = addressCheck(det.addr, S.view); if (c) { addrSaid = c; say(t(c)); } else addrSaid = 'ok'; }
      if (det.state === 'idle') addrSaid = '';
    }
    const now = performance.now(); if (now - fpsT > 1000) { $('fps').textContent = frames + ' fps'; frames = 0; fpsT = now; }
  }
  requestAnimationFrame(loop);
}

// ---------- 儀表板 ----------
let swingNo = 0, sessionSw = [], spd = [], chartFrozen = null, events = [], lastDash = 0, selTab = null;
const PG = { stance: 'addr', backT: 'top', shTurn: 'top', hipTurn: 'top', xf: 'top', leadArm: 'top', shTiltTop: 'top', hipSway: 'top', tempo: 'impact', downT: 'impact', hipOpenImp: 'impact', shTiltImp: 'impact', hipSwayImp: 'impact', spine: 'impact', head: 'impact', backBend: 'finish', shift: 'finish' };
const ORDER = ['addr', 'top', 'impact', 'finish'];
const R2D = 180 / Math.PI;
function ang3(wl, a, b, c) { if (!wl) return null; const A = wl[a], B = wl[b], C = wl[c]; const u = [A.x - B.x, A.y - B.y, A.z - B.z], v = [C.x - B.x, C.y - B.y, C.z - B.z]; const n = Math.hypot(...u) * Math.hypot(...v); return n ? Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / n))) * R2D : null; }
function yaw(wl, a, b) { return wl ? Math.atan2(wl[a].z - wl[b].z, wl[a].x - wl[b].x) * R2D : null; }
const wrapD = x => { while (x > 180) x -= 360; while (x < -180) x += 360; return x; };
function spineT(wl) { if (!wl) return null; const v = { x: (wl[11].x + wl[12].x - wl[23].x - wl[24].x) / 2, y: (wl[11].y + wl[12].y - wl[23].y - wl[24].y) / 2, z: (wl[11].z + wl[12].z - wl[23].z - wl[24].z) / 2 }; return Math.acos(Math.max(-1, Math.min(1, -v.y / Math.hypot(v.x, v.y, v.z)))) * R2D; }
const mps = f => (f.vel || 0) * 0.5; // 軀幹長約 0.5 m
function handPeak(sw) { let m = 0; const t0 = sw.key.take.t, t1 = sw.key.finish.t; for (const f of sw.frames) if (f.t >= t0 && f.t <= t1 && f.F?.ok) m = Math.max(m, mps(f)); return m; }
function setTab(p) { selTab = p; document.querySelectorAll('#phTabs button').forEach(b => b.classList.toggle('on', b.dataset.p === p)); }
function dashPhase(p) {
  const now = performance.now() / 1000;
  if (p === 'address') { setTab('addr'); chartFrozen = null; events = [{ t: now, l: 'A' }]; renderChecks(null, []); $('tip').textContent = ''; $('spdState').textContent = t('st_address'); partial('addr'); }
  else if (p === 'back') { setTab('back'); events.push({ t: now, l: '1' }); }
  else if (p === 'down') { setTab('top'); setTimeout(() => det.state === 'down' && setTab('down'), 220); events.push({ t: det.top.t, l: 'T' }); partial('top'); }
  else if (p === 'follow') { setTab('impact'); events.push({ t: det.impact.t, l: 'I' }); partial('impact'); }
  else if (p === 'done') { setTab('finish'); }
  else if (p === 'idle') { $('spdState').textContent = t('st_idle'); if (!current) { $('tip').textContent = t('cueIdle'); } }
  if (p !== 'idle' && p !== 'address') $('spdState').textContent = t('st_' + p);
}
function partial(stage) { // 揮桿中途就先算出已經走過的階段
  try {
    const d = det, i = d.buf.indexOf(d.addr); if (i < 0) return;
    const top = stage === 'addr' ? d.addr : d.top, imp = stage === 'impact' ? d.impact : top;
    const key = { addr: d.addr, take: d.take || d.addr, top, impact: imp, finish: imp };
    const an = analyze({ frames: d.buf.slice(i), key }, { hand: S.hand, view: S.view });
    renderChecks(an.rows, ORDER.slice(0, ORDER.indexOf(stage) + 1));
    if (stage !== 'addr') renderNums(an.m, swingNo + 1);
  } catch (e) { console.warn(e); }
}
function renderChecks(rows, reached, n = swingNo + 1) {
  $('checksTitle').textContent = t('checksTitle', { n });
  const all = rows || REF.filter(r => !(r.face && S.view !== 'face'));
  $('checks').innerHTML = all.map(r => {
    const ok = rows && reached.includes(PG[r.k]) && r.v != null && isFinite(r.v);
    const c = !ok ? '' : r.s >= 100 ? 'g' : r.s >= 60 ? 'y' : 'b';
    return `<li><i class="${c}"></i><span>${esc(t('m_' + r.k).replace(' ★', ''))}</span><em>${ok ? esc(fmt(r, r.v)) : esc(t('waiting'))}</em></li>`;
  }).join('');
}
function renderNums(m = {}, n = swingNo) {
  $('numsTitle').textContent = t('numsTitle', { n });
  const R = k => REF.find(r => r.k === k), v = (k, x) => x == null || !isFinite(x) ? '…' : fmt(R(k), x);
  const items = [[t('m_tempo'), v('tempo', m.tempo)], [t('m_backT'), v('backT', m.backT)], [t('m_downT'), v('downT', m.downT)], [t('n_peak'), m.handPeak ? m.handPeak.toFixed(1) + ' m/s' : '…'], [t('m_shTurn'), v('shTurn', m.shTurn)], [t('m_hipOpenImp').replace(' ★', ''), v('hipOpenImp', m.hipOpenImp)]];
  $('nums').innerHTML = items.map(([l, x]) => `<div><b>${esc(x)}</b>${esc(l)}</div>`).join('');
}
function renderReps() {
  const list = sessionSw.slice(0, 3);
  $('reps').innerHTML = [0, 1, 2].map(i => { const c = list[i]; return c ? `<button data-i="${i}" class="${c === current ? 'on' : ''}"><div class="r1"><span>${esc(t('swingN', { n: c.n }))}</span><b>${c.an.score ?? '–'}</b></div><div class="bar"><i style="width:${c.an.score ?? 0}%"></i></div></button>` : `<button disabled><div class="r1"><span>—</span><b>–</b></div><div class="bar"></div></button>`; }).join('');
  $('reps').querySelectorAll('button[data-i]').forEach(b => b.onclick = () => { current = list[+b.dataset.i]; showResult(current); });
}
function dashResult(c) {
  $('psub').textContent = t('dashSub', { v: t(c.rec.view === 'face' ? 'face' : 'dtl'), n: c.n ?? '–' });
  renderReps(); renderNums(c.an.m || c.rec.m, c.n ?? ''); renderChecks(c.an.rows.map(r => ({ ...r, s: r.s ?? scoreOf(r, r.v) })), ORDER, c.n ?? '');
  if (c.sw) { // 定格這一桿的手速曲線
    const k = c.sw.key, fr = c.sw.frames.filter(f => f.F?.ok);
    chartFrozen = { pts: fr.map(f => ({ t: f.t, v: mps(f) })), ev: [{ t: k.take.t, l: '1' }, { t: k.top.t, l: 'T' }, { t: k.impact.t, l: 'I' }, { t: k.finish.t, l: 'F' }] };
    drawChart(); setTab('finish');
  }
}
function drawChart() {
  const svg = $('chart'), W = 300, H = 110, P = 6;
  let pts, ev;
  if (chartFrozen) ({ pts, ev } = chartFrozen); else { const now = performance.now() / 1000; pts = spd.filter(p => p.t > now - 4); ev = events.filter(e => e.t > now - 4); }
  if (pts.length < 2) { svg.innerHTML = ''; return; }
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t, vmax = Math.max(4, ...pts.map(p => p.v)) * 1.1;
  const X = x => P + (W - 2 * P) * (x - t0) / Math.max(0.001, t1 - t0), Y = v => H - P - (H - 2 * P) * v / vmax;
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`).join('');
  const grid = [0.25, 0.5, 0.75].map(g => `<line x1="0" x2="${W}" y1="${(H * g).toFixed(1)}" y2="${(H * g).toFixed(1)}" stroke="#2c3650" stroke-width="1"/>`).join('');
  const evs = ev.filter(e => e.t >= t0 && e.t <= t1).map(e => `<line x1="${X(e.t).toFixed(1)}" x2="${X(e.t).toFixed(1)}" y1="0" y2="${H}" stroke="#9fb0c8" stroke-dasharray="2 3" stroke-width="1"/><text x="${(X(e.t) + 3).toFixed(1)}" y="12" fill="#c6d2e6" font-size="11" font-family="Barlow Condensed,sans-serif">${e.l}</text>`).join('');
  const last = pts[pts.length - 1];
  svg.innerHTML = `${grid}${evs}<path d="${d} L${X(t1).toFixed(1)},${H - P} L${X(t0).toFixed(1)},${H - P} Z" fill="rgba(63,208,255,.15)"/><path d="${d}" fill="none" stroke="#3fd0ff" stroke-width="2.2" vector-effect="non-scaling-stroke"/><text x="${W - 4}" y="${H - 8}" text-anchor="end" fill="#9fb0c8" font-size="10" font-family="Barlow Condensed,sans-serif">max ${vmax.toFixed(0)} m/s</text>${chartFrozen ? '' : `<circle cx="${X(last.t).toFixed(1)}" cy="${Y(last.v).toFixed(1)}" r="3.5" fill="#ffc23d"/>`}`;
  $('chartT').textContent = chartFrozen ? `${(t1 - t0).toFixed(1)} s` : t('last4');
}
function dashLive(f) {
  if (f.F?.ok) spd.push({ t: f.t, v: mps(f) }); while (spd.length && spd[0].t < f.t - 6) spd.shift();
  const now = performance.now(); if (now - lastDash < 90) return; lastDash = now;
  if (['back', 'down', 'follow'].includes(det.state)) chartFrozen = null;
  const v = f.F?.ok ? mps(f) : 0, prev = spd.length > 3 ? spd[spd.length - 4].v : v;
  $('spd').textContent = v.toFixed(1); $('spdArrow').className = v >= prev ? 'up' : '';
  if (!chartFrozen) drawChart();
  const wl = f.wl, I = sideIx(), A = det.addr?.wl;
  const shT = A && wl ? Math.abs(wrapD(yaw(wl, I.lSh, I.tSh) - yaw(A, I.lSh, I.tSh))) : null;
  const hpT = A && wl ? Math.abs(wrapD(yaw(wl, I.lHip, I.tHip) - yaw(A, I.lHip, I.tHip))) : null;
  const hd = det.addr && f.F?.ok ? Math.hypot(f.F.head.x - det.addr.F.head.x, f.F.head.y - det.addr.F.head.y) / det.addr.F.torso * 50 : null;
  const deg = x => x == null || !isFinite(x) ? '–' : Math.round(x) + '°';
  const rows = [['1', t('a_elbow'), deg(ang3(wl, I.lSh, I.lEl, I.lWr))], ['2', t('a_spine'), deg(spineT(wl))], ['3', t('a_leadKnee'), deg(ang3(wl, I.lHip, I.lKn, I.lAn))], ['4', t('a_trailKnee'), deg(ang3(wl, I.tHip, I.tKn, I.tAn))], ['', t('a_shTurn'), deg(shT)], ['', t('a_hipTurn'), deg(hpT)], ['', t('a_head'), hd == null ? '–' : Math.round(hd) + ' cm']];
  $('live').innerHTML = rows.map(([n, l, x]) => `<li>${n ? `<i class="num">${n}</i>` : '<i class="dot"></i>'}<span>${esc(l)}</span><b>${esc(x)}</b></li>`).join('');
}
// 點揮桿階段分頁：在畫面上定格那個位置
function phaseFrame(sw, p) {
  const k = sw.key, mid = (a, b) => { const tm = (a.t + b.t) / 2; return sw.frames.reduce((x, f) => Math.abs(f.t - tm) < Math.abs(x.t - tm) ? f : x, a); };
  return { addr: k.addr, back: mid(k.take, k.top), top: k.top, down: mid(k.top, k.impact), impact: k.impact, finish: k.finish }[p];
}
document.querySelectorAll('#phTabs button').forEach(b => b.onclick = () => {
  if (!current?.sw) return; const f = phaseFrame(current.sw, b.dataset.p); if (!f?.lm) return;
  setTab(b.dataset.p); replaying = false; frozenUntil = performance.now() + 4000;
  if (!running) setAR(f.img.width / f.img.height);
  $('stageMsg').style.display = 'none'; fitOverlay(); const w = ov.width, h = ov.height;
  octx.drawImage(f.img, 0, 0, w, h); drawAnalyzer(octx, f.lm, w, h, current.sw.key.addr.lm, handTrail(current.sw.frames.filter(x => x.t >= current.sw.key.take.t && x.t <= f.t)));
  $('phase').textContent = b.textContent;
});
function dashInit() { $('psub').textContent = t('dashSub', { v: t(S.view === 'face' ? 'face' : 'dtl'), n: '–' }); renderReps(); renderNums({}, swingNo + 1); renderChecks(null, []); if (!current) $('tip').textContent = t('cueIdle'); $('spdState').textContent = t('st_idle'); drawChart(); }

// ---------- 一桿結束 ----------
// current 宣告在檔案前面
function packKeys(sw) {
  const out = {};
  for (const k of ['addr', 'top', 'impact', 'finish']) { const f = sw.key[k]; out[k] = { img: f.img.toDataURL('image/jpeg', 0.8), lm: f.lm.map(p => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), visibility: +(p.visibility ?? 1).toFixed(2) })), asp: f.asp }; }
  return out;
}
function onMySwing(sw, opt = {}) {
  sw.frames.forEach(f => f.img = cloneCanvas(f.img));
  const an = analyze(sw, { hand: S.hand, view: S.view, timeScale: 1 });
  an.m.handPeak = handPeak(sw);
  const rec = { id: Date.now(), t: Date.now(), score: an.score, m: an.m, tipK: an.tip.k, tipLow: an.tip.low, tip: tipText(an.tip, S.hand), view: S.view, hand: S.hand, keys: packKeys(sw) };
  current = { sw, an, rec, n: ++swingNo }; sessionSw.unshift(current); while (sessionSw.length > 10) sessionSw.pop();
  const hist = store.get('hist', []); hist.unshift(rec); while (hist.length > 400) hist.pop();
  hist.forEach((h, i) => { if (i >= 30) delete h.keys; }); // 只保留最近 30 桿的畫面，數據全部保留
  while (!store.set('hist', hist) && hist.length > 1) { const o = hist.findLast(h => h.keys); if (o && hist.indexOf(o) > 0) delete o.keys; else hist.pop(); }
  showResult(current);
  const sc = an.score != null ? t('scoreSay', { s: an.score }) + ' ' : '', tx = tipText(an.tip, S.hand);
  say(sc + tx); flash(tx, 4000);
  if (store.get('apiKey', '')) aiCoach(current);
}
const unit = u => ({ deg: '°', ratio: '', s: ' ' + t('u_s'), cm: ' cm', x: ' ' + t('u_x'), pct: '%' })[u] ?? '';
const fmt = (r, v) => v == null || !isFinite(v) ? '–' : (+v).toFixed(r.d) + unit(r.unit);
const refTxt = r => `${r.lo}–${r.hi}${unit(r.unit)}`;
function tipText(tip, hand = S.hand) {
  if (!tip || !tip.k) return t('allGood');
  const L = t(hand === 'L' ? 'R' : 'L'), T = t(hand === 'L' ? 'L' : 'R');
  const k = 't_' + tip.k, one = ['leadArm', 'head', 'hipSway', 'spine'].includes(tip.k);
  return t(one ? k : k + (tip.low ? '_lo' : '_hi'), { L, T });
}
function showResult(c) {
  const { an } = c;
  $('score').textContent = an.score ?? '–';
  const tk = c.rec.tipK; $('drill').textContent = tk ? t('repDrill') + (getLang() === 'en' ? ': ' : '：') + t('d_' + tk) : '';
  $('tip').textContent = c.rec.tipK !== undefined ? tipText({ k: c.rec.tipK, low: c.rec.tipLow }, c.rec.hand) : c.rec.tip; $('ai').textContent = c.rec.ai ? t('aiPrefix') + c.rec.ai : '';
  $('resBtns').hidden = false; $('btnReplay').hidden = !c.sw;
  dashResult(c);
}
const KEYLBL = { addr: 1, top: 1, impact: 1, finish: 1 };
const kl = k => t('k_' + k);
function loadImg(src) { return new Promise(r => { const i = new Image(); i.onload = () => r(i); i.src = src; }); }
function renderKeys(keys, ghostKeys) {
  return Object.keys(KEYLBL).map(k => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 712;
    loadImg(keys[k].img).then(img => { c.width = img.width * 2; c.height = img.height * 2; const x = c.getContext('2d'); x.drawImage(img, 0, 0, c.width, c.height); if (ghostKeys) drawSkel(x, alignGhost(ghostKeys[k].lm, keys[k].lm, img.width / img.height, ghostKeys[k].asp), c.width, c.height, 'rgba(126,224,138,.9)', 3); drawSkel(x, keys[k].lm, c.width, c.height); });
    return [kl(k), c];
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
    fitOverlay(); const w = ov.width, h = ov.height; octx.drawImage(f.img, 0, 0, w, h); drawAnalyzer(octx, f.lm, w, h, current.sw.key.addr.lm, handTrail(fr.filter(x => x.t <= f.t && x.t >= current.sw.key.take.t)));
    $('phase').textContent = t('slowmo');
    if (el <= fr[fr.length - 1].t - t0 && replaying) requestAnimationFrame(step); else { replaying = false; $('phase').textContent = ''; octx.clearRect(0, 0, w, h); }
  };
  if (!running) setAR(fr[0].img.width / fr[0].img.height);
  requestAnimationFrame(step);
}
$('stage').onclick = () => { if (replaying) replaying = false; };

// ---------- 影片分析（自己的影片或職業選手影片） ----------
async function analyzeFile(file, { timeScale = 1, bar, onSwing }) {
  if (!pose) await loadPose();
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = URL.createObjectURL(file);
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error(t('vidReadFail'))); });
  const dur = v.duration, stepV = Math.max(1 / 30, 1 / (60 * timeScale));
  let found = null; const d = newDetector({ quiet: true, onSwing: sw => found = sw });
  bar.hidden = false;
  for (let t = 0; t <= dur && !found; t += stepV) {
    v.currentTime = t; await new Promise(r => v.addEventListener('seeked', r, { once: true }));
    process(v, t * timeScale, d); bar.firstElementChild.style.width = (t / dur * 100).toFixed(1) + '%';
  }
  if (!found && d.state === 'follow') { d.complete(d.buf[d.buf.length - 1]); }
  bar.hidden = true; URL.revokeObjectURL(v.src);
  if (!found) throw new Error(t('noSwing'));
  return onSwing(found);
}
$('btnUpload').onclick = () => { unlockAudio(); $('file').click(); };
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (running) stopLive(); status(t('analyzing'));
  try { await analyzeFile(f, { bar: $('prog'), onSwing: sw => onMySwing(sw) }); status(t('done')); } catch (err) { status(t('failed')); $('tip').textContent = err.message; }
};

// ---------- 職業選手比較 ----------
$('btnPro').onclick = () => $('proFile').click();
$('proFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const ts = +$('proSpeed').value; status(t('analyzingPro'));
  try {
    await analyzeFile(f, {
      timeScale: ts, bar: $('prog2'), onSwing: sw => {
        sw.frames.forEach(x => x.img = cloneCanvas(x.img));
        const an = analyze(sw, { hand: S.hand, view: S.view, timeScale: 1 });
        const keys = packKeys(sw); for (const k in keys) keys[k].asp = sw.key[k].asp;
        const name = f.name.replace(/\.[^.]+$/, '').slice(0, 24) || t('proDefault');
        const pros = store.get('pros', []); pros.unshift({ id: 'p' + Date.now(), name, m: an.m, view: S.view, keys }); while (pros.length > 5) pros.pop();
        while (!store.set('pros', pros) && pros.length > 1) pros.pop();
        fillTargets(pros[0].id); renderCmp();
      }
    });
    status(t('done'));
  } catch (err) { status(t('failed')); $('cmpBody').innerHTML = ''; const p = document.createElement('p'); p.className = 'small'; p.textContent = err.message; $('cmpBody').append(p); }
};
function fillTargets(sel) {
  const pros = store.get('pros', []), best = store.get('best', null), s = $('cmpTarget'); s.innerHTML = '';
  const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; s.append(o); };
  pros.forEach(p => add(p.id, t('proOpt', { n: p.name })));
  if (best) add('best', t('bestOpt', { s: best.score ?? '–' }));
  add('ref', t('refOnly'));
  if (sel) s.value = sel;
}
$('cmpTarget').onchange = () => renderCmp();
function renderCmp() {
  const body = $('cmpBody'); body.innerHTML = '';
  const me = current?.rec; if (!me) { body.innerHTML = `<p class="small">${t('cmpEmpty')}</p>`; return; }
  const v = $('cmpTarget').value; let tg = null, tName = t('ref');
  if (v === 'best') { tg = store.get('best', null); tName = t('myBest'); } else if (v && v !== 'ref') { tg = store.get('pros', []).find(p => p.id === v); tName = tg?.name || t('pro'); }
  if (tg) {
    const grid = document.createElement('div'); grid.className = 'card';
    const mine = renderKeys(me.keys, tg.keys), theirs = renderKeys(tg.keys);
    mine.forEach(([lbl, cv], i) => {
      const h = document.createElement('h3'); h.textContent = lbl; grid.append(h);
      const row = document.createElement('div'); row.className = 'cmp'; row.append(cv, theirs[i][1]); grid.append(row);
    });
    const p = document.createElement('p'); p.className = 'small'; p.textContent = t('cmpCaption', { n: tName }); grid.append(p);
    body.append(grid);
  }
  const tb = document.createElement('div'); tb.className = 'card';
  const rows = REF.filter(r => !(r.face && me.view !== 'face'));
  tb.innerHTML = `<table><tr><th>${t('item')}</th><th>${t('me')}</th>${tg ? '<th></th>' : ''}<th>${t('ref')}</th></tr>${rows.map(r => `<tr><td>${t('m_' + r.k)}</td><td>${fmt(r, me.m[r.k])}</td>${tg ? `<td>${fmt(r, tg.m[r.k])}</td>` : ''}<td>${refTxt(r)}</td></tr>`).join('')}</table>`;
  if (tg) tb.querySelector('tr').children[2].textContent = tName;
  body.append(tb);
}

// ---------- 紀錄 ----------
function renderHist() {
  const hist = store.get('hist', []), el = $('hist'); el.innerHTML = '';
  if (!hist.length) { el.innerHTML = `<p class="small">${t('noHist')}</p>`; return; }
  const best = store.get('best', null);
  hist.forEach(h => {
    const it = document.createElement('div'); it.className = 'item';
    if (h.keys) it.append(renderKeys(h.keys)[1][1]);
    const d = document.createElement('div'); const dt = new Date(h.t);
    d.textContent = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}　${h.score ?? '–'} ${t('pts')}${best?.id === h.id ? '　' + t('bestTag') : ''}\n`;
    const s = document.createElement('div'); s.className = 'small'; s.textContent = h.tipK !== undefined ? tipText({ k: h.tipK, low: h.tipLow }, h.hand) : h.tip; d.append(s); it.append(d);
    const b = document.createElement('button'); b.textContent = t('view'); b.onclick = () => { current = { rec: h, an: reAnalyze(h) }; showResult(current); go('live'); }; it.append(b);
    el.append(it);
  });
}
function reAnalyze(h) { const rows = REF.filter(r => !(r.face && h.view !== 'face')).map(r => ({ ...r, v: h.m[r.k], s: null })); return { rows, score: h.score, tip: { k: h.tipK, low: h.tipLow } }; }

// ---------- 揮桿評估報告與進步追蹤 ----------
const dayKey = ts => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
function dayStats(recs) {
  const view = recs.filter(r => r.view === 'face').length >= recs.length / 2 ? 'face' : 'dtl';
  const rows = REF.filter(r => !(r.face && view !== 'face')).map(r => {
    const vals = recs.map(h => h.m?.[r.k]).filter(v => v != null && isFinite(v)); const v = avg(vals);
    return { ...r, v, n: vals.length, s: scoreOf(r, v) };
  });
  const sc = recs.map(h => h.score).filter(v => v != null);
  const pri = []; const seen = new Set();
  for (const r of rows.filter(r => r.s != null && r.s < 100).sort((a, b) => a.s - b.s)) {
    const g = ['tempo', 'backT', 'downT'].includes(r.k) ? 'tempo' : r.k; if (seen.has(g)) continue; seen.add(g); pri.push(r); if (pri.length === 2) break;
  }
  return { view, rows, score: sc.length ? Math.round(avg(sc)) : null, pri };
}
function spark(points, ref) { // points: [{x: label, v}] ; ref: {lo, hi} 或 null
  const W = 320, H = 90, P = 8, vs = points.map(p => p.v).concat(ref ? [ref.lo, ref.hi] : []);
  let lo = Math.min(...vs), hi = Math.max(...vs); if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
  const X = i => P + (W - 2 * P) * (points.length === 1 ? 0.5 : i / (points.length - 1)), Y = v => H - P - (H - 2 * P) * (v - lo) / (hi - lo);
  const band = ref ? `<rect x="0" y="${Y(ref.hi).toFixed(1)}" width="${W}" height="${Math.max(1, Y(ref.lo) - Y(ref.hi)).toFixed(1)}" fill="rgba(126,224,138,.18)"/>` : '';
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p.v).toFixed(1)}`).join('');
  const dots = points.map((p, i) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="3.5" fill="#ffd23f"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img">${band}<path d="${path}" fill="none" stroke="#ffd23f" stroke-width="2.5"/>${dots}</svg>`;
}
const COL = () => getLang() === 'en' ? ': ' : '：';
const esc = x => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function renderReport() {
  const hist = store.get('hist', []), body = $('repBody'), sel = $('repDay');
  if (!hist.length) { sel.hidden = true; body.innerHTML = `<p class="small">${t('repNoData')}</p>`; return; }
  const days = [...new Set(hist.map(h => dayKey(h.t)))].sort().reverse();
  const cur = days.includes(sel.value) ? sel.value : days[0];
  sel.hidden = false; sel.innerHTML = days.map(d => `<option value="${d}">${d} (${hist.filter(h => dayKey(h.t) === d).length})</option>`).join(''); sel.value = cur;
  const recs = hist.filter(h => dayKey(h.t) === cur), st = dayStats(recs);
  let html = `<div class="card"><div class="score"><b>${st.score ?? '–'}</b><span class="small">${esc(t('repSwings', { n: recs.length, s: st.score ?? '–' }))}</span></div></div>`;
  if (!st.pri.length) html += `<div class="card"><p class="tip">${esc(t('repAllGood'))}</p></div>`;
  st.pri.forEach((r, i) => {
    const low = r.v < r.lo, tipK = ['leadArm', 'head', 'hipSway', 'spine'].includes(r.k) ? 't_' + r.k : 't_' + r.k + (low ? '_lo' : '_hi');
    const L = t(S.hand === 'L' ? 'R' : 'L'), T = t(S.hand === 'L' ? 'L' : 'R');
    html += `<div class="card"><div class="small">${esc(t('repPri', { n: i + 1 }))}</div><p class="tip">${esc(t('m_' + r.k))}${COL()}${esc(fmt(r, r.v))} (${esc(t('repVs'))} ${esc(refTxt(r))})</p><p>${esc(t(tipK, { L, T }))}</p><p class="small"><b>${esc(t('repDrill'))}${COL()}</b>${esc(t('d_' + r.k))}</p></div>`;
  });
  if (st.pri.length) html += `<div class="card"><div class="small">${esc(t('repPlan'))}</div><p>${esc(t('repPlanTxt'))}</p></div>`;
  html += `<div class="card"><table><tr><th>${esc(t('item'))}</th><th>${esc(t('repAvg'))}</th><th>${esc(t('repVs'))}</th></tr>${st.rows.map(r => `<tr><td>${esc(t('m_' + r.k))}</td><td class="${r.s == null ? '' : r.s === 100 ? 'g' : r.s < 60 ? 'b' : ''}">${esc(fmt(r, r.v))}</td><td>${esc(refTxt(r))}</td></tr>`).join('')}</table><p class="small">${esc(t('srcNote'))}</p></div>`;
  // 趨勢：最近 10 個練習日
  const td = days.slice(0, 10).reverse();
  html += `<div class="card"><div class="small">${esc(t('repTrend'))}</div>`;
  if (td.length < 2) html += `<p class="small">${esc(t('repNeed2'))}</p>`;
  else {
    const per = td.map(d => dayStats(hist.filter(h => dayKey(h.t) === d)));
    const sp = per.map((p, i) => ({ x: td[i], v: p.score })).filter(p => p.v != null);
    html += `<p>${esc(t('repTrendScore'))}</p>${spark(sp, null)}`;
    for (const r of st.pri) {
      const pts = per.map((p, i) => ({ x: td[i], v: p.rows.find(x => x.k === r.k)?.v })).filter(p => p.v != null && isFinite(p.v));
      if (pts.length >= 2) html += `<p>${esc(t('m_' + r.k))}</p>${spark(pts, r)}`;
    }
    html += `<p class="small">${esc(td[0])} → ${esc(td[td.length - 1])}</p>`;
  }
  body.innerHTML = html + '</div>';
}
$('repDay').onchange = renderReport;

// ---------- AI 教練 ----------
async function aiCoach(c) {
  const key = store.get('apiKey', ''); if (!key) return;
  $('ai').textContent = t('aiWorking');
  try {
    const { default: Anthropic } = await import('./vendor/anthropic.mjs');
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
    const pros = store.get('pros', []); const pro = pros.find(p => p.view === c.rec.view);
    const content = [];
    const img = (k, src) => { content.push({ type: 'text', text: k }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: src.split(',')[1] } }); };
    for (const k in KEYLBL) img(t('aiMine', { k: kl(k) }), c.rec.keys[k].img);
    if (pro) for (const k in KEYLBL) img(t('aiPro', { k: kl(k) }), pro.keys[k].img);
    const data = JSON.stringify(c.an.rows.map(r => ({ metric: t('m_' + r.k), value: r.v == null ? null : +(+r.v).toFixed(2), unit: r.unit, range: [r.lo, r.hi] })));
    content.push({ type: 'text', text: t('aiCtx', { v: t(c.rec.view === 'face' ? 'face' : 'dtl'), h: t(c.rec.hand === 'L' ? 'left' : 'right'), d: data }) + (pro ? t('aiProData', { d: JSON.stringify(pro.m) }) : '') + t('aiAsk') });
    const r = await client.beta.messages.create({
      model: 'claude-opus-5-5', max_tokens: 2000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'low' },
      system: t('aiSystem'),
      messages: [{ role: 'user', content }],
    });
    if (r.stop_reason === 'refusal') { $('ai').textContent = t('aiNone'); return; }
    const text = r.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    $('ai').textContent = t('aiPrefix') + text; say(text.split('\n')[0]);
    if (current === c) { c.rec.ai = text; const hist = store.get('hist', []); const h = hist.find(x => x.id === c.rec.id); if (h) { h.ai = text.split('\n')[0]; store.set('hist', hist); } }
  } catch (e) {
    $('ai').textContent = t('aiFail', { e: e.status === 401 ? t('aiBadKey') : e.status === 429 ? t('aiRate') : (e.message || e) });
  }
}

// ---------- 介面 ----------
function status(t, live) { $('status').textContent = t; $('status').classList.toggle('live', !!live); }
function go(v) {
  document.querySelectorAll('.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v === 'cmp') { fillTargets($('cmpTarget').value); renderCmp(); }
  if (v === 'hist') renderHist();
  if (v === 'rep') renderReport();
}
document.querySelectorAll('#nav button').forEach(b => b.onclick = () => go(b.dataset.v));
document.querySelectorAll('.seg').forEach(seg => {
  const k = seg.dataset.k, paint = () => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === S[k]));
  seg.querySelectorAll('button').forEach(b => b.onclick = () => { S[k] = b.dataset.v; saveS(); paint(); if (k === 'lang') applyLang(); if (k === 'model' && pose) { pose.close(); pose = null; if (running) { stopLive(); } loadPose(); } });
  paint();
});
$('apiKey').value = store.get('apiKey', '');
$('apiKey').onchange = () => store.set('apiKey', $('apiKey').value.trim());
$('btnStart').onclick = startLive;
const camLbl = () => $('btnCam').textContent = S.cam === 'user' ? t('camFront') : t('camBack');
camLbl();
$('btnCam').onclick = async () => { S.cam = S.cam === 'user' ? 'environment' : 'user'; saveS(); camLbl(); if (running) { stopLive(); await startLive(); } };
$('btnReplay').onclick = replay;
$('btnBest').onclick = () => { if (current?.rec) { store.set('best', current.rec); flash(t('bestSaved')); } };
$('btnCmp').onclick = () => go('cmp');
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && running) { try { wake = await navigator.wakeLock?.request('screen'); } catch {} } });
function applyLang() {
  setLang(S.lang); applyStatic(); camLbl(); pickVoice();
  $('btnStart').textContent = running ? t('stop') : t('start');
  if (pose) status(running ? t('detecting') : t('ready'), running);
  dashInit(); if (current) showResult(current);
}
applyStatic(); dashInit();
loadPose().catch(e => { status(t('modelFail')); $('stageMsg').textContent = t('modelFail') + ': ' + (e.message || e); });
