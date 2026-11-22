// Slide transitions the editor does not draw itself.
//
// x2t reads the mc:Fallback of a PowerPoint 2010+ transition (a plain fade) and sdkjs draws only fade, push, wipe,
// split, cover, uncover, clock, zoom (and morph). This module reads the effect PowerPoint wrote (pptx-media.mjs) and,
// for every other one, draws it itself from the two slide pictures sdkjs prepares for its own transition
// (Transition.CacheImage1 = slide left, CacheImage2 = slide entered):
//   - patterns on a 2D canvas: dissolve, blinds, checkerboard, circle, diamond, plus, comb, random bars, box in/out,
//     shapes, flash, reveal, glitter, honeycomb, vortex, ripple, shred, fracture, ferris wheel, fly through, pan
//   - 3D with CSS transforms: cube / box / rotate / orbit (p14:prism), flip, gallery, switch, doors, window, conveyor,
//     fall over, drape, curtains, wind, prestige, crush, peel off, page curl, airplane, origami
// It plugs into sdkjs's transition object, so a click during the effect ends it, and slide animations start after it,
// as with the transitions sdkjs draws.
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const NATIVE = new Set(['p:fade', 'p:wipe', 'p:split', 'p:pull', 'p:cover', 'p:wheel', 'p:wedge', 'p:strips', 'p:random', 'p:newsflash',
  'p14:warp', 'p14:wheelReverse', 'p159:morph']);

const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const easeOut = (t) => 1 - Math.pow(1 - t, 3);
const easeIn = (t) => t * t * t;
// direction a transition moves its content: l = towards the left (enters from the right)
const DIR = { l: [-1, 0], r: [1, 0], u: [0, -1], d: [0, 1], lu: [-1, -1], ru: [1, -1], ld: [-1, 1], rd: [1, 1] };

// seeded random, so a transition looks the same each time
function rnd(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
}

export class SlideTransitions {
  constructor({ win, api, info, log }) {
    this.win = win;
    this.api = api;
    this.info = info;
    this.log = log || (() => {});
    this.restore = [];
    this.run = null;
  }

  install() {
    const dm = this.api.WordControl && this.api.WordControl.DemonstrationManager;
    const T = dm && dm.Transition;
    if (!T || typeof T.Start !== 'function' || typeof T.End !== 'function') return;
    const self = this;
    const start = T.Start;
    const end = T.End;
    T.Start = function (isPreview, endCallback) {
      try {
        if (!isPreview && this.DemonstrationObject && !this.IsBackward && self.takeOver(this, endCallback)) return undefined;
      } catch (e) {
        self.log('transition: ' + e.message);
        self.cleanup();
      }
      return start.apply(this, arguments);
    };
    T.End = function () {
      const r = end.apply(this, arguments); // sdkjs paints the slide entered, then the overlay goes
      self.cleanup();
      return r;
    };
    this.restore.push(() => { T.Start = start; T.End = end; });
  }

  dispose() {
    this.cleanup();
    for (const f of this.restore.reverse()) { try { f(); } catch { /* frame gone */ } }
    this.restore = [];
  }

  /** The effect PowerPoint wrote for the transition into slide n, when sdkjs does not draw it (or draws it wrongly). */
  specOf(n) {
    const s = this.info && this.info.slides[n];
    const t = s && s.transition;
    if (!t) return null;
    if (t.kind === 'p:push') return t.attrs.dir ? null : { fixParam: 4 }; // x2t reads a push without dir as "up"; the default is left
    if (NATIVE.has(t.kind)) return null;
    const effect = EFFECTS['x:' + t.kind.split(':')[1]];
    if (t.kind === 'p15:prstTrans') {
      const e = PRESETS[t.attrs.prst];
      return e ? { effect: e, attrs: t.attrs, kind: t.kind } : null;
    }
    return effect ? { effect, attrs: t.attrs, kind: t.kind } : null;
  }

