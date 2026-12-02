'use strict';
// What the viewer changes in, or adds to, the editor build (CryptPad build of sdkjs + web-apps) as it is served. Used by
// tools/serve.cjs (served from source) and tools/pack.mjs (packed site), so both serve the same editor.
//
// Pages (fixEditorPage):
// - `<script src="@@SRC_ROOT@@/...?__inline=true">` lines: the upstream build inlines those helpers, this build neither
//   inlines nor ships them, so every page load got 404s. Dropped (the files never loaded).
// - The service worker registration of web-apps: on Document Server the worker sits at /<version>/ and names its cache
//   after that folder. Here it would sit at /oo/, its cache would never change name and a browser would keep the
//   sdkjs/web-apps of an older viewer after an upgrade. The build does not ship it there either (404 on every load).
//   Registration is switched off; HTTP caching does the job (see docs/packaging.md).
// Files (overlayFiles):
// - oo/themes.json: the list of custom UI themes web-apps loads at start (Document Server maps /themes.json to
//   resources/themes/themes.json, an empty list); without it a 404 and a console warning on every load.
// - editor-overlay/: files the build lacks, laid out as under oo/ (the document-type icons of the header).

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OVERLAY_DIR = path.join(ROOT, 'editor-overlay');

/** An editor page, relative to the site root: `oo/web-apps/apps/<app>/<embed|main|forms|...>/<page>.html`. */
const EDITOR_PAGE = /^\/?oo\/web-apps\/apps\/[^/]+\/[^/]+\/[^/]+\.html$/;

/** The page as the viewer serves it, or null when nothing changes. */
function fixEditorPage(html) {
  let out = html;
  if (out.includes('@@SRC_ROOT@@')) out = out.split('\n').filter((line) => !line.includes('@@SRC_ROOT@@')).join('\n');
  out = out.replace(/(["'])serviceWorker\1\s*in\s*navigator/g, 'false');
  return out === html ? null : out;
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.name !== 'README.md') out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** Files added to the editor: {published path (relative to the site root): source file}. */
function overlayFiles(editorDir) {
  const out = { 'oo/themes.json': path.join(editorDir, 'web-apps', 'apps', 'common', 'main', 'resources', 'themes', 'themes.json') };
  for (const rel of walk(OVERLAY_DIR)) out['oo/' + rel] = path.join(OVERLAY_DIR, rel);
  return out;
}

module.exports = { EDITOR_PAGE, fixEditorPage, overlayFiles };
