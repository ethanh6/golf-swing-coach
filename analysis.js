// 揮桿偵測與動作分析（純邏輯，不碰 DOM，可在 Node 測試）
export const LM = { nose: 0, lSh: 11, rSh: 12, lEl: 13, rEl: 14, lWr: 15, rWr: 16, lHip: 23, rHip: 24, lKn: 25, rKn: 26, lAn: 27, rAn: 28 };
const TORSO_CM = 50; // 成人軀幹（肩中點到髖中點）約 50 cm，用來把比例換算成大約公分

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: ((a.z || 0) + (b.z || 0)) / 2 });
const deg = r => r * 180 / Math.PI;
const wrap = d => { while (d > 180) d -= 360; while (d < -180) d += 360; return d; };

export function sideIdx(hand) {
  const lead = hand === 'L' ? 'r' : 'l', trail = hand === 'L' ? 'l' : 'r';
  const g = (s, p) => LM[s + p];
  return {
    leadSh: g(lead, 'Sh'), trailSh: g(trail, 'Sh'), leadEl: g(lead, 'El'), leadWr: g(lead, 'Wr'),
    leadHip: g(lead, 'Hip'), trailHip: g(trail, 'Hip'), leadAn: g(lead, 'An'), trailAn: g(trail, 'An'),
    trailKn: g(trail, 'Kn'), trailHipI: g(trail, 'Hip'), leadName: lead === 'l' ? '左' : '右', trailName: trail === 'l' ? '左' : '右'
  };
}

// 影像座標特徵（x 乘上寬高比，讓 x、y 同一單位）
export function features(f) {
  const lm = f.lm, a = f.asp || 1;
  if (!lm) return { ok: false };
  const p = i => ({ x: lm[i].x * a, y: lm[i].y, v: lm[i].visibility ?? 1 });
  const ls = p(11), rs = p(12), lh = p(23), rh = p(24), lw = p(15), rw = p(16), n = p(0);
  const sh = mid(ls, rs), hip = mid(lh, rh), hands = mid(lw, rw);
  const ok = Math.min(ls.v, rs.v, lh.v, rh.v) > 0.5 && Math.min(lw.v, rw.v) > 0.2;
  return { ok, sh, hip, hands, head: n, torso: dist(sh, hip), shW: dist(ls, rs) };
}

export class SwingDetector {
  constructor(o = {}) { this.o = o; this.max = o.bufMax || 140; this.buf = []; this.toIdle(); }
  emit(name, ...a) { this.o[name] && this.o[name](...a); }
  setPhase(p) { if (this.state !== p) { this.state = p; this.emit('onPhase', p); } }
  toIdle() { this.state = 'idle'; this.emit('onPhase', 'idle'); this.addr = null; this.still = null; this.cued = {}; this.top = null; this.impact = null; }
  push(f) {
    const F = f.F || (f.F = features(f));
    this.buf.push(f); if (this.buf.length > this.max) this.buf.shift();
    if (this.state === 'cool') { if (f.t > this.coolUntil) this.toIdle(); return; }
    if (!F.ok) { if (this.state !== 'idle' && this.state !== 'address' && f.t - (this.lastOk || 0) > 0.6) this.toIdle(); return; }
    this.lastOk = f.t;
    const S = this.addr ? this.addr.F.torso : F.torso;
    let prev = null;
    for (let i = this.buf.length - 2; i >= 0; i--) { if (this.buf[i].F.ok && f.t - this.buf[i].t >= 0.1) { prev = this.buf[i]; break; } }
    const vel = prev ? dist(F.hands, prev.F.hands) / (f.t - prev.t) / S : 0;
    const h = (F.hip.y - F.hands.y) / S; // 手高於髖中點多少個軀幹長
    f.h = h; f.vel = vel;
    switch (this.state) {
      case 'idle': case 'address': {
        const atAddr = h < 0.45 && Math.abs(F.hands.x - F.hip.x) < 0.7 * S && vel < 0.6;
        if (atAddr) {
          this.still ??= f.t;
          if (f.t - this.still > 0.4) { if (this.state !== 'address') { this.addr = f; this.setPhase('address'); } this.addr = f; }
        } else {
          this.still = null;
          if (this.state === 'address') {
            const d = dist(F.hands, this.addr.F.hands) / S;
            if (d > 0.25) {
              const ai = this.buf.indexOf(this.addr);
              this.take = this.addr;
              for (let i = ai + 1; i < this.buf.length; i++) { const b = this.buf[i]; if (b.F.ok && dist(b.F.hands, this.addr.F.hands) / S > 0.06) { this.take = this.buf[Math.max(ai, i - 1)]; break; } }
              this.maxH = h; this.top = f; this.tBack = f.t; this.setPhase('back');
            } else if (f.t - this.addr.t > 2.5 && Math.abs(F.hands.x - F.hip.x) > 0.7 * S) this.toIdle();
          }
        }
        break;
      }
      case 'back': {
        if (h > this.maxH) { this.maxH = h; this.top = f; }
        const sway = dist(F.head, this.addr.F.head) / S;
        if (sway > 0.2 && !this.cued.head) { this.cued.head = 1; this.emit('onCue', 'head'); }
        if (this.maxH > 0.5 && h < this.maxH - 0.2) { this.bestD = 1e9; this.setPhase('down'); }
        else if (f.t - this.tBack > 3) this.toIdle();
        break;
      }
      case 'down': {
        const d = dist(F.hands, this.addr.F.hands) / S;
        if (d < this.bestD) { this.bestD = d; this.impact = f; }
        if (this.impact && f.t - this.impact.t > 0.05 && (h > this.impact.h + 0.4 || d > this.bestD + 0.35)) { this.setPhase('follow'); }
        else if (f.t - this.top.t > 1.2) this.toIdle();
        break;
      }
      case 'follow': {
        if ((vel < 0.5 && f.t - this.impact.t > 0.5) || f.t - this.impact.t > 1.6) this.complete(f);
        break;
      }
    }
  }
  complete(fin) {
    const a = this.buf.indexOf(this.addr), e = this.buf.indexOf(fin);
    const frames = this.buf.slice(Math.max(0, a), e + 1);
    const key = { addr: this.addr, take: this.take, top: this.top, impact: this.impact, finish: fin };
    const sw = { frames, key, t: Date.now() };
    this.state = 'cool'; this.coolUntil = fin.t + 1.0; this.emit('onPhase', 'done');
    this.emit('onSwing', sw);
  }
}

