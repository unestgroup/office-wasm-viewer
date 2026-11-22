// Video and sound in the slideshow of the presentation editor.
//
// sdkjs (web build) runs the timing tree of a slide and, for media, only calls api.callMediaPlayerCommand(cmd, mediaData),
// which forwards to the native player of the desktop app and does nothing in a browser. This module takes that call
// over and plays the media with HTML <video>/<audio> elements laid over the slide:
//   - commands of the timing tree: playFrom(t), play, pause, resume, togglePause, stop (click to play, autoplay,
//     triggers, "play"/"pause"/"stop" animation effects)
//   - showMediaControl / hideMediaControl (pointer over a media shape): a control bar (play/pause, seek, time, mute)
//   - from the media timing node: volume, mute, loop (repeatCount="indefinite"), rewind (fill="remove"),
//     hide while not playing, full screen, play across N slides
//   - from the .pptx itself (lost by the editor model): trim, fade in/out, linked online videos (YouTube, Vimeo)
//   - sounds the editor does not play at all: animation sounds (p:sndTgt) and transition sounds (p:sndAc)
//
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mimeOfPart, embeddableUrl } from './pptx-media.mjs';

const TIME_NODE_STATE_ACTIVE = 1;
const FILL_REMOVE = 2; // sdkjs value of fill="remove" on the media node: rewind when done
const TEXT = {
  en: { unsupported: 'This video format cannot be played in the browser', linked: 'Linked media is not in the file', online: 'Online video (needs network)', play: 'Play', pause: 'Pause', mute: 'Mute' },
  vi: { unsupported: 'Trình duyệt không phát được định dạng video này', linked: 'Media liên kết không nằm trong tệp', online: 'Video trực tuyến (cần mạng)', play: 'Phát', pause: 'Tạm dừng', mute: 'Tắt tiếng' },
};

const CSS = `
.owv-media-layer{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:5}
.owv-media{position:absolute;pointer-events:auto;background:#000;display:none}
.owv-media video,.owv-media iframe{width:100%;height:100%;object-fit:fill;border:0;display:block}
.owv-media.audio{background:transparent;pointer-events:none}
.owv-media .owv-msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;color:#fff;font:14px sans-serif;padding:8px;background:rgba(0,0,0,.7)}
.owv-bar{position:absolute;pointer-events:auto;display:none;align-items:center;gap:8px;height:34px;padding:0 10px;box-sizing:border-box;background:rgba(32,32,32,.85);color:#fff;font:12px sans-serif;border-radius:4px;z-index:2}
.owv-bar button{all:unset;cursor:pointer;width:22px;height:22px;display:flex;align-items:center;justify-content:center}
.owv-bar svg{width:16px;height:16px;fill:#fff}
.owv-bar input[type=range]{flex:1;min-width:40px;accent-color:#fff;cursor:pointer}
.owv-bar .owv-time{min-width:78px;text-align:right;font-variant-numeric:tabular-nums}
`;
const ICON = {
  play: '<svg viewBox="0 0 16 16"><path d="M4 2l10 6-10 6z"/></svg>',
  pause: '<svg viewBox="0 0 16 16"><path d="M3 2h4v12H3zM9 2h4v12H9z"/></svg>',
  vol: '<svg viewBox="0 0 16 16"><path d="M2 6h3l4-3v10L5 10H2z M11 5c1.5 1.5 1.5 4.5 0 6l-.8-.8c1-1 1-3.4 0-4.4z"/></svg>',
  mute: '<svg viewBox="0 0 16 16"><path d="M2 6h3l4-3v10L5 10H2z M11 6l1 1 1-1 .8.8-1 1 1 1-.8.8-1-1-1 1-.8-.8 1-1-1-1z"/></svg>',
};
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
// p14:trim end is the time cut from the END of the clip, not a position: the clip stops at duration - end
const trimEnd = (p, dflt) => (p.trim.end && Number.isFinite(p.el.duration) && p.el.duration > 0 ? Math.max(0, p.el.duration - p.trim.end / 1000) : dflt);

