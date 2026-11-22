// What the slideshow needs from a .pptx that the editor model loses on the way through x2t: media trim and fades,
// linked (online) videos, transition sounds, and the parts that hold every sound and video, so the player can make its
// own URLs for them.
//
// scanPresentationMedia(bytes) -> {slides: [{index, transitionSound, stopSound, media: [...]}], read(part)} | null
//   transition       {kind, attrs, dur}      the effect of the transition INTO this slide as PowerPoint wrote it, e.g.
//                                            {kind: 'p14:prism', attrs: {dir: 'u', isInverted: '1'}, dur: 2000}
//   transitionSound  {part, name, loop}      the sound of the transition INTO this slide (p:transition/p:sndAc/p:stSnd)
//   stopSound        true                    the transition stops the sound that is playing (p:sndAc/p:endSnd)
//   media            [{id, name, kind: 'video'|'audio', part | url, linked, box: {x, y, w, h} (EMU), trim: {start, end} (ms),
//                      fade: {in, out} (ms)}]
//   sounds           [{part, name}]          animation sounds (p:sndTgt), in timing order
//
// SPDX-License-Identifier: AGPL-3.0-or-later
import { openPackage } from '../x2t/prepare-package.mjs';

const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
const NS_P15 = 'http://schemas.microsoft.com/office/powerpoint/2012/main';
const NS_P159 = 'http://schemas.microsoft.com/office/powerpoint/2015/09/main';