// ---------- 指標 ----------
function W(f, i) { const w = f.wl; return w && w[i] ? w[i] : null; }
function lineYaw(f, i, j) { const a = W(f, i), b = W(f, j); if (!a || !b) return null; return deg(Math.atan2(a.z - b.z, a.x - b.x)); }
function angle3(f, i, j, k) {
  const a = W(f, i), b = W(f, j), c = W(f, k); if (!a || !b || !c) return null;
  const u = [a.x - b.x, a.y - b.y, a.z - b.z], v = [c.x - b.x, c.y - b.y, c.z - b.z];
  const d = u[0] * v[0] + u[1] * v[1] + u[2] * v[2], n = Math.hypot(...u) * Math.hypot(...v);
  return n ? deg(Math.acos(Math.max(-1, Math.min(1, d / n)))) : null;
}
function spineTilt(f) {
  const s = W(f, 11), s2 = W(f, 12), h = W(f, 23), h2 = W(f, 24); if (!s || !s2 || !h || !h2) return null;
  const v = { x: (s.x + s2.x - h.x - h2.x) / 2, y: (s.y + s2.y - h.y - h2.y) / 2, z: (s.z + s2.z - h.z - h2.z) / 2 };
  return deg(Math.acos(Math.max(-1, Math.min(1, -v.y / Math.hypot(v.x, v.y, v.z)))));
}

// 教學常用參考值（概略，來自常見的巡迴賽選手生物力學平均；不同球桿與體型會有差異）
export const REF = [
  { k: 'tempo', label: '節奏比（上桿:下桿）', unit: ': 1', lo: 2.7, hi: 3.3, tol: 0.8, d: 1 },
  { k: 'backT', label: '上桿時間', unit: '秒', lo: 0.7, hi: 1.0, tol: 0.3, d: 2 },
  { k: 'downT', label: '下桿時間', unit: '秒', lo: 0.22, hi: 0.32, tol: 0.12, d: 2 },
  { k: 'shTurn', label: '頂點轉肩', unit: '°', lo: 85, hi: 105, tol: 25, d: 0 },
  { k: 'hipTurn', label: '頂點轉髖', unit: '°', lo: 35, hi: 55, tol: 20, d: 0 },
  { k: 'xf', label: 'X-Factor（肩髖差）', unit: '°', lo: 40, hi: 60, tol: 20, d: 0 },
  { k: 'leadArm', label: '頂點前導手臂', unit: '°', lo: 160, hi: 180, tol: 25, d: 0 },
  { k: 'head', label: '頭部移動', unit: 'cm', lo: 0, hi: 6, tol: 8, d: 0 },
  { k: 'hipSway', label: '上桿臀部側滑', unit: 'cm', lo: 0, hi: 6, tol: 8, d: 0, face: 1 },
  { k: 'spine', label: '擊球前傾角變化', unit: '°', lo: 0, hi: 6, tol: 10, d: 0 },
  { k: 'stance', label: '站姿寬（腳/肩）', unit: '倍', lo: 0.9, hi: 1.35, tol: 0.4, d: 2, face: 1 },
  { k: 'shift', label: '收桿重心前移', unit: '%', lo: 60, hi: 130, tol: 50, d: 0, face: 1 },
];

export function scoreOf(r, v) {
  if (v == null || !isFinite(v)) return null;
  if (v >= r.lo && v <= r.hi) return 100;
  const off = v < r.lo ? r.lo - v : v - r.hi;
  return Math.max(0, Math.round(100 - off / r.tol * 60));
}