  takeOver(T, endCallback) {
    const n = T.CacheImage2 ? T.CacheImage2.SlideNum : -1;
    const spec = this.specOf(n);
    if (!spec) return false;
    if (spec.fixParam != null) { T.Param = spec.fixParam; return false; }
    this.cleanup();
    T.endCallback = endCallback;
    T.StopIfPlaying();
    const dm = T.DemonstrationObject;
    const host = dm.DemonstrationDiv;
    const dpr = (this.win.AscCommon && this.win.AscCommon.AscBrowser.retinaPixelRatio) || 1;
    const R = T.Rect;
    if (!host || !R || !R.w || !R.h || !T.CacheImage2.Image) return false;
    if (spec.effect === 'cut') { T.End(false); return true; }
    const doc = this.win.document;
    const W = R.w, H = R.h;
    const picture = (cache) => {
      if (cache && cache.Image) return cache.Image;
      const c = doc.createElement('canvas'); c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      const col = (cache && cache.Color) || { r: 0, g: 0, b: 0 };
      ctx.fillStyle = `rgb(${col.r},${col.g},${col.b})`;
      ctx.fillRect(0, 0, W, H);
      return c;
    };
    const A = picture(T.CacheImage1);
    const B = picture(T.CacheImage2);
    const root = doc.createElement('div');
    root.className = 'owv-transition';
    root.dataset.kind = spec.kind;
    root.style.cssText = `position:absolute;left:${R.x / dpr}px;top:${R.y / dpr}px;width:${W / dpr}px;height:${H / dpr}px;z-index:4;pointer-events:none;perspective:${Math.round(2.2 * W / dpr)}px;overflow:visible;background:#000`;
    if (this.win.getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.append(root);
    const ctx = {
      doc, root, A, B, W, H, dpr, attrs: spec.attrs || {}, dir: DIR[(spec.attrs || {}).dir] || null,
      canvas: null, g: null, random: rnd(n * 7919 + 17),
      // a full-size 2D canvas over the slide
      paint() {
        if (!this.canvas) {
          this.canvas = doc.createElement('canvas');
          this.canvas.width = W; this.canvas.height = H;
          this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
          root.append(this.canvas);
          this.g = this.canvas.getContext('2d');
        }
        return this.g;
      },
      // a slide picture (or part of it, in device px) as a positioned element for CSS transforms
      face(src, x = 0, y = 0, w = W, h = H) {
        const c = doc.createElement('canvas');
        c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
        c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
        c.style.cssText = `position:absolute;left:${x / dpr}px;top:${y / dpr}px;width:${w / dpr}px;height:${h / dpr}px;backface-visibility:hidden;will-change:transform`;
        root.append(c);
        return c;
      },
    };
    let frame;
    try {
      frame = spec.effect(ctx);
    } catch (e) {
      root.remove();
      throw e;
    }
    this.run = { root, T };
    T.StartTime = Date.now();
    T.EndTime = T.StartTime + T.Duration;
    const win = this.win;
    const tick = () => {
      if (!this.run || this.run.T !== T) return;
      const t = T.Duration > 0 ? clamp((Date.now() - T.StartTime) / T.Duration) : 1;
      try { frame(t); } catch (e) { this.log('transition: ' + e.message); }
      if (t >= 1) { T.End(false); return; }
      T.TimerId = win.requestAnimationFrame(tick);
    };
    frame(0);
    T.TimerId = win.requestAnimationFrame(tick);
    return true;
  }

  cleanup() {
    if (this.run) { this.run.root.remove(); this.run = null; }
  }
}

// ---------- 2D helpers ----------
function base(c, t, draw) {
  const g = c.paint();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.clearRect(0, 0, c.W, c.H);
  g.drawImage(c.A, 0, 0, c.W, c.H);
  g.save();
  g.beginPath();
  g.clip(draw(g, t) || 'nonzero'); // a path function may answer 'evenodd'
  g.drawImage(c.B, 0, 0, c.W, c.H);
  g.restore();
}
const clipEffect = (path) => (c) => (t) => base(c, t, (g, tt) => path(c, g, tt));
// tiles: shapes laid over the slide, each revealed (scaled from its centre) at its own time
function tiles(c, cells, shape, orderOf, spread = 0.6) {
  const order = cells.map((cell) => orderOf(cell));
  return (t) => base(c, t, (g) => {
    for (let i = 0; i < cells.length; i++) {
      const p = clamp((t * (1 + spread) - order[i] * spread) / 1);
      const k = easeOut(clamp(p * 1.0));
      if (k > 0) shape(g, cells[i], k);
    }
  });
}
function grid(c, size, offsetOdd) {
  const cells = [];
  const nx = Math.ceil(c.W / size) + 1, ny = Math.ceil(c.H / size) + 1;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) cells.push({ x: (i + (offsetOdd && j % 2 ? 0.5 : 0)) * size, y: j * size * (offsetOdd ? 0.866 : 1), s: size });
  return cells;
}
const rectShape = (g, cell, k) => { const s = cell.s * k; g.rect(cell.x + (cell.s - s) / 2, cell.y + (cell.s - s) / 2, s, s); };
const diamondShape = (g, cell, k) => { const r = cell.s * 0.75 * k, cx = cell.x + cell.s / 2, cy = cell.y + cell.s / 2; g.moveTo(cx, cy - r); g.lineTo(cx + r, cy); g.lineTo(cx, cy + r); g.lineTo(cx - r, cy); g.closePath(); };
const hexShape = (g, cell, k) => { const r = cell.s * 0.62 * k, cx = cell.x, cy = cell.y; for (let a = 0; a < 6; a++) { const an = Math.PI / 3 * a + Math.PI / 6; const x = cx + r * Math.cos(an), y = cy + r * Math.sin(an); if (a) g.lineTo(x, y); else g.moveTo(x, y); } g.closePath(); };
// position of a point along a direction, 0..1
const along = (c, x, y, d) => {
  if (!d) return 0.5;
  const vx = d[0], vy = d[1];
  const p = ((vx ? (vx > 0 ? x / c.W : 1 - x / c.W) : 0) + (vy ? (vy > 0 ? y / c.H : 1 - y / c.H) : 0)) / ((vx ? 1 : 0) + (vy ? 1 : 0));
  return p;
};
// content moves in direction d: from "far" edge first. For reveals, the edge the effect starts from is opposite d.
const fromEdge = (c, x, y, d) => along(c, x, y, d ? [-d[0], -d[1]] : null);