function resolvePart(base, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = base.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

function relsPathOf(part) {
  const i = part.lastIndexOf('/');
  return part.slice(0, i) + '/_rels/' + part.slice(i + 1) + '.rels';
}

async function readRels(pkg, part, parse) {
  const path = relsPathOf(part);
  const map = new Map();
  if (!pkg.has(path)) return map;
  const doc = parse(await pkg.text(path));
  for (const r of doc.getElementsByTagName('Relationship')) {
    const external = r.getAttribute('TargetMode') === 'External';
    const target = r.getAttribute('Target') || '';
    map.set(r.getAttribute('Id'), { external, target: external ? target : resolvePart(part, target), type: r.getAttribute('Type') || '' });
  }
  return map;
}

const byLocal = (root, name) => Array.from(root.getElementsByTagName('*')).filter((e) => e.localName === name);
const firstLocal = (root, name) => byLocal(root, name)[0] || null;
const childLocal = (el, name) => (el ? Array.from(el.children).find((c) => c.localName === name) || null : null);
const relAttr = (el, name) => (el ? el.getAttributeNS(NS_R, name) || el.getAttribute('r:' + name) : null);
const num = (v) => (v == null || v === '' ? null : Number(v));

// a:videoFile / a:audioFile / a:wavAudioFile / a:quickTimeFile in nvPr
const MEDIA_TAGS = { videoFile: 'video', quickTimeFile: 'video', audioFile: 'audio', wavAudioFile: 'audio' };

function boxOf(pic) {
  const xfrm = firstLocal(pic, 'xfrm');
  const off = childLocal(xfrm, 'off');
  const ext = childLocal(xfrm, 'ext');
  if (!off || !ext) return null;
  return { x: num(off.getAttribute('x')), y: num(off.getAttribute('y')), w: num(ext.getAttribute('cx')), h: num(ext.getAttribute('cy')) };
}

async function scanSlide(pkg, part, index, parse) {
  const rels = await readRels(pkg, part, parse);
  const doc = parse(await pkg.text(part));
  const slide = { index, part, transition: null, transitionSound: null, stopSound: false, media: [], sounds: [] };

  // transition (may sit in mc:AlternateContent twice: the first one, mc:Choice, has the PowerPoint 2010+ effect; the
  // fallback, which x2t reads, is usually a plain fade)
  const tr = firstLocal(doc, 'transition');
  if (tr) {
    const fx = Array.from(tr.children).find((c) => !['sndAc', 'extLst'].includes(c.localName));
    if (fx) {
      const prefix = { [NS_P14]: 'p14', [NS_P15]: 'p15', [NS_P159]: 'p159' }[fx.namespaceURI] || 'p';
      const attrs = {};
      for (const a of Array.from(fx.attributes)) if (!a.name.startsWith('xmlns')) attrs[a.localName] = a.value;
      const dur = num(tr.getAttributeNS(NS_P14, 'dur') || tr.getAttribute('p14:dur'));
      slide.transition = { kind: prefix + ':' + fx.localName, attrs, dur };
    }
    const sndAc = childLocal(tr, 'sndAc');
    if (sndAc) {
      const st = childLocal(sndAc, 'stSnd');
      const snd = childLocal(st, 'snd');
      const rel = snd && rels.get(relAttr(snd, 'embed'));
      if (rel && !rel.external) slide.transitionSound = { part: rel.target, name: snd.getAttribute('name') || '', loop: st.getAttribute('loop') === '1' || st.getAttribute('loop') === 'true' };
      if (childLocal(sndAc, 'endSnd')) slide.stopSound = true;
    }
  }

  for (const pic of byLocal(doc, 'pic')) {
    const nvPr = firstLocal(pic, 'nvPr');
    if (!nvPr) continue;
    const tag = Array.from(nvPr.children).find((c) => MEDIA_TAGS[c.localName]);
    if (!tag) continue;
    const cNvPr = firstLocal(pic, 'cNvPr');
    const m = {
      id: cNvPr ? cNvPr.getAttribute('id') : null,
      name: cNvPr ? cNvPr.getAttribute('name') || '' : '',
      kind: MEDIA_TAGS[tag.localName],
      box: boxOf(pic),
      trim: null,
      fade: null,
      linked: false,
      part: null,
      url: null,
    };
    // p14:media (embedded copy, trim, fade) wins over the legacy link of a:videoFile
    const p14 = byLocal(nvPr, 'media')[0];
    const embedRel = p14 && rels.get(relAttr(p14, 'embed'));
    const linkRel = rels.get(relAttr(tag, 'link')) || rels.get(relAttr(tag, 'embed'));
    const rel = embedRel || linkRel;
    if (rel) {
      if (rel.external) { m.linked = true; m.url = rel.target; } else m.part = rel.target;
    }
    if (p14) {
      const trim = childLocal(p14, 'trim');
      if (trim) m.trim = { start: num(trim.getAttribute('st')) || 0, end: num(trim.getAttribute('end')) || 0 };
      const fade = childLocal(p14, 'fade');
      // p14:fade in/out (ms); end of trim = time cut from the end of the clip
      if (fade) m.fade = { in: num(fade.getAttribute('in') || fade.getAttribute('inDur')) || 0, out: num(fade.getAttribute('out') || fade.getAttribute('outDur')) || 0 };
    }
    slide.media.push(m);
  }

  // animation sounds: p:sndTgt inside the timing tree
  for (const t of byLocal(doc, 'sndTgt')) {
    const rel = rels.get(relAttr(t, 'embed'));
    if (rel && !rel.external) slide.sounds.push({ part: rel.target, name: t.getAttribute('name') || '' });
  }
  return slide;
}

/** Media facts of a presentation, or null when bytes are not a readable .pptx. */
export async function scanPresentationMedia(bytes) {
  const pkg = openPackage(bytes);
  if (!pkg || !pkg.has('ppt/presentation.xml')) return null;
  const parser = new DOMParser();
  const parse = (xml) => parser.parseFromString(xml, 'application/xml');
  const pres = parse(await pkg.text('ppt/presentation.xml'));
  const rels = await readRels(pkg, 'ppt/presentation.xml', parse);
  const slides = [];
  for (const id of byLocal(pres, 'sldId')) {
    const rel = rels.get(relAttr(id, 'id'));
    if (!rel || rel.external || !pkg.has(rel.target)) continue;
    try {
      slides.push(await scanSlide(pkg, rel.target, slides.length, parse));
    } catch {
      slides.push({ index: slides.length, part: rel.target, transitionSound: null, stopSound: false, media: [], sounds: [] });
    }
  }
  return { slides, read: (part) => pkg.read(part), has: (part) => pkg.has(part) };
}

const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', wmv: 'video/x-ms-wmv', avi: 'video/x-msvideo', mpg: 'video/mpeg', mpeg: 'video/mpeg', mkv: 'video/x-matroska', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', wma: 'audio/x-ms-wma', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', mid: 'audio/midi', midi: 'audio/midi', aif: 'audio/aiff', aiff: 'audio/aiff', au: 'audio/basic' };
export const mimeOfPart = (part) => MIME[String(part).split('.').pop().toLowerCase()] || 'application/octet-stream';

/** Online videos PowerPoint links (Insert > Online video): an embeddable player URL, or null. */
export function embeddableUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
  let id = null;
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.pathname.startsWith('/embed/') ? u.pathname.split('/')[2] : u.searchParams.get('v');
  } else if (host === 'youtu.be') id = u.pathname.slice(1);
  if (id && /^[\w-]{6,20}$/.test(id)) {
    const start = u.searchParams.get('start') || u.searchParams.get('t');
    return `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0${start ? '&start=' + parseInt(start, 10) : ''}`;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const v = u.pathname.match(/(\d{5,})/);
    if (v) return `https://player.vimeo.com/video/${v[1]}?autoplay=1`;
  }
  return null;
}