export function analyze(sw, opt = {}) {
  const { key, frames } = sw, hand = opt.hand || 'R', view = opt.view || 'face', speed = opt.timeScale || 1;
  const I = sideIdx(hand), A = key.addr, S = A.F.torso, cm = x => x / S * TORSO_CM;
  const m = {};
  m.backT = (key.top.t - key.take.t) * speed; m.downT = (key.impact.t - key.top.t) * speed;
  m.tempo = m.downT > 0 ? m.backT / m.downT : null;
  const y0s = lineYaw(A, I.leadSh, I.trailSh), y0h = lineYaw(A, I.leadHip, I.trailHip);
  const yts = lineYaw(key.top, I.leadSh, I.trailSh), yth = lineYaw(key.top, I.leadHip, I.trailHip);
  if (y0s != null && yts != null) m.shTurn = Math.min(130, Math.abs(wrap(yts - y0s)));
  if (y0h != null && yth != null) m.hipTurn = Math.min(90, Math.abs(wrap(yth - y0h)));
  if (m.shTurn != null && m.hipTurn != null) m.xf = m.shTurn - m.hipTurn;
  m.leadArm = angle3(key.top, I.leadSh, I.leadEl, I.leadWr);
  const ai = frames.indexOf(A), ii = frames.indexOf(key.impact), ti = frames.indexOf(key.top);
  let hd = 0; for (let i = ai; i <= ii; i++) if (frames[i].F.ok) hd = Math.max(hd, dist(frames[i].F.head, A.F.head));
  m.head = cm(hd);
  const s0 = spineTilt(A), s1 = spineTilt(key.impact); if (s0 != null && s1 != null) m.spine = Math.abs(s1 - s0);
  if (view === 'face') {
    const lead = A.lm[I.leadSh], trail = A.lm[I.trailSh];
    const dir = Math.sign(lead.x - trail.x) || 1; // 目標方向在畫面上的左右
    let sway = 0; for (let i = ai; i <= ti; i++) if (frames[i].F.ok) sway = Math.max(sway, (A.F.hip.x - frames[i].F.hip.x) * dir);
    m.hipSway = cm(Math.max(0, sway));
    const asp = A.asp || 1, an = Math.abs(A.lm[I.leadAn].x - A.lm[I.trailAn].x) * asp;
    m.stance = A.F.shW ? an / A.F.shW : null;
    if (an > 0) m.shift = (key.finish.F.hip.x - A.F.hip.x) * dir / (an / 2) * 100;
  }
  const rows = REF.filter(r => !(r.face && view !== 'face')).map(r => ({ ...r, v: m[r.k], s: scoreOf(r, m[r.k]) }));
  const valid = rows.filter(r => r.s != null);
  const score = valid.length ? Math.round(valid.reduce((a, r) => a + r.s, 0) / valid.length) : null;
  return { m, rows, score, tip: pickTip(rows, I) };
}

export function pickTip(rows, I) {
  const bad = rows.filter(r => r.s != null && r.s < 100).sort((a, b) => a.s - b.s)[0];
  if (!bad) return { k: null, text: '這一桿各項都在職業參考範圍內，保持這個感覺！' };
  const low = bad.v < bad.lo, L = I ? I.leadName : '左', T = I ? I.trailName : '右';
  const tips = {
    tempo: low ? '下桿太急了，上桿慢一點，到頂點停半拍再下桿。' : '下桿不夠果斷，從頂點開始加速通過球。',
    backT: low ? '上桿太快，放慢上桿，讓身體轉完整。' : '上桿有點拖，保持流暢的節奏。',
    downT: low ? '下桿很快，注意順序：先轉髖，再帶手臂。' : '下桿速度偏慢，用下半身帶動加速。',
    shTurn: low ? '上桿肩膀再多轉一點，讓背部對著目標。' : '肩膀轉過頭了，控制上桿幅度。',
    hipTurn: low ? '上桿讓臀部跟著轉一些，不要鎖死。' : `臀部轉太多，${T}膝穩住，製造扭轉。`,
    xf: low ? '上半身多轉、下半身穩住，拉出肩髖扭轉差。' : '扭轉差很大，注意下桿別讓上半身先衝。',
    leadArm: `上桿時${L}手臂保持伸直，揮桿半徑更大。`,
    head: '頭部保持穩定，眼睛盯住球直到擊球後。',
    hipSway: `上桿時臀部不要往${T}側滑，想像在桶子裡原地轉身。`,
    spine: '擊球時保持前傾角度，不要提早站起來。',
    stance: low ? '站寬一點，雙腳約與肩同寬。' : '站得太寬了，縮小一點比較好轉身。',
    shift: low ? `收桿時重心要完全移到${L}腳，${T}腳跟抬起面向目標。` : '重心移得太過，收桿要能站穩。',
  };
  return { k: bad.k, text: tips[bad.k] };
}

// 姿勢準備時的即時提示（揮桿前）
export function addressCheck(f, view) {
  if (view !== 'face' || !f || !f.F.ok) return null;
  const asp = f.asp || 1, an = Math.abs(f.lm[27].x - f.lm[28].x) * asp, r = f.F.shW ? an / f.F.shW : null;
  if (r == null) return null;
  if (r < 0.8) return '站寬一點';
  if (r > 1.5) return '站窄一點';
  return null;
}