export class SlideshowMedia {
  /**
   * @param {object} o
   * @param {Window} o.win     editor frame window
   * @param {object} o.api     sdkjs api of the presentation editor
   * @param {object|null} o.info  scanPresentationMedia() result
   * @param {(s: string) => void} [o.log]
   * @param {(e: string, d: any) => void} [o.emit]
   * @param {string} [o.lang]
   */
  constructor({ win, api, info, log = () => {}, emit = () => {}, lang = 'en' }) {
    this.win = win;
    this.api = api;
    this.info = info;
    this.log = log;
    this.emit = emit;
    this.t = TEXT[lang] || TEXT.en;
    this.players = new Map(); // drawing Id -> player
    this.urls = new Map(); // part -> blob URL
    this.sounds = new Set(); // playing one-shot sounds (animation / transition)
    this.transitionSound = null;
    this.layer = null;
    this.bar = null;
    this.barFor = null;
    this.slide = -1;
    this.restore = [];
  }

  install() {
    const { win, api } = this;
    const doc = win.document;
    win.__owvSlideshowMedia = this; // for tests (the editor frame is the viewer's own)
    const style = doc.createElement('style');
    style.textContent = CSS;
    doc.head.append(style);
    this.restore.push(() => style.remove());

    // 1. media commands of the timing tree and of the pointer
    const own = Object.prototype.hasOwnProperty.call(api, 'callMediaPlayerCommand');
    const before = api.callMediaPlayerCommand;
    api.callMediaPlayerCommand = (cmd, mediaData) => {
      api.mediaData = mediaData;
      try { this.command(cmd, mediaData); } catch (e) { this.log('media: ' + e.message); }
    };
    this.restore.push(() => { if (own) api.callMediaPlayerCommand = before; else delete api.callMediaPlayerCommand; });

    // 2. animation sounds: <p:audio> timing nodes whose target is a sound (p:sndTgt), not a shape. PowerPoint puts them in
    //    the p:subTnLst of the effect, which sdkjs keeps but never starts: play them when their effect becomes active.
    //    The hook sits on the base time node class (the top-most prototype owning setState), so it sees every node.
    const F = win.AscFormat;
    if (F && F.CAudio) {
      let proto = F.CAudio.prototype;
      for (let q = proto; q && q !== Object.prototype; q = Object.getPrototypeOf(q)) if (Object.prototype.hasOwnProperty.call(q, 'setState')) proto = q;
      const setState = proto.setState;
      const self = this;
      const played = new WeakMap(); // audio node -> time it was started (a node can be reached twice in one activation)
      const playNode = (n) => {
        const tgt = n && n.cMediaNode && n.cMediaNode.tgtEl;
        if (!tgt || !tgt.sndTgt) return;
        const now = Date.now();
        if (now - (played.get(n) || 0) < 200) return;
        played.set(n, now);
        self.playAnimationSound(tgt.sndTgt);
      };
      proto.setState = function (state) {
        const r = setState.apply(this, arguments);
        if (state !== TIME_NODE_STATE_ACTIVE) return r;
        try {
          if (!self.active()) return r;
          if (this instanceof F.CAudio) playNode(this);
          const sub = this.cTn && this.cTn.subTnLst && this.cTn.subTnLst.list;
          if (sub) for (const n of sub) if (n instanceof F.CAudio) playNode(n);
        } catch (e) { self.log('sound: ' + e.message); }
        return r;
      };
      this.restore.push(() => { proto.setState = setState; });
    }

    // 2b. a click while the last step of the slide only plays media (autoplay video, background music) goes to the next
    //     slide, as in PowerPoint; sdkjs would spend that click "seeking" the media call to its end
    const dm = this.manager();
    if (dm && typeof dm.OnNextSlideAnimPlayer === 'function') {
      const orig = dm.OnNextSlideAnimPlayer;
      const self = this;
      dm.OnNextSlideAnimPlayer = function () {
        try { if (self.onlyMediaRunning(this)) return false; } catch (e) { self.log('media: ' + e.message); }
        return orig.apply(this, arguments);
      };
      this.restore.push(() => { dm.OnNextSlideAnimPlayer = orig; });
    }

    // 3. slideshow life cycle
    const on = (name, fn) => {
      api.asc_registerCallback(name, fn);
      this.restore.push(() => { try { api.asc_unregisterCallback(name, fn); } catch { /* old api */ } });
    };
    on('asc_onDemonstrationSlideChanged', (n) => this.onSlide(n));
    on('asc_onEndDemonstration', () => this.onEnd());
    on('asc_onStartDemonstration', () => this.onStart());
    const resize = () => this.layout();
    win.addEventListener('resize', resize);
    this.restore.push(() => win.removeEventListener('resize', resize));
  }

