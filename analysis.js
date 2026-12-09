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
    trailKn: g(trail, 'Kn'), trailHipI: g(trail, 'Hip')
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
// 肩線（或髖線）與水平面的夾角；正值＝前導側較高
function elev(f, lead, trail) { const a = W(f, lead), b = W(f, trail); if (!a || !b) return null; const v = { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }; return deg(Math.asin(Math.max(-1, Math.min(1, -v.y / Math.hypot(v.x, v.y, v.z))))); }
function spineTilt(f) {
  const s = W(f, 11), s2 = W(f, 12), h = W(f, 23), h2 = W(f, 24); if (!s || !s2 || !h || !h2) return null;
  const v = { x: (s.x + s2.x - h.x - h2.x) / 2, y: (s.y + s2.y - h.y - h2.y) / 2, z: (s.z + s2.z - h.z - h2.z) / 2 };
  return deg(Math.acos(Math.max(-1, Math.min(1, -v.y / Math.hypot(v.x, v.y, v.z)))));
}

// 教學常用參考值（概略，來自常見的巡迴賽選手生物力學平均；不同球桿與體型會有差異）
export const REF = [
  { k: 'tempo', unit: 'ratio', lo: 2.7, hi: 3.3, tol: 0.8, d: 1 },
  { k: 'backT', unit: 's', lo: 0.7, hi: 1.0, tol: 0.3, d: 2 },
  { k: 'downT', unit: 's', lo: 0.22, hi: 0.32, tol: 0.12, d: 2 },
  { k: 'shTurn', unit: 'deg', lo: 85, hi: 105, tol: 25, d: 0, src: 1 },
  { k: 'hipTurn', unit: 'deg', lo: 35, hi: 55, tol: 20, d: 0 },
  { k: 'xf', unit: 'deg', lo: 40, hi: 60, tol: 20, d: 0 },
  { k: 'leadArm', unit: 'deg', lo: 160, hi: 180, tol: 25, d: 0 },
  { k: 'head', unit: 'cm', lo: 0, hi: 6, tol: 8, d: 0 },
  { k: 'hipSway', unit: 'cm', lo: 0, hi: 6, tol: 8, d: 0, face: 1 },
  { k: 'spine', unit: 'deg', lo: 0, hi: 6, tol: 10, d: 0 },
  { k: 'shTiltTop', unit: 'deg', lo: 30, hi: 42, tol: 15, d: 0, src: 1 },
  { k: 'hipOpenImp', unit: 'deg', lo: 30, hi: 45, tol: 20, d: 0, src: 1 },
  { k: 'shTiltImp', unit: 'deg', lo: 32, hi: 46, tol: 15, d: 0, src: 1 },
  { k: 'hipSwayImp', unit: 'cm', lo: 2, hi: 8, tol: 8, d: 0, face: 1, src: 1 },
  { k: 'backBend', unit: 'deg', lo: 24, hi: 40, tol: 18, d: 0, face: 1, src: 1 },
  { k: 'stance', unit: 'x', lo: 0.9, hi: 1.35, tol: 0.4, d: 2, face: 1 },
  { k: 'shift', unit: 'pct', lo: 60, hi: 130, tol: 50, d: 0, face: 1 },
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
  // 開／關方向：上桿時肩膀轉的方向定為「關」
  const yis = lineYaw(key.impact, I.leadSh, I.trailSh), yih = lineYaw(key.impact, I.leadHip, I.trailHip);
  const closed = (y0s != null && yts != null) ? Math.sign(wrap(yts - y0s)) || 1 : 1;
  if (y0h != null && yih != null) m.hipOpenImp = -closed * wrap(yih - y0h);
  const et = elev(key.top, I.leadSh, I.trailSh), ei = elev(key.impact, I.leadSh, I.trailSh);
  if (et != null) m.shTiltTop = -et; // 頂點：前導肩向下為正
  if (ei != null) m.shTiltImp = ei;  // 擊球：前導肩向上為正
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
    m.hipSwayImp = cm((key.impact.F.hip.x - A.F.hip.x) * dir);
    const fv = { x: key.finish.F.sh.x - key.finish.F.hip.x, y: key.finish.F.sh.y - key.finish.F.hip.y };
    m.backBend = deg(Math.atan2(-dir * fv.x, -fv.y));
    if (an > 0) m.shift = (key.finish.F.hip.x - A.F.hip.x) * dir / (an / 2) * 100;
  }
  const rows = REF.filter(r => !(r.face && view !== 'face')).map(r => ({ ...r, v: m[r.k], s: scoreOf(r, m[r.k]) }));
  const valid = rows.filter(r => r.s != null);
  const score = valid.length ? Math.round(valid.reduce((a, r) => a + r.s, 0) / valid.length) : null;
  return { m, rows, score, tip: pickTip(rows) };
}

// 回傳要修正的項目與方向，文字由介面依語言產生
export function pickTip(rows) {
  const bad = rows.filter(r => r.s != null && r.s < 100).sort((a, b) => a.s - b.s)[0];
  return bad ? { k: bad.k, low: bad.v < bad.lo } : { k: null, low: false };
}

// 姿勢準備時的即時提示（揮桿前）
export function addressCheck(f, view) {
  if (view !== 'face' || !f || !f.F.ok) return null;
  const asp = f.asp || 1, an = Math.abs(f.lm[27].x - f.lm[28].x) * asp, r = f.F.shW ? an / f.F.shW : null;
  if (r == null) return null;
  if (r < 0.8) return 'wider';
  if (r > 1.5) return 'narrower';
  return null;
}
