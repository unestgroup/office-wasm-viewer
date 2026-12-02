# editor-overlay

Files the viewer adds to the editor build, laid out as they are published under `oo/` (see `tools/editor-overlay.cjs`,
used by `tools/serve.cjs` and `tools/pack.mjs`).

- `web-apps/apps/common/main/resources/img/header/icon-*.svg`: the document-type icon in the header of the full editor
  (desktop and edit modes). The CSS of web-apps points at them but the build does not ship them. Drawn for this
  project, AGPL-3.0-or-later like the rest of the repository.