  dispose() {
    this.onEnd();
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
    for (const f of this.restore.reverse()) { try { f(); } catch { /* frame gone */ } }
    this.restore = [];
  }

  // ---------- state ----------
  manager() { return this.api.WordControl && this.api.WordControl.DemonstrationManager; }
  active() { const dm = this.manager(); return !!(dm && dm.Mode); }

  /** The main sequence has no step left and what still runs in its last step are media calls only. */
  onlyMediaRunning(dm) {
    const player = dm.GetCurrentAnimPlayer && dm.GetCurrentAnimPlayer();
    const timing = player && player.slide && player.slide.timing;
    const main = timing && timing.getMainSequence && timing.getMainSequence();
    if (!main) return false;
    const kids = main.getChildrenTimeNodes();
    const last = kids[kids.length - 1];
    if (!last || last.isIdle() || last.isAtEnd()) return false;
    let media = false;
    const other = last.traverseTimeNodes((n) => {
      const a = n.getAttributesObject && n.getAttributesObject();
      if (!a || a.presetClass == null) return false; // not an effect node
      if (n.isMediaCallEffect()) { if (!n.isAtEnd()) media = true; return false; }
      return !n.isAtEnd(); // another effect still running or waiting: let sdkjs finish it
    });
    return media && !other;
  }

  ensureLayer() {
    const dm = this.manager();
    const host = dm && dm.DemonstrationDiv;
    if (!host) return null;
    if (this.layer && this.layer.parentNode === host) return this.layer;
    if (this.layer) this.layer.remove();
    const doc = this.win.document;
    if (this.win.getComputedStyle(host).position === 'static') host.style.position = 'relative';
    this.layer = doc.createElement('div');
    this.layer.className = 'owv-media-layer';
    host.append(this.layer);
    this.makeBar();
    return this.layer;
  }

  onStart() {
    this.ensureLayer();
    this.slide = -1;
  }

  onEnd() {
    for (const p of this.players.values()) this.destroyPlayer(p);
    this.players.clear();
    this.stopSounds(true);
    if (this.layer) this.layer.remove();
    this.layer = null;
    this.bar = null;
    this.barFor = null;
    this.slide = -1;
  }

  onSlide(n) {
    const prev = this.slide;
    this.slide = n;
    this.ensureLayer();
    // media that does not play across slides stops when its slide is left
    for (const [id, p] of this.players) {
      if (p.slide === n) continue;
      const across = p.numSld && p.numSld > 1 && n > p.slide && n < p.slide + p.numSld && p.kind === 'audio';
      if (across && !p.el.paused) continue;
      this.destroyPlayer(p);
      this.players.delete(id);
    }
    this.hideBar(true);
    // the transition into slide n: its sound, or "stop previous sound"
    const s = this.info && this.info.slides[n];
    if (s && n !== prev) {
      if (s.stopSound) this.stopSounds(true);
      if (s.transitionSound) this.playPart(s.transitionSound.part, { loop: s.transitionSound.loop, transition: true });
    }
    this.emit('slide', { index: n, count: this.api.getCountPages() });
  }

  // ---------- commands from sdkjs ----------
  command(cmd, md) {
    if (!cmd) return;
    if (cmd === 'hideMediaControl') return this.hideBar();
    if (!md || !md.isValid || !md.isValid()) return;
    const drawing = md.getDrawing();
    if (cmd === 'update') return this.layout();
    if (!this.active()) return; // editing / normal view: no player (the embedded viewer has no media selection)
    if (cmd === 'showMediaControl') return this.showBar(this.player(drawing, md));
    const p = this.player(drawing, md);
    if (!p) return;
    const m = /^playFrom\(([\d.]+)\)$/.exec(cmd);
    if (m) return this.play(p, Number(m[1]) * 1000);
    switch (cmd) {
      case 'play': return this.play(p, null);
      case 'resume': return this.play(p, null);
      case 'pause': return this.pause(p);
      case 'togglePause': return p.started && !p.el.paused ? this.pause(p) : this.play(p, null);
      case 'stop': return this.stop(p);
      default: this.log('media command not handled: ' + cmd);
    }
  }