// draws picture `img` translated/scaled/rotated around the slide centre
function drawT(g, c, img, { x = 0, y = 0, s = 1, sx = s, sy = s, r = 0, a = 1, ox = c.W / 2, oy = c.H / 2 } = {}) {
  g.save();
  g.globalAlpha = clamp(a);
  g.translate(ox + x, oy + y);
  if (r) g.rotate(r);
  g.scale(sx, sy);
  g.drawImage(img, -ox, -oy, c.W, c.H);
  g.restore();
}
function clear(c) {
  const g = c.paint();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.fillStyle = '#000';
  g.fillRect(0, 0, c.W, c.H);
  return g;
}

// ---------- CSS helpers ----------
const css = (el, transform, opacity = 1, origin) => {
  el.style.transform = transform;
  el.style.opacity = String(clamp(opacity));
  if (origin) el.style.transformOrigin = origin;
};
const px = (c, v) => v / c.dpr;

// ---------- effects ----------
const EFFECTS = {
  'x:cut': 'cut',
  'x:dissolve': (c) => {
    const size = Math.max(4, Math.round(c.W / 64));
    return tiles(c, grid(c, size), (g, cell) => g.rect(cell.x, cell.y, cell.s, cell.s), () => c.random(), 0.98);
  },
  'x:blinds': clipEffect((c, g, t) => {
    const vert = c.attrs.dir === 'vert', n = 6, k = easeOut(t);
    for (let i = 0; i < n; i++) {
      if (vert) g.rect(i * c.W / n, 0, k * c.W / n + 1, c.H);
      else g.rect(0, i * c.H / n, c.W, k * c.H / n + 1);
    }
  }),
  'x:checker': clipEffect((c, g, t) => {
    const vert = c.attrs.dir === 'vert';
    const nx = 10, ny = 8, cw = c.W / nx, ch = c.H / ny;
    for (let j = 0; j <= ny; j++) for (let i = -1; i <= nx; i++) {
      if (vert) {
        const off = (i % 2 ? 0.5 : 0) * ch;
        const len = clamp(t * 2) * ch, len2 = clamp(t * 2 - 1) * ch;
        g.rect(i * cw, j * ch - off, cw, len); g.rect(i * cw, j * ch - off + ch / 2, cw, len2);
      } else {
        const off = (j % 2 ? 0.5 : 0) * cw;
        const len = clamp(t * 2) * cw, len2 = clamp(t * 2 - 1) * cw;
        g.rect(i * cw - off, j * ch, len, ch); g.rect(i * cw - off + cw / 2, j * ch, len2, ch);
      }
    }
  }),
  'x:circle': clipEffect((c, g, t) => { g.arc(c.W / 2, c.H / 2, ease(t) * Math.hypot(c.W, c.H) / 2 + 1, 0, Math.PI * 2); }),
  'x:diamond': clipEffect((c, g, t) => {
    const k = ease(t), rx = k * c.W, ry = k * c.H;
    g.moveTo(c.W / 2, c.H / 2 - ry); g.lineTo(c.W / 2 + rx, c.H / 2); g.lineTo(c.W / 2, c.H / 2 + ry); g.lineTo(c.W / 2 - rx, c.H / 2); g.closePath();
  }),
  'x:plus': clipEffect((c, g, t) => {
    const k = ease(t);
    g.rect(0, c.H / 2 * (1 - k), c.W, c.H * k); g.rect(c.W / 2 * (1 - k), 0, c.W * k, c.H);
  }),
  'x:zoom': (c) => {
    const inward = c.attrs.dir === 'in';
    return (t) => base(c, t, (g) => {
      const k = ease(t);
      if (!inward) { g.rect(c.W / 2 * (1 - k), c.H / 2 * (1 - k), c.W * k, c.H * k); return; }
      // box in: the new slide closes in from the edges
      g.rect(0, 0, c.W, c.H); g.rect(c.W / 2 * k, c.H / 2 * k, c.W * (1 - k), c.H * (1 - k));
      return 'evenodd';
    });
  },
  'x:comb': (c) => (t) => {
    const g = c.paint();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(c.A, 0, 0, c.W, c.H);
    const vert = c.attrs.dir === 'vert', n = 8, k = 1 - ease(t);
    for (let i = 0; i < n; i++) {
      const sgn = i % 2 ? 1 : -1;
      if (vert) { const w = c.W / n; g.drawImage(c.B, i * w, 0, w, c.H, i * w, sgn * k * c.H, w, c.H); }
      else { const h = c.H / n; g.drawImage(c.B, 0, i * h, c.W, h, sgn * k * c.W, i * h, c.W, h); }
    }
  },
  'x:randomBar': (c) => {
    const vert = c.attrs.dir === 'vert';
    const n = Math.round((vert ? c.W : c.H) / Math.max(2, c.dpr * 3));
    const order = Array.from({ length: n }, () => c.random());
    return clipEffect((cc, g, t) => {
      for (let i = 0; i < n; i++) if (order[i] < t) {
        if (vert) g.rect(i * c.W / n, 0, c.W / n + 1, c.H); else g.rect(0, i * c.H / n, c.W, c.H / n + 1);
      }
    })(c);
  },
  'x:flash': (c) => (t) => {
    const g = clear(c);
    g.drawImage(t < 0.5 ? c.A : c.B, 0, 0, c.W, c.H);
    g.globalAlpha = t < 0.5 ? clamp(t * 2.5) : clamp((1 - t) * 2.5);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.W, c.H);
    g.globalAlpha = 1;
  },
  'x:reveal': (c) => {
    const d = DIR[c.attrs.dir || 'l'], black = c.attrs.thruBlk === '1' || c.attrs.thruBlk === 'true';
    return (t) => {
      const g = clear(c);
      if (black) {
        if (t < 0.5) drawT(g, c, c.A, { x: d[0] * c.W * 0.1 * ease(t * 2), a: 1 - t * 2 });
        else drawT(g, c, c.B, { x: -d[0] * c.W * 0.1 * (1 - ease((t - 0.5) * 2)), a: (t - 0.5) * 2 });
      } else {
        drawT(g, c, c.B, { a: clamp(t * 1.4 - 0.2) });
        drawT(g, c, c.A, { x: d[0] * c.W * 0.25 * ease(t), a: 1 - clamp(t * 1.6) });
      }
    };
  },
  'x:pan': (c) => {
    const d = DIR[c.attrs.dir || 'l'];
    return (t) => {
      const k = ease(t), g = clear(c);
      drawT(g, c, c.A, { x: d[0] * c.W * k, y: d[1] * c.H * k });
      drawT(g, c, c.B, { x: -d[0] * c.W * (1 - k), y: -d[1] * c.H * (1 - k) });
    };
  },
  'x:ferris': (c) => {
    const s = c.attrs.dir === 'r' ? -1 : 1;
    return (t) => {
      const k = ease(t), g = clear(c);
      const ox = s > 0 ? c.W * 0.5 : c.W * 0.5, oy = c.H * 2.2;
      drawT(g, c, c.A, { ox, oy, r: -s * 0.5 * k });
      drawT(g, c, c.B, { ox, oy, r: s * 0.5 * (1 - k) });
    };
  },
  'x:flythrough': (c) => {
    const out = c.attrs.dir === 'out', bounce = c.attrs.hasBounce === '1' || c.attrs.hasBounce === 'true';
    return (t) => {
      const g = clear(c), k = ease(t);
      const over = bounce ? Math.sin(Math.PI * clamp((t - 0.6) / 0.4)) * 0.06 : 0;
      if (!out) {
        drawT(g, c, c.A, { s: 1 + 1.5 * k, a: 1 - clamp(t * 1.8) });
        drawT(g, c, c.B, { s: 0.3 + 0.7 * easeOut(t) + over, a: clamp(t * 2) });
      } else {
        drawT(g, c, c.A, { s: 1 - 0.7 * k, a: 1 - clamp(t * 1.8) });
        drawT(g, c, c.B, { s: 2.5 - 1.5 * easeOut(t) - over, a: clamp(t * 2) });
      }
    };
  },
  'x:glitter': (c) => {
    const hex = c.attrs.pattern === 'hexagon';
    const size = Math.round(c.W / 16);
    const d = DIR[c.attrs.dir || 'l'];
    return tiles(c, hex ? grid(c, size, true) : grid(c, size), hex ? hexShape : diamondShape,
      (cell) => clamp(fromEdge(c, cell.x, cell.y, d) * 0.75 + c.random() * 0.25), 0.7);
  },
  'x:honeycomb': (c) => {
    const size = Math.round(c.W / 9);
    const maxR = Math.hypot(c.W, c.H) / 2;
    return tiles(c, grid(c, size, true), hexShape, (cell) => clamp(Math.hypot(cell.x - c.W / 2, cell.y - c.H / 2) / maxR * 0.7 + c.random() * 0.3), 0.75);
  },
  'x:vortex': (c) => {
    const size = Math.round(c.W / 24);
    const d = DIR[c.attrs.dir || 'l'];
    return tiles(c, grid(c, size), rectShape, (cell) => clamp(fromEdge(c, cell.x, cell.y, d) * 0.5 + c.random() * 0.5), 0.8);
  },
  'x:ripple': (c) => {
    const o = { lu: [0, 0], ru: [1, 0], ld: [0, 1], rd: [1, 1] }[c.attrs.dir] || [0.5, 0.5];
    const ox = o[0] * c.W, oy = o[1] * c.H;
    const maxR = Math.max(...[[0, 0], [c.W, 0], [0, c.H], [c.W, c.H]].map(([x, y]) => Math.hypot(x - ox, y - oy)));
    return (t) => {
      const g = clear(c);
      g.drawImage(c.A, 0, 0, c.W, c.H);
      const r = ease(t) * maxR;
      // soft ring: a few rings with decreasing alpha
      for (let i = 4; i >= 0; i--) {
        g.save();
        g.beginPath();
        g.arc(ox, oy, Math.max(0, r - i * maxR * 0.03), 0, Math.PI * 2);
        g.clip();
        g.globalAlpha = i ? 0.25 : 1;
        const wob = i ? Math.sin(t * 20 + i) * 0.004 : 0;
        g.drawImage(c.B, -c.W * wob, -c.H * wob, c.W * (1 + 2 * wob), c.H * (1 + 2 * wob));
        g.restore();
      }
    };
  },
  'x:shred': (c) => {
    const rect = c.attrs.pattern === 'rectangle', out = c.attrs.dir === 'out';
    if (rect) {
      const size = Math.round(c.W / 20);
      const cells = grid(c, size).map((cell) => ({ ...cell, o: c.random(), vx: (c.random() - 0.5) * 2, vy: (c.random() - 0.5) * 2 }));
      return (t) => {
        const g = clear(c), k = easeIn(t);
        g.drawImage(out ? c.B : c.A, 0, 0, c.W, c.H);
        const src = out ? c.A : c.B;
        for (const cell of cells) {
          const p = out ? clamp((k * 1.6 - cell.o * 0.6)) : 1 - clamp((1 - ease(t)) * 1.6 - cell.o * 0.6);
          const dx = (out ? p : 1 - p) * cell.vx * c.W * 0.6, dy = (out ? p : 1 - p) * cell.vy * c.H * 0.6;
          const a = out ? 1 - p : p;
          if (a <= 0) continue;
          g.globalAlpha = a;
          g.drawImage(src, cell.x, cell.y, cell.s, cell.s, cell.x + dx, cell.y + dy, cell.s, cell.s);
        }
        g.globalAlpha = 1;
      };
    }
    const n = 24;
    return (t) => {
      const g = clear(c), k = ease(t), w = c.W / n;
      g.drawImage(out ? c.B : c.A, 0, 0, c.W, c.H);
      const src = out ? c.A : c.B;
      for (let i = 0; i < n; i++) {
        const sgn = i % 2 ? 1 : -1;
        const off = (out ? k : 1 - k) * c.H * sgn;
        g.drawImage(src, i * w, 0, w, c.H, i * w, off, w, c.H);
      }
    };
  },
  // ---- CSS 3D ----
  'x:prism': (c) => {
    const d = c.attrs.dir || 'l';
    const horiz = d === 'l' || d === 'r';
    const inv = c.attrs.isInverted === '1' || c.attrs.isInverted === 'true';
    const sign = (d === 'l' || d === 'u') ? 1 : -1;
    const a = c.face(c.A), b = c.face(c.B);
    const depth = px(c, horiz ? c.W : c.H) / 2;
    const rot = horiz ? 'rotateY' : 'rotateX';
    const s = horiz ? 1 : -1; // rotateX turns the other way round for "up"
    return (t) => {
      const k = ease(t);
      const z = inv ? depth : -depth;
      const angA = (inv ? 1 : -1) * sign * s * 90 * k;
      const angB = (inv ? -1 : 1) * sign * s * 90 * (1 - k);
      const back = -Math.sin(Math.PI * k) * depth * 0.6;
      css(a, `translateZ(${back}px) translateZ(${z}px) ${rot}(${angA}deg) translateZ(${-z}px)`);
      css(b, `translateZ(${back}px) translateZ(${z}px) ${rot}(${angB}deg) translateZ(${-z}px)`);
    };
  },
  'x:flip': (c) => {
    const sign = c.attrs.dir === 'r' ? -1 : 1;
    const a = c.face(c.A), b = c.face(c.B);
    return (t) => {
      const k = ease(t), sc = 1 - 0.25 * Math.sin(Math.PI * k);
      css(a, `scale(${sc}) rotateY(${sign * 180 * k}deg)`);
      css(b, `scale(${sc}) rotateY(${sign * (180 * k - 180)}deg)`);
    };
  },
  'x:gallery': (c) => {
    const sign = c.attrs.dir === 'r' ? 1 : -1; // l: slides move left
    const a = c.face(c.A), b = c.face(c.B), w = px(c, c.W);
    return (t) => {
      const k = ease(t), sc = 1 - 0.3 * Math.sin(Math.PI * k);
      css(a, `translateX(${sign * w * 1.1 * k}px) scale(${sc}) rotateY(${sign * 35 * Math.sin(Math.PI * k)}deg)`);
      css(b, `translateX(${-sign * w * 1.1 * (1 - k)}px) scale(${sc}) rotateY(${sign * 35 * Math.sin(Math.PI * k)}deg)`);
    };
  },
  'x:conveyor': (c) => {
    const sign = c.attrs.dir === 'r' ? 1 : -1;
    const a = c.face(c.A), b = c.face(c.B), w = px(c, c.W);
    return (t) => {
      const k = ease(t);
      css(a, `translateX(${sign * w * 1.05 * k}px) translateZ(${-w * 0.15 * Math.sin(Math.PI * k)}px) rotateY(${sign * 20 * Math.sin(Math.PI * k)}deg)`);
      css(b, `translateX(${-sign * w * 1.05 * (1 - k)}px) translateZ(${-w * 0.15 * Math.sin(Math.PI * k)}px) rotateY(${sign * 20 * Math.sin(Math.PI * k)}deg)`);
    };
  },
  'x:switch': (c) => {
    const sign = c.attrs.dir === 'r' ? 1 : -1;
    const a = c.face(c.A), b = c.face(c.B), w = px(c, c.W);
    return (t) => {
      const k = ease(t), sw = Math.sin(Math.PI * k);
      // the slides swap places: the old one swings out and back, the new one comes forward
      css(a, `translateX(${sign * w * 0.55 * sw}px) translateZ(${-w * 0.6 * k}px) rotateY(${-sign * 45 * sw}deg)`);
      css(b, `translateX(${-sign * w * 0.55 * sw}px) translateZ(${-w * 0.6 * (1 - k)}px) rotateY(${sign * 45 * sw}deg)`);
      a.style.zIndex = k < 0.5 ? '2' : '1';
      b.style.zIndex = k < 0.5 ? '1' : '2';
    };
  },
  'x:doors': (c) => doorsLike(c, 1),
  'x:window': (c) => doorsLike(c, -1),
};

function doorsLike(c, sense) {
  // orient="vert" (PowerPoint "Vertical", the default in the UI): the slide splits down the middle into left/right leaves
  const vert = c.attrs.dir !== 'vert';
  const b = c.face(c.B);
  const h1 = vert ? c.face(c.A, 0, 0, c.W, c.H / 2) : c.face(c.A, 0, 0, c.W / 2, c.H);
  const h2 = vert ? c.face(c.A, 0, c.H / 2, c.W, c.H / 2) : c.face(c.A, c.W / 2, 0, c.W / 2, c.H);
  h1.style.backfaceVisibility = h2.style.backfaceVisibility = 'visible';
  return (t) => {
    const k = ease(t);
    css(b, `translateZ(${-px(c, c.W) * 0.4 * (1 - k)}px)`, 0.4 + 0.6 * k);
    if (vert) {
      css(h1, `rotateX(${-sense * 100 * k}deg)`, 1 - clamp((k - 0.6) / 0.4), 'top center');
      css(h2, `rotateX(${sense * 100 * k}deg)`, 1 - clamp((k - 0.6) / 0.4), 'bottom center');
    } else {
      css(h1, `rotateY(${sense * 100 * k}deg)`, 1 - clamp((k - 0.6) / 0.4), 'left center');
      css(h2, `rotateY(${-sense * 100 * k}deg)`, 1 - clamp((k - 0.6) / 0.4), 'right center');
    }
  };
}