  // ---------- players ----------
  slideOf(drawing) {
    const pres = this.api.WordControl.m_oLogicDocument;
    let d = drawing;
    while (d && d.group) d = d.group;
    const sl = d && d.parent;
    const i = pres.Slides.indexOf(sl);
    return i >= 0 ? i : this.slide;
  }

  /** The <p:video>/<p:audio> timing node of a media shape: volume, loop, rewind, hide when stopped, across slides. */
  nodeOf(drawing, slideIndex) {
    const F = this.win.AscFormat;
    const sl = this.api.WordControl.m_oLogicDocument.Slides[slideIndex];
    const seen = new Set();
    let found = null;
    const walk = (n) => {
      if (found || !n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if ((n instanceof F.CVideo || n instanceof F.CAudio) && n.cMediaNode) {
        const t = n.cMediaNode.tgtEl;
        if (t && t.spTgt && String(t.spTgt.spid) === String(drawing.Id)) { found = n; return; }
      }
      let ch = [];
      try { ch = n.getChildren ? n.getChildren() : []; } catch { /* leaf */ }
      for (const c of ch || []) walk(c);
    };
    walk(sl && sl.timing);
    return found;
  }

  /** pptx facts (trim, fade, part) for a drawing: same slide, same box. */
  factsOf(drawing, slideIndex) {
    const s = this.info && this.info.slides[slideIndex];
    if (!s) return null;
    const x = drawing.x * 36000, y = drawing.y * 36000, w = drawing.extX * 36000, h = drawing.extY * 36000;
    const tol = 36000; // 1 mm
    const hit = s.media.filter((m) => m.box && Math.abs(m.box.x - x) < tol && Math.abs(m.box.y - y) < tol && Math.abs(m.box.w - w) < tol && Math.abs(m.box.h - h) < tol);
    if (hit.length) return hit[0];
    const media = s.media;
    return media.length === 1 ? media[0] : null;
  }

  async urlOfPart(part) {
    if (this.urls.has(part)) return this.urls.get(part);
    const bytes = await this.info.read(part);
    const url = URL.createObjectURL(new Blob([bytes], { type: mimeOfPart(part) }));
    this.urls.set(part, url);
    return url;
  }

  player(drawing, md) {
    if (this.players.has(drawing.Id)) return this.players.get(drawing.Id);
    const layer = this.ensureLayer();
    if (!layer) return null;
    const slide = this.slideOf(drawing);
    const node = this.nodeOf(drawing, slide);
    const mn = node && node.cMediaNode;
    const facts = this.factsOf(drawing, slide);
    const kind = md.isVideo() ? 'video' : 'audio';
    const doc = this.win.document;
    const wrap = doc.createElement('div');
    wrap.className = 'owv-media ' + kind;
    const el = doc.createElement(kind === 'video' ? 'video' : 'audio');
    el.preload = 'auto';
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    wrap.append(el);
    layer.append(wrap);
    const vol = mn && mn.vol != null ? Math.max(0, Math.min(1, mn.vol / 100000)) : 1;
    const p = {
      id: drawing.Id, drawing, slide, kind, wrap, el, facts,
      vol, mute: !!(md.isMute && md.isMute()) || !!(mn && mn.mute),
      loop: !!(mn && mn.cTn && mn.cTn.repeatCount === 'indefinite'),
      rewind: !!(mn && mn.cTn && mn.cTn.fill === FILL_REMOVE),
      hideStopped: !!(mn && mn.showWhenStopped === false),
      numSld: mn && mn.numSld ? mn.numSld : null,
      full: !!(node && node.fullScrn) || !!(md.isFullScreen && md.isFullScreen()),
      trim: facts && facts.trim ? facts.trim : { start: 0, end: 0 },
      fade: facts && facts.fade ? facts.fade : null,
      started: false, ready: null, frame: null, msg: null,
    };
    el.volume = p.vol;
    el.muted = p.mute;
    if (kind === 'video') {
      el.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); this.command('togglePause', md); });
      el.addEventListener('mousemove', () => this.showBar(p));
      wrap.addEventListener('mousedown', (e) => e.stopPropagation());
      wrap.addEventListener('mouseup', (e) => e.stopPropagation());
    }
    el.addEventListener('timeupdate', () => this.onTime(p));
    el.addEventListener('ended', () => this.onEnded(p));
    el.addEventListener('play', () => this.updateBar());
    el.addEventListener('pause', () => this.updateBar());
    el.addEventListener('error', () => this.fail(p, this.t.unsupported));
    p.ready = this.load(p);
    this.players.set(drawing.Id, p);
    this.place(p);
    return p;
  }

  async load(p) {
    const f = p.facts;
    if (f && f.linked) {
      const embed = embeddableUrl(f.url);
      if (embed && p.kind === 'video') {
        p.frame = embed;
        return false;
      }
      this.fail(p, this.t.linked);
      return false;
    }
    let url = null;
    if (f && f.part && this.info.has(f.part)) url = await this.urlOfPart(f.part);
    if (!url) {
      this.fail(p, this.t.linked);
      return false;
    }
    p.el.src = url;
    if (p.kind === 'video' && p.el.canPlayType && !p.el.canPlayType(mimeOfPart(f.part)) && !/mp4|webm|ogg|quicktime/.test(mimeOfPart(f.part))) {
      this.fail(p, this.t.unsupported);
      return false;
    }
    return true;
  }

  fail(p, text) {
    if (p.msg) return;
    this.log(`media ${p.facts ? p.facts.part || p.facts.url : p.id}: ${text}`);
    if (p.kind !== 'video') return;
    p.msg = this.win.document.createElement('div');
    p.msg.className = 'owv-msg';
    p.msg.textContent = text;
    p.wrap.append(p.msg);
    p.el.style.display = 'none';
  }

  async play(p, fromMs) {
    if (!(await p.ready) && !p.frame && !p.msg) return;
    if (p.msg) { p.wrap.style.display = 'block'; this.place(p); return; }
    if (p.frame) {
      // online video: an embedded player (needs the network); it has its own controls
      if (!p.wrap.querySelector('iframe')) {
        const f = this.win.document.createElement('iframe');
        f.src = p.frame;
        f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
        f.referrerPolicy = 'strict-origin-when-cross-origin';
        f.setAttribute('credentialless', ''); // the multi-threaded build runs under COEP require-corp: no CORP header needed then
        p.el.replaceWith(f);
      }
      p.wrap.style.display = 'block';
      p.started = true;
      this.place(p);
      return;
    }
    const start = (p.trim.start || 0) / 1000;
    if (fromMs != null) p.el.currentTime = start + fromMs / 1000;
    else if (!p.started || p.el.ended) p.el.currentTime = start;
    p.started = true;
    if (p.kind === 'video') { p.wrap.style.display = 'block'; this.place(p); }
    this.applyFade(p);
    try {
      await p.el.play();
    } catch (e) {
      if (e && e.name === 'NotAllowedError') {
        // autoplay blocked (no user gesture yet): play muted video, or wait for the next click for sound
        this.log('media: autoplay blocked by the browser, ' + (p.kind === 'video' ? 'playing muted' : 'waiting for a click'));
        if (p.kind === 'video') { p.el.muted = true; p.el.play().catch(() => {}); } else this.retryOnGesture(() => p.el.play());
      } else if (e && e.name !== 'AbortError') this.fail(p, this.t.unsupported);
    }
    this.updateBar();
  }

  pause(p) {
    if (p.frame) return;
    p.el.pause();
  }

  stop(p) {
    if (p.frame) { p.wrap.style.display = 'none'; const f = p.wrap.querySelector('iframe'); if (f) f.src = 'about:blank'; return; }
    p.el.pause();
    p.started = false;
    try { p.el.currentTime = (p.trim.start || 0) / 1000; } catch { /* not loaded */ }
    p.wrap.style.display = 'none'; // the editor draws the poster frame again
  }

  onTime(p) {
    const end = trimEnd(p, 0);
    if (end && p.el.currentTime >= end - 0.03) this.onEnded(p);
    else this.applyFade(p);
    if (this.barFor === p) this.updateBar();
  }

  onEnded(p) {
    if (p.loop) {
      p.el.currentTime = (p.trim.start || 0) / 1000;
      p.el.play().catch(() => {});
      return;
    }
    p.el.pause();
    if (p.rewind || p.hideStopped || p.full) {
      p.started = false;
      try { p.el.currentTime = (p.trim.start || 0) / 1000; } catch { /* ignore */ }
      p.wrap.style.display = 'none';
    }
    this.updateBar();
  }

  applyFade(p) {
    if (!p.fade || (!p.fade.in && !p.fade.out)) return;
    const start = (p.trim.start || 0) / 1000;
    const end = trimEnd(p, p.el.duration || Infinity);
    const t = p.el.currentTime;
    let k = 1;
    if (p.fade.in) k = Math.min(k, (t - start) / (p.fade.in / 1000));
    if (p.fade.out && Number.isFinite(end)) k = Math.min(k, (end - t) / (p.fade.out / 1000));
    p.el.volume = Math.max(0, Math.min(1, k)) * p.vol;
  }

  destroyPlayer(p) {
    try { p.el.pause(); } catch { /* ignore */ }
    p.el.removeAttribute('src');
    try { p.el.load(); } catch { /* ignore */ }
    p.wrap.remove();
    if (this.barFor === p) this.hideBar(true);
  }

  /** Box of a drawing in CSS pixels of the demonstration div. */
  rectOf(p) {
    const dm = this.manager();
    if (!dm || !dm.Transition || !dm.Transition.Rect) return null;
    const dpr = (this.win.AscCommon && this.win.AscCommon.AscBrowser && this.win.AscCommon.AscBrowser.retinaPixelRatio) || 1;
    const R = dm.Transition.Rect;
    const pres = this.api.WordControl.m_oLogicDocument;
    const W = pres.GetWidthMM(), H = pres.GetHeightMM();
    const sx = R.w / dpr / W, sy = R.h / dpr / H;
    const ox = R.x / dpr, oy = R.y / dpr;
    if (p.full) return { x: ox, y: oy, w: R.w / dpr, h: R.h / dpr, rot: 0, fh: false, fv: false };
    const d = p.drawing;
    let x = d.x, y = d.y;
    if (d.transform && typeof d.transform.TransformPointX === 'function') {
      // the shape's own transform (groups): centre of the box in slide coordinates
      const cx = d.transform.TransformPointX(d.extX / 2, d.extY / 2), cy = d.transform.TransformPointY(d.extX / 2, d.extY / 2);
      x = cx - d.extX / 2; y = cy - d.extY / 2;
    }
    return {
      x: ox + x * sx, y: oy + y * sy, w: d.extX * sx, h: d.extY * sy,
      rot: d.getFullRotate ? d.getFullRotate() : 0, fh: d.getFullFlipH ? d.getFullFlipH() : false, fv: d.getFullFlipV ? d.getFullFlipV() : false,
    };
  }

  place(p) {
    const r = this.rectOf(p);
    if (!r) return;
    const s = p.wrap.style;
    s.left = r.x + 'px'; s.top = r.y + 'px'; s.width = r.w + 'px'; s.height = r.h + 'px';
    const tf = [];
    if (r.rot) tf.push(`rotate(${r.rot}rad)`);
    if (r.fh || r.fv) tf.push(`scale(${r.fh ? -1 : 1},${r.fv ? -1 : 1})`);
    s.transform = tf.join(' ');
    p.rect = r;
  }

  layout() {
    for (const p of this.players.values()) this.place(p);
    if (this.barFor) this.placeBar(this.barFor);
  }

  // ---------- control bar ----------
  makeBar() {
    const doc = this.win.document;
    const bar = doc.createElement('div');
    bar.className = 'owv-bar';
    bar.innerHTML = `<button class="owv-pp" title="${this.t.play}">${ICON.play}</button><input class="owv-seek" type="range" min="0" max="1000" value="0"><span class="owv-time">0:00 / 0:00</span><button class="owv-mute" title="${this.t.mute}">${ICON.vol}</button>`;
    for (const ev of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'wheel', 'keydown']) bar.addEventListener(ev, (e) => e.stopPropagation());
    bar.querySelector('.owv-pp').addEventListener('click', () => { const p = this.barFor; if (p) (p.started && !p.el.paused ? this.pause(p) : this.play(p, null)); });
    bar.querySelector('.owv-mute').addEventListener('click', () => { const p = this.barFor; if (p) { p.el.muted = !p.el.muted; this.updateBar(); } });
    bar.querySelector('.owv-seek').addEventListener('input', (e) => {
      const p = this.barFor;
      if (!p || !p.el.duration) return;
      const start = (p.trim.start || 0) / 1000, end = trimEnd(p, p.el.duration);
      if (!p.started) { this.play(p, null); }
      p.el.currentTime = start + (end - start) * Number(e.target.value) / 1000;
    });
    bar.addEventListener('mouseenter', () => { this.barHover = true; });
    bar.addEventListener('mouseleave', () => { this.barHover = false; this.hideBar(); });
    this.layer.append(bar);
    this.bar = bar;
  }

  showBar(p) {
    if (!p || !this.bar || p.frame) return;
    clearTimeout(this.barTimer);
    this.barFor = p;
    this.bar.style.display = 'flex';
    this.placeBar(p);
    this.updateBar();
  }

  hideBar(now) {
    clearTimeout(this.barTimer);
    if (!this.bar) return;
    const hide = () => { if (!this.barHover || now) { this.bar.style.display = 'none'; this.barFor = null; } };
    if (now) hide(); else this.barTimer = setTimeout(hide, 1500);
  }

  placeBar(p) {
    const r = p.rect || this.rectOf(p);
    if (!r || !this.bar) return;
    const w = Math.max(220, Math.min(r.w, 520));
    const s = this.bar.style;
    s.width = w + 'px';
    s.left = Math.round(r.x + r.w / 2 - w / 2) + 'px';
    // below the media frame like PowerPoint; inside it at the bottom when there is no room
    const layerH = this.layer ? this.layer.clientHeight : 0;
    const below = r.y + r.h + 6;
    s.top = Math.round(below + 34 <= layerH ? below : r.y + r.h - 40) + 'px';
  }

  updateBar() {
    const p = this.barFor;
    if (!p || !this.bar) return;
    const playing = p.started && !p.el.paused;
    const pp = this.bar.querySelector('.owv-pp');
    pp.innerHTML = playing ? ICON.pause : ICON.play;
    pp.title = playing ? this.t.pause : this.t.play;
    this.bar.querySelector('.owv-mute').innerHTML = p.el.muted ? ICON.mute : ICON.vol;
    const start = (p.trim.start || 0) / 1000;
    const end = trimEnd(p, p.el.duration || 0);
    const t = Math.max(0, (p.el.currentTime || start) - start);
    const len = Math.max(0, end - start);
    this.bar.querySelector('.owv-time').textContent = fmt(t) + ' / ' + fmt(len);
    this.bar.querySelector('.owv-seek').value = len ? String(Math.round(1000 * t / len)) : '0';
  }

  // ---------- sounds ----------
  async playPart(part, { loop = false, transition = false } = {}) {
    if (!this.info || !this.info.has(part)) return;
    const a = new this.win.Audio(await this.urlOfPart(part));
    a.loop = loop;
    this.sounds.add(a);
    if (transition) {
      if (this.transitionSound) { this.transitionSound.pause(); this.sounds.delete(this.transitionSound); }
      this.transitionSound = a;
    }
    a.addEventListener('ended', () => this.sounds.delete(a));
    a.play().catch((e) => {
      if (e && e.name === 'NotAllowedError') this.retryOnGesture(() => a.play());
    });
  }

  /** The sound of an animation effect: same slide, same name (the editor keeps the name, not the package part). */
  playAnimationSound(sndTgt) {
    const s = this.info && this.info.slides[this.slide];
    if (!s) return;
    const name = sndTgt.name || '';
    const hit = s.sounds.find((x) => x.name === name) || (s.sounds.length === 1 ? s.sounds[0] : null);
    if (hit) this.playPart(hit.part);
    else this.log('animation sound not found: ' + name);
  }

  stopSounds(all) {
    for (const a of this.sounds) { try { a.pause(); } catch { /* ignore */ } }
    this.sounds.clear();
    this.transitionSound = null;
    if (all) {
      for (const p of this.players.values()) if (p.kind === 'audio' && p.slide !== this.slide) this.pause(p);
    }
  }

  retryOnGesture(fn) {
    const doc = this.win.document;
    const go = () => { doc.removeEventListener('pointerdown', go, true); doc.removeEventListener('keydown', go, true); fn().catch?.(() => {}); };
    doc.addEventListener('pointerdown', go, true);
    doc.addEventListener('keydown', go, true);
  }
}