// p15:prstTrans presets (PowerPoint 2013+ "Exciting" transitions); invX mirrors them
const PRESETS = {
  fallOver: (c) => {
    const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const k = easeIn(t);
      css(b, 'none', 0.5 + 0.5 * t);
      css(a, `rotateX(${88 * k}deg) rotateZ(${(inv ? 1 : -1) * 6 * k}deg)`, 1 - clamp((t - 0.85) / 0.15), 'bottom center');
    };
  },
  drape: (c) => {
    const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const k = ease(t);
      css(b, 'none');
      css(a, `perspective(800px) rotateY(${(inv ? -1 : 1) * 80 * k}deg) skewY(${(inv ? -1 : 1) * 8 * k}deg) scaleX(${1 - 0.6 * k})`, 1 - clamp((t - 0.7) / 0.3), inv ? 'right center' : 'left center');
    };
  },
  curtains: (c) => {
    const b = c.face(c.B);
    const l = c.face(c.A, 0, 0, c.W / 2, c.H), r = c.face(c.A, c.W / 2, 0, c.W / 2, c.H);
    return (t) => {
      const k = ease(t);
      css(b, `scale(${0.9 + 0.1 * k})`);
      css(l, `scaleX(${1 - 0.85 * k}) skewY(${6 * k}deg)`, 1 - clamp((t - 0.8) / 0.2), 'left center');
      css(r, `scaleX(${1 - 0.85 * k}) skewY(${-6 * k}deg)`, 1 - clamp((t - 0.8) / 0.2), 'right center');
    };
  },
  wind: (c) => {
    const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
    const s = inv ? -1 : 1, w = px(c, c.W);
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const k = easeIn(t);
      css(b, 'none', 0.3 + 0.7 * t);
      css(a, `translateX(${s * w * 1.3 * k}px) translateY(${-w * 0.1 * k}px) rotateZ(${s * 12 * k}deg) rotateY(${-s * 40 * k}deg)`, 1 - clamp((t - 0.6) / 0.4));
    };
  },
  prestige: (c) => {
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const k = ease(t);
      css(a, `rotateX(${-90 * clamp(k * 2)}deg)`, 1, 'top center');
      css(b, `rotateX(${90 * (1 - clamp(k * 2 - 1))}deg)`, clamp(k * 2 - 1) > 0 ? 1 : 0, 'bottom center');
    };
  },
  fracture: (c) => {
    // the old slide breaks into pieces that fall away
    const n = 7, m = 5, pw = c.W / n, ph = c.H / m;
    const pieces = [];
    for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) pieces.push({ i, j, d: c.random(), r: (c.random() - 0.5) * 1.2, vx: (c.random() - 0.5) * 0.6 });
    return (t) => {
      const g = clear(c);
      g.drawImage(c.B, 0, 0, c.W, c.H);
      for (const p of pieces) {
        const k = clamp((t - p.d * 0.4) / 0.6);
        const e = k * k;
        if (k >= 1) continue;
        g.save();
        g.globalAlpha = 1 - clamp((k - 0.7) / 0.3);
        g.translate(p.i * pw + pw / 2 + p.vx * c.W * e, p.j * ph + ph / 2 + e * c.H * 1.2);
        g.rotate(p.r * e * 3);
        g.drawImage(c.A, p.i * pw, p.j * ph, pw, ph, -pw / 2, -ph / 2, pw, ph);
        g.restore();
      }
    };
  },
  crush: (c) => (t) => {
    const g = clear(c), k = ease(t);
    drawT(g, c, c.B, { a: clamp(t * 1.5) });
    drawT(g, c, c.A, { sx: 1 - k, sy: 1 - k * 0.9, r: k * 1.5, a: 1 - clamp((t - 0.7) / 0.3) });
  },
  peelOff: (c) => peel(c, false),
  pageCurlSingle: (c) => peel(c, false),
  pageCurlDouble: (c) => peel(c, true),
  airplane: (c) => {
    const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
    const s = inv ? -1 : 1, w = px(c, c.W);
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const fold = clamp(t / 0.4), fly = easeIn(clamp((t - 0.4) / 0.6));
      css(b, 'none', 0.4 + 0.6 * t);
      css(a, `translateX(${s * w * 1.2 * fly}px) translateY(${-w * 0.5 * fly}px) rotateZ(${-s * 20 * fly}deg) scale(${1 - 0.6 * fold}) rotateX(${50 * fold}deg)`, 1 - clamp((t - 0.85) / 0.15));
    };
  },
  origami: (c) => {
    const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
    const s = inv ? -1 : 1, w = px(c, c.W);
    const b = c.face(c.B), a = c.face(c.A);
    return (t) => {
      const fold = clamp(t / 0.5), fly = easeIn(clamp((t - 0.5) / 0.5));
      css(b, 'none', 0.4 + 0.6 * t);
      css(a, `translateX(${-s * w * 1.1 * fly}px) rotateY(${s * 70 * fold}deg) scale(${1 - 0.5 * fold})`, 1 - clamp((t - 0.85) / 0.15), inv ? 'left center' : 'right center');
    };
  },
};

function peel(c, double) {
  const inv = c.attrs.invX === '1' || c.attrs.invX === 'true';
  const b = c.face(c.B);
  const parts = double
    ? [[c.face(c.A, 0, 0, c.W / 2, c.H), 'top left', 1], [c.face(c.A, c.W / 2, 0, c.W / 2, c.H), 'top right', -1]]
    : [[c.face(c.A), inv ? 'top left' : 'top right', inv ? 1 : -1]];
  for (const [el] of parts) el.style.backfaceVisibility = 'visible';
  return (t) => {
    const k = ease(t);
    css(b, 'none');
    for (const [el, origin, s] of parts) css(el, `rotate3d(1, ${s}, 0, ${s * 120 * k}deg)`, 1 - clamp((t - 0.75) / 0.25), origin);
  };
}
