// Volledig-scherm lezer voor één nummer (of een afspeellijst).
//
// Bladeren: tik rechts/links, veeg, pedaal (toetsen), of gewoon scrollen.
// Midden tikken toont/verbergt de knoppen. Dubbeltik = krabbels (ingezoomd: uitzoomen).
// Knijpen = zoomen.

import { db } from "./db.js";
import { loadPdf, renderPage, pageAspect, findContentBox } from "./pdf.js";
import { getSong, saveSong, saveSongQuiet, markOpened, rotatePages } from "./library.js";
import { editPages, pagesOpen } from "./pages.js";
import { getSetlist } from "./setlists.js";
import { settings, setSetting } from "./settings.js";
import { loadInk, saveInk, drawInk, hitTest, strokeBounds, isHairpin, hairpinLength, hairpinEnd, setHairpinLength, STAMP_GROUPS, STAMP_SIZES, COLORS, YELLOW, loadMusicFont } from "./ink.js";
import { Metronome, tempoName } from "./metronome.js";
import { $, h, fill, toast, dialog, promptDlg, confirmDlg, menu, fmtTime } from "./ui.js";
import { icon } from "./icons.js";
import { parseYouTube, YouTubePlayer, pickYouTube } from "./youtube.js";

const root = () => $("#viewer");
const S = () => settings();

const st = {
  open: false,
  song: null,
  doc: null,
  pages: 0,
  page: 1,
  half: false, // halve-pagina-stand (onderste helft huidige + bovenste helft volgende)
  boxes: new Map(), // pagina -> inhoudsvak (bijsnijden)
  aspects: new Map(),
  ink: new Map(), // pagina -> items
  cache: new Map(), // sleutel -> {canvas, box}
  token: 0,
  list: null, // afspeellijst
  listIndex: 0,
  tool: null, // null | "pen" | "marker" | "eraser" | "text" | "link"
  stamp: null,
  selected: null, // geselecteerd teken {page, item}
  undo: [],
  returnPage: 0,
  quickBack: null, // via de sneltoets hierheen: {id, page, listId, index, title} om terug te gaan
  prevMode: null, // weergave vóór de snelknop Scroll
  metro: new Metronome(),
  wake: null,
  audioUrl: null,
  src: "file", // meespelen: "file" (opname) of "yt" (YouTube)
  yt: null,
  loopA: null,
  loopB: null,
  playalong: false, // meespeelbalk onderin open
  penSeen: false,
};

// ---------- openen / sluiten ----------

export async function openSong(songId, opts = {}) {
  const song = await getSong(songId);
  if (!song) return toast("Nummer niet gevonden");
  const blob = await db.get("files", songId);
  if (!blob) return toast("PDF ontbreekt");

  if (!st.open) {
    st.open = true;
    buildDom();
    loadMusicFont().then(() => st.open && document.querySelectorAll("#v-pages .v-page").forEach(drawPageInk));
    root().hidden = false;
    document.body.classList.add("viewing");
    history.pushState({ viewer: true }, "");
    if (S().fullscreen) enterFullscreen();
    if (S().keepAwake) requestWake();
    showChrome(true, 2500);
  }

  if (opts.setlistId) {
    st.list = await getSetlist(opts.setlistId);
    // Getoonde volgorde (bijv. op kennis) i.p.v. de eigen volgorde van de lijst.
    if (st.list && opts.order) st.list = { ...st.list, songIds: [...opts.order] };
    st.listIndex = opts.index || 0;
  } else if (!opts.keepList) {
    st.list = null;
  }

  flushGeo();
  if (st.doc) st.doc.destroy();
  st.song = song;
  st.doc = await loadPdf(blob);
  st.pages = st.doc.numPages;
  st.page = Math.min(Math.max(1, opts.page || 1), st.pages);
  st.half = false;
  cam.x = cam.y = 0;
  cam.z = 1;
  st.selected = null;
  st.boxes.clear();
  st.aspects.clear();
  clearCache();
  loadGeo();
  st.ink.clear();
  st.undo = [];
  st.returnPage = 0;
  $("#v-return").hidden = true;
  st.quickBack = opts.quickBack || null;
  updateQuickBack();
  st.metro.setBpm(song.bpm || 100);
  if (song.beats) st.metro.beats = song.beats;
  setTool(null);
  closePanels();
  setupAudio();
  markOpened(songId);
  updateChrome();
  await render();
}

export function closeViewer(fromPop = false) {
  if (!st.open) return;
  st.open = false;
  clearTimeout(chromeTimer);
  st.metro.stop();
  const a = $("#v-audio-el");
  if (a) a.pause();
  if (st.audioUrl) URL.revokeObjectURL(st.audioUrl);
  st.audioUrl = null;
  clearInterval(audioTimer);
  if (st.yt) st.yt.destroy();
  st.yt = null;
  st.playalong = false;
  flushGeo();
  if (st.doc) st.doc.destroy();
  st.doc = null;
  clearCache();
  root().hidden = true;
  root().innerHTML = "";
  document.body.classList.remove("viewing");
  releaseWake();
  if (!fromPop) history.back();
  document.dispatchEvent(new CustomEvent("library"));
  document.dispatchEvent(new CustomEvent("viewer-closed"));
}

window.addEventListener("popstate", () => {
  // Terug vanuit "Pagina's bewerken" sluit alleen dat scherm.
  if (st.open && !pagesOpen()) closeViewer(true);
});

// Android toont bij elke aanvraag voor volledig scherm een uitleg-overlay. Daarom:
// niet aanvragen als de app al volledig scherm draait, en maar één keer per
// sessie (bij sluiten van een nummer blijft het scherm volledig).
const appIsFullscreen = () => matchMedia("(display-mode: fullscreen)").matches || !!document.fullscreenElement;
function enterFullscreen() {
  const el = document.documentElement;
  if (el.requestFullscreen && !appIsFullscreen()) el.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
}

async function requestWake() {
  try {
    if ("wakeLock" in navigator) st.wake = await navigator.wakeLock.request("screen");
  } catch (e) {}
}
function releaseWake() {
  try {
    st.wake && st.wake.release();
  } catch (e) {}
  st.wake = null;
}
document.addEventListener("visibilitychange", () => {
  if (st.open && document.visibilityState === "visible" && S().keepAwake) requestWake();
});

// ---------- opbouw ----------

function btn(ic, label, onclick, cls = "") {
  return h("button", { type: "button", class: "vbtn " + cls, title: label, "aria-label": label, onclick, html: icon(ic) + `<span>${label}</span>` });
}

function buildDom() {
  const r = root();
  r.innerHTML = "";
  // De "camera": alle pagina's staan in #v-cam; zoomen en schuiven is één
  // transform op dat element. Er wordt nooit native gescrold, dus niets verspringt.
  const stage = h("div", { class: "v-stage", id: "v-stage" }, h("div", { class: "v-cam", id: "v-cam" }, h("div", { class: "v-pages", id: "v-pages" })));
  const flash = h("div", { class: "v-flash", id: "v-flash" });

  const top = h(
    "div",
    { class: "v-top", id: "v-top" },
    h("button", { type: "button", class: "vbtn back", "aria-label": "Terug", onclick: () => closeViewer(), html: icon("back") }),
    h("div", { class: "v-title" }, h("div", { class: "t1", id: "v-t1" }), h("div", { class: "t2", id: "v-t2" })),
    h(
      "div",
      { class: "v-actions" },
      btn("bolt", "Sneltoets", () => openQuick(), "v-quickbtn"),
      btn("bookmark", "Bladwijzer", () => togglePanel("marks")),
      btn("pen", "Krabbels", () => (st.tool ? setTool(null) : setTool("pen"))),
      btn("metronome", "Tempo", () => togglePanel("metro")),
      btn("audio", "Meespelen", () => toggleAudio(), "v-audio-btn"),
      btn("scroll", "Scroll", () => toggleScrollMode(), "v-scrollbtn"),
      btn("grid", "Pagina's", () => editPagesView(), "v-pagesbtn"),
      btn("more", "Meer", () => togglePanel("more"))
    )
  );

  const bottom = h(
    "div",
    { class: "v-bottom", id: "v-bottom" },
    h("button", { type: "button", class: "vbtn", id: "v-prevsong", "aria-label": "Vorig nummer", onclick: () => gotoSong(-1), html: icon("prevSong") }),
    h("input", { type: "range", id: "v-slider", min: 1, max: 1, value: 1, oninput: (e) => goto(+e.target.value) }),
    // Paginateller = ook de weg naar "Pagina's" (overzicht: volgorde, draaien, toevoegen, verwijderen).
    h("button", { type: "button", class: "v-count", id: "v-count", title: "Pagina's bewerken", "aria-label": "Pagina's bewerken", onclick: () => editPagesView(), html: icon("grid") + '<span id="v-countn"></span>' }),
    h("button", { type: "button", class: "vbtn", id: "v-nextsong", "aria-label": "Volgend nummer", onclick: () => gotoSong(1), html: icon("nextSong") })
  );

  const tools = h("div", { class: "v-tools", id: "v-tools", hidden: true });
  const panel = h("div", { class: "v-panel", id: "v-panel", hidden: true });
  const ret = h("button", { type: "button", class: "v-return", id: "v-return", hidden: true, onclick: () => jumpBack(), html: icon("undo") + "<span>Terug</span>" });
  const scrollPill = h("div", { class: "v-scrollpill", id: "v-scrollpill", hidden: true });
  const quickBack = h("button", { type: "button", class: "v-return v-quickback", id: "v-quickback", hidden: true, onclick: () => quickReturn() });

  const ytBox = h("div", { class: "v-yt-box", id: "v-yt-box" }, h("div", { class: "vy-wrap", id: "v-yt-wrap" }, h("div", { id: "v-yt-frame" })));
  ytBox.prepend(ytGrip(ytBox));
  // Lipje aan de rand: video weer tonen als hij is weggeklapt.
  const ytTab = h("button", { type: "button", class: "v-yt-tab", id: "v-yt-tab", hidden: true, "aria-label": "Video tonen", title: "Video tonen", onclick: () => setYtHidden(false), html: icon("video") + icon("right", "ic vy-chev") });
  const mini = h("div", { class: "v-mini", id: "v-mini", hidden: true });
  const badge = h("div", { class: "v-badge", id: "v-badge", role: "status" });
  attachBadge(badge);
  // Bladeren tijdens krabbelen: vaste pijlen links en rechts (vegen tekent dan).
  const drawNav = [
    h("button", { type: "button", class: "v-drawnav left", "aria-label": "Vorige pagina", onclick: () => prev(), html: icon("left") }),
    h("button", { type: "button", class: "v-drawnav right", "aria-label": "Volgende pagina", onclick: () => next(), html: icon("right") }),
  ];
  r.append(stage, flash, badge, top, bottom, mini, tools, ...drawNav, panel, ytBox, ytTab, ret, quickBack, scrollPill, h("audio", { id: "v-audio-el", preload: "auto" }));
  watchBars();
  attachGestures(stage);
  let lastW = 0;
  let lastH = 0;
  let settleTimer = 0;
  const changed = () => stage.clientWidth !== lastW || stage.clientHeight !== lastH;
  const apply = () => {
    lastW = stage.clientWidth;
    lastH = stage.clientHeight;
    debounceRender();
  };
  // Pas als het toetsenbord echt weg is kijken of het formaat blijvend anders is.
  // Meestal is het weer precies als vóór het typen: dan niets opnieuw opbouwen.
  const settle = () => {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (!st.open) return;
      if (keyboardLikely()) return settle();
      if (changed()) apply();
    }, 700);
  };
  new ResizeObserver(() => {
    if (!st.open || !changed()) return;
    // Schermtoetsenbord open/dicht (alleen de hoogte verandert, tijdens of net na
    // het typen): niet opnieuw opbouwen, anders flikkert en verspringt de pagina.
    if (stage.clientWidth === lastW && keyboardLikely()) return settle();
    apply();
  }).observe(stage);
}

// Er staat een tekstveld open (dus waarschijnlijk ook het schermtoetsenbord).
function typing() {
  const a = document.activeElement;
  return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable);
}

// Het toetsenbord schuift pas na het sluiten van de pop-up weg: tot ~1,5 s na
// het verlaten van een tekstveld rekenen we een hoogteverandering nog daartoe.
let typedAt = 0;
document.addEventListener("focusout", (e) => {
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) typedAt = performance.now();
});
const keyboardLikely = () => typing() || performance.now() - typedAt < 1500;

let renderTimer = 0;
function debounceRender() {
  clearTimeout(renderTimer);
  // Formaat veranderd (draaien, venster): in scrollstand op dezelfde plek blijven.
  renderTimer = setTimeout(() => render(false, true), 120);
}

// ---------- camera (zoom + schuiven) ----------

const cam = { x: 0, y: 0, z: 1 };
const MAX_ZOOM = 5;
let camRaf = 0;
let camAnim = 0;
let camTarget = null;

function stageSize() {
  const s = $("#v-stage");
  if (!s) return { W: 0, H: 0 }; // lezer al gesloten
  return { W: s.clientWidth, H: s.clientHeight };
}

function contentSize() {
  const c = $("#v-pages");
  return { w: c.offsetWidth, h: c.offsetHeight };
}

// Houd de inhoud in beeld: kleiner dan het scherm = centreren, groter = niet voorbij de rand.
function clampCam(c = cam) {
  const { W, H } = stageSize();
  const { w, h: ch } = contentSize();
  const sw = w * c.z;
  const sh = ch * c.z;
  c.x = sw <= W ? (W - sw) / 2 : Math.min(0, Math.max(W - sw, c.x));
  c.y = sh <= H ? (H - sh) / 2 : Math.min(0, Math.max(H - sh, c.y));
  return c;
}

function applyCam() {
  if (camRaf) return;
  camRaf = requestAnimationFrame(() => {
    camRaf = 0;
    const el = $("#v-cam");
    if (el) el.style.transform = `translate3d(${cam.x}px, ${cam.y}px, 0) scale(${cam.z})`;
    root().classList.toggle("zoomed", cam.z > 1.01);
    if (root().dataset.mode === "scroll") {
      trackScrollPage();
      if (cam.z > 1.05) sharpenSoon(); // ingezoomd: nieuw in beeld gekomen pagina's scherp maken
    }
  });
}

function stopCamAnim() {
  cancelAnimationFrame(camAnim);
  camAnim = 0;
}

function animateCam(target, ms = 220, done) {
  stopCamAnim();
  clampCam(target);
  camTarget = target;
  const from = { ...cam };
  const t0 = performance.now();
  const frame = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    cam.x = from.x + (target.x - from.x) * e;
    cam.y = from.y + (target.y - from.y) * e;
    cam.z = from.z + (target.z - from.z) * e;
    applyCam();
    if (k < 1) camAnim = requestAnimationFrame(frame);
    else {
      camAnim = 0;
      done && done();
    }
  };
  camAnim = requestAnimationFrame(frame);
}

// Zoom naar z met het punt (sx, sy) op het scherm vast.
function zoomAt(z, sx, sy, animate = true) {
  z = Math.max(1, Math.min(MAX_ZOOM, z));
  const px = (sx - cam.x) / cam.z;
  const py = (sy - cam.y) / cam.z;
  const t = { x: sx - px * z, y: sy - py * z, z };
  if (animate) animateCam(t, 220, sharpenSoon);
  else {
    Object.assign(cam, clampCam(t));
    applyCam();
    sharpenSoon();
  }
}

function zoomCenter(factor) {
  const { W, H } = stageSize();
  // Snel achter elkaar tikken: verder rekenen vanaf waar de animatie heen ging.
  if (camAnim && camTarget) {
    stopCamAnim();
    Object.assign(cam, camTarget);
  }
  zoomAt(cam.z * factor, W / 2, H / 2);
}

// Na het zoomen de pagina's scherper tekenen (zelfde maat op het scherm, meer pixels).
let sharpenTimer = 0;
function sharpenSoon() {
  clearTimeout(sharpenTimer);
  sharpenTimer = setTimeout(sharpen, 180);
}

async function sharpen() {
  if (!st.open || !$("#v-stage")) return;
  const token = st.token;
  const view = $("#v-stage").getBoundingClientRect();
  for (const el of document.querySelectorAll("#v-pages .v-page")) {
    if (token !== st.token) return;
    // Alleen wat in beeld is; de rest volgt bij het scrollen.
    const r = el.getBoundingClientRect();
    if (r.bottom < view.top || r.top > view.bottom || r.right < view.left || r.left > view.right) continue;
    const want = targetRes(el._w, el._box, el._aspect);
    if (Math.abs(want - el._res) / el._res < 0.15) continue;
    const sheet = await getSheet(el._p, el._box, el._aspect, want);
    if (token !== st.token) return;
    const c = el._sheet;
    c.width = sheet.width;
    c.height = sheet.height;
    c.getContext("2d").drawImage(sheet, 0, 0);
    el._res = want;
    el._ink.width = el._ink.height = 0; // drawPageInk maakt hem weer op maat
    el._mark.width = el._mark.height = 0;
    drawPageInk(el);
  }
}

// ---------- weergave ----------

function effectiveMode() {
  const { W, H } = stageSize();
  const landscape = W > H * 1.15;
  let m = S().viewMode;
  // Automatisch + halve pagina: één pagina (halve pagina werkt niet bij twee naast elkaar).
  if (m === "auto") m = landscape && st.pages > 1 && !S().halfTurn ? "double" : "single";
  if (m === "double" && st.pages < 2) m = "single";
  return m;
}

async function getAspect(p) {
  if (!st.aspects.has(p)) {
    st.aspects.set(p, await pageAspect(st.doc, p));
    saveGeoSoon();
  }
  return st.aspects.get(p);
}

async function getBox(p) {
  if (!S().autoCrop) return { x: 0, y: 0, w: 1, h: 1 };
  if (!st.boxes.has(p)) {
    // keep: de pagina wordt meteen daarna echt getekend, dan hoeft de scan niet
    // nog eens uitgepakt te worden.
    const c = await renderPage(st.doc, p, 500, true);
    st.boxes.set(p, findContentBox(c));
    c.width = c.height = 0;
    saveGeoSoon();
  }
  return st.boxes.get(p);
}

// Paginamaten en witte randen onthouden bij het nummer: de volgende keer
// openen hoeft dan niet eerst elke pagina te meten. replaceFile wist ze.
function loadGeo() {
  const g = st.song.geo;
  if (!g || g.n !== st.pages) return;
  for (const [p, a] of Object.entries(g.a || {})) st.aspects.set(+p, a);
  for (const [p, b] of Object.entries(g.b || {})) st.boxes.set(+p, { x: b[0], y: b[1], w: b[2], h: b[3] });
}

let geoTimer = 0;
function saveGeoSoon() {
  if (!geoTimer) geoTimer = setTimeout(flushGeo, 2000);
}

function flushGeo() {
  if (!geoTimer) return;
  clearTimeout(geoTimer);
  geoTimer = 0;
  const song = st.song;
  if (!song || !st.doc) return;
  const r = (v) => +v.toFixed(5);
  song.geo = {
    n: st.pages,
    a: Object.fromEntries([...st.aspects].map(([p, a]) => [p, r(a)])),
    b: Object.fromEntries([...st.boxes].map(([p, b]) => [p, [b.x, b.y, b.w, b.h].map(r)])),
  };
  saveSongQuiet(song).catch(() => {});
}

async function getInk(p) {
  if (!st.ink.has(p)) st.ink.set(p, await loadInk(st.song.id, p));
  return st.ink.get(p);
}

const DPR = () => Math.min(window.devicePixelRatio || 1, 3);

// Aantal pixels in de breedte voor een pagina die w css-pixels breed is.
function targetRes(w, box, aspect) {
  let px = w * DPR() * Math.max(1, cam.z);
  // Geheugen van tablets sparen: hele pagina hooguit ~12 megapixel.
  px = Math.min(px, 4096, box.w * Math.sqrt(12e6 / aspect));
  return Math.round(px);
}

// Bijgesneden pagina als canvas van pixelW breed (met cache).
async function getSheet(p, box, aspect, pixelW) {
  const key = `${p}:${pixelW}:${S().autoCrop ? 1 : 0}`;
  let sheet = st.cache.get(key);
  if (sheet) {
    st.cache.delete(key);
    st.cache.set(key, sheet);
    return sheet;
  }
  const ca = (box.h * aspect) / box.w;
  const full = await renderPage(st.doc, p, pixelW / box.w);
  sheet = document.createElement("canvas");
  sheet.width = pixelW;
  sheet.height = Math.round(pixelW * ca);
  const sctx = sheet.getContext("2d", { alpha: false });
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(full, box.x * full.width, box.y * full.height, box.w * full.width, box.h * full.height, 0, 0, sheet.width, sheet.height);
  full.width = full.height = 0;
  st.cache.set(key, sheet);
  trimCache();
  return sheet;
}

// Cache begrenzen op pixels i.p.v. aantal: grote scans vullen anders het geheugen
// van een tablet. De nieuwste paar blijven altijd.
const CACHE_PIXELS = 32e6;
function trimCache() {
  let px = 0;
  for (const c of st.cache.values()) px += c.width * c.height;
  while (st.cache.size > 3 && px > CACHE_PIXELS) {
    const old = st.cache.keys().next().value;
    const c = st.cache.get(old);
    px -= c.width * c.height;
    c.width = c.height = 0;
    st.cache.delete(old);
  }
}

function clearCache() {
  for (const c of st.cache.values()) c.width = c.height = 0;
  st.cache.clear();
}

// Element voor één pagina, passend in slotW x slotH (css-pixels, zoom 1).
async function pageEl(p, slotW, slotH, fitWidthOnly = false) {
  const aspect = await getAspect(p);
  const box = await getBox(p);
  const ca = (box.h * aspect) / box.w;
  const w = Math.floor(fitWidthOnly ? slotW : Math.min(slotW, slotH / ca));
  const hgt = Math.floor(w * ca);
  const res = targetRes(w, box, aspect);
  const sheet = await getSheet(p, box, aspect, res);

  const shown = document.createElement("canvas");
  shown.width = sheet.width;
  shown.height = sheet.height;
  shown.getContext("2d").drawImage(sheet, 0, 0);
  shown.className = "v-sheet";

  // Krabbellagen krijgen pas pixels als er iets op staat (scheelt geheugen).
  // Markeerstift apart onder de pen: die laag mengt met de noten (CSS
  // mix-blend-mode), zodat zwarte noten onder de arcering zwart blijven.
  const mark = h("canvas", { class: "v-mark", width: 0, height: 0 });
  const ink = h("canvas", { class: "v-ink", width: 0, height: 0 });

  const el = h("div", { class: "v-page", dataset: { page: p } }, shown, mark, ink);
  el.style.width = w + "px";
  el.style.height = hgt + "px";
  Object.assign(el, { _p: p, _w: w, _h: hgt, _box: box, _aspect: aspect, _ink: ink, _mark: mark, _sheet: shown, _res: res, _args: [p, slotW, slotH, fitWidthOnly] });
  await getInk(p);
  drawPageInk(el);
  addLinks(el);
  return el;
}

function drawPageInk(el) {
  const items = S().showNotes ? st.ink.get(el._p) || [] : [];
  const sel = st.selected && st.selected.page === el._p ? st.selected.item : null;
  const hasMark = items.some((it) => it.t === "marker");
  const hasTop = items.some((it) => it.t !== "marker") || (sel && items.includes(sel));
  drawLayer(el, el._mark, hasMark ? items : null, null, "marker");
  drawLayer(el, el._ink, hasTop ? items : null, sel, "top");
}

function drawLayer(el, cv, items, sel, layer) {
  if (!items) {
    if (cv.width) cv.width = cv.height = 0;
    return;
  }
  if (cv.width !== el._sheet.width || cv.height !== el._sheet.height) {
    cv.width = el._sheet.width;
    cv.height = el._sheet.height;
  }
  drawInk(cv.getContext("2d"), items, el._box, cv.width, cv.height, sel, layer);
}

// Alleen de krabbel-laag opnieuw tekenen (geen nieuwe opmaak, dus niets verspringt).
function refreshInk(p) {
  document.querySelectorAll(`#v-pages .v-page[data-page="${p}"]`).forEach(drawPageInk);
}

// Pagina opnieuw opbouwen op dezelfde plek en maat (bijv. na nieuwe sprong).
async function refreshPage(p) {
  for (const el of document.querySelectorAll(`#v-pages .v-page[data-page="${p}"]`)) {
    const n = await pageEl(...el._args);
    el.replaceWith(n);
  }
}

function addLinks(el) {
  const box = el._box;
  for (const [i, ln] of (st.song.links || []).entries()) {
    if (ln.page !== el._p) continue;
    const lx = ((ln.x - box.x) / box.w) * 100;
    const ly = ((ln.y - box.y) / box.h) * 100;
    if (lx < 0 || lx > 100 || ly < 0 || ly > 100) continue;
    el.append(
      h(
        "button",
        {
          type: "button",
          class: "v-link",
          style: `left:${lx}%;top:${ly}%`,
          onpointerdown: (e) => e.stopPropagation(),
          onpointerup: (e) => e.stopPropagation(),
          onclick: (e) => {
            e.stopPropagation();
            onLinkTap(i);
          },
        },
        "→ " + ln.to
      )
    );
  }
}

async function render(keepCam = false, keepSpot = false) {
  if (!st.doc || !st.open || !$("#v-stage")) return;
  if (st.selected) selectStamp(null); // selectie hoort bij de vorige pagina
  try {
    await renderInner(keepCam, keepSpot);
  } catch (e) {
    if (st.open) console.error(e);
  }
}

async function renderInner(keepCam, keepSpot) {
  const token = ++st.token;
  scrollObs.forEach((o) => o.disconnect());
  scrollObs = [];
  const wrap = $("#v-pages");
  const { W, H } = stageSize();
  const mode = effectiveMode();
  root().classList.toggle("night", !!S().nightSheet);

  if (mode === "scroll") {
    root().dataset.mode = mode;
    updateScrollUi(mode);
    return renderScroll(token, W, H, keepSpot ? scrollSpot() : null);
  }
  updateScrollUi(mode);

  const gap = 6;
  const els = [];
  if (mode === "double") {
    els.push(await pageEl(st.page, (W - gap) / 2, H));
    if (st.page + 1 <= st.pages) els.push(await pageEl(st.page + 1, (W - gap) / 2, H));
  } else if (st.half && st.page < st.pages) {
    const cur = await pageEl(st.page, W, H);
    const nxt = await pageEl(st.page + 1, W, H);
    els.push(buildHalf(cur, nxt));
  } else {
    els.push(await pageEl(st.page, W, H));
  }
  if (token !== st.token) return;
  root().dataset.mode = mode;
  wrap.className = "v-pages paged";
  wrap.style.width = W + "px";
  wrap.style.height = H + "px";
  fill(wrap, ...els);
  if (!keepCam) {
    // Zelfde zoom houden, maar bovenaan de (nieuwe) pagina beginnen.
    cam.y = 0;
  }
  clampCam();
  applyCam();
  updateChrome();
  prerender(W, H, mode);
}

// Volgende pagina's alvast klaarzetten zodat omslaan direct gaat.
function prerender(W, H, mode) {
  const n = mode === "double" ? 2 : 1;
  const slot = mode === "double" ? (W - 6) / 2 : W;
  const token = st.token;
  setTimeout(async () => {
    for (let i = 0; i < n + 1; i++) {
      const p = st.page + n + i;
      if (token !== st.token || p > st.pages) return;
      const aspect = await getAspect(p);
      const box = await getBox(p);
      const ca = (box.h * aspect) / box.w;
      const w = Math.floor(Math.min(slot, H / ca));
      await getSheet(p, box, aspect, targetRes(w, box, aspect)).catch(() => {});
    }
  }, 150);
}

let scrollSlots = [];
let scrollObs = [];

// Huidige plek in scrollstand: pagina bovenaan het scherm + hoe ver daarin (0..1).
function scrollSpot() {
  if (root().dataset.mode !== "scroll" || !scrollSlots.length || !scrollSlots[0].isConnected) return null;
  const top = -cam.y / cam.z;
  let slot = scrollSlots[0];
  for (const s of scrollSlots) if (s.offsetTop <= top) slot = s;
  const f = (top - slot.offsetTop) / Math.max(1, slot.offsetHeight);
  return { page: +slot.dataset.page, f: Math.max(0, Math.min(1, f)) };
}

async function renderScroll(token, W, H, spot = null) {
  const wrap = $("#v-pages");
  // Schermbreed: pagina vult de hele breedte. Anders een prettige leeskolom.
  const colW = S().scrollFill ? W : Math.floor(Math.min(W, Math.max(H * 0.9, W * 0.7)));
  const slots = [];
  for (let p = 1; p <= st.pages; p++) {
    const aspect = await getAspect(p);
    const box = st.boxes.get(p) || (S().autoCrop ? { x: 0, y: 0, w: 1, h: 0.9 } : { x: 0, y: 0, w: 1, h: 1 });
    const ph = h("div", { class: "v-slot", dataset: { page: p } });
    ph.style.width = colW + "px";
    ph.style.height = Math.floor((colW * box.h * aspect) / box.w) + "px";
    slots.push(ph);
  }
  if (token !== st.token) return;
  scrollSlots = slots;
  wrap.className = "v-pages scroll";
  wrap.style.width = W + "px";
  wrap.style.height = "";
  fill(wrap, ...slots);
  const target = slots[(spot ? spot.page : st.page) - 1];
  cam.y = target ? -(target.offsetTop + (spot ? spot.f * target.offsetHeight : 0)) * cam.z : 0;
  clampCam();
  applyCam();

  // Pagina's in en rond beeld tekenen: één tegelijk, de dichtstbijzijnde eerst,
  // zodat de pagina die je ziet niet hoeft te wachten op pagina's ernaast.
  const q = { token, want: new Set(), busy: false };
  const near = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          if (!en.target._done) q.want.add(en.target);
        } else q.want.delete(en.target);
      }
      pumpScroll(q, colW, H);
    },
    { root: $("#v-stage"), rootMargin: "100% 0px" }
  );
  // Ver buiten beeld: pagina weer loslaten (een gescande pagina kost tientallen MB).
  const far = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        const slot = en.target;
        if (en.isIntersecting || !slot._done || token !== st.token) continue;
        const el = slot.firstChild;
        if (el && el._sheet) {
          el._sheet.width = el._sheet.height = 0;
          el._ink.width = el._ink.height = 0;
          el._mark.width = el._mark.height = 0;
        }
        slot.textContent = "";
        slot._done = false;
      }
    },
    { root: $("#v-stage"), rootMargin: "300% 0px" }
  );
  scrollObs = [near, far];
  slots.forEach((s) => {
    near.observe(s);
    far.observe(s);
  });
  updateChrome();
}

async function pumpScroll(q, colW, H) {
  if (q.busy) return;
  q.busy = true;
  try {
    while (q.token === st.token && q.want.size) {
      const mid = (-cam.y + H / 2) / cam.z;
      let slot = null;
      let best = Infinity;
      for (const s of q.want) {
        const d = Math.abs(s.offsetTop + s.offsetHeight / 2 - mid);
        if (d < best) {
          best = d;
          slot = s;
        }
      }
      q.want.delete(slot);
      slot._done = true;
      const el = await pageEl(+slot.dataset.page, colW, H, true).catch((e) => {
        console.error(e);
        return null;
      });
      if (q.token !== st.token) return;
      if (!el) continue;
      // Intussen ver weggescrold: niet bewaren.
      if (Math.abs(slot.offsetTop + slot.offsetHeight / 2 - (-cam.y + H / 2) / cam.z) > (4 * H) / cam.z) {
        el._sheet.width = el._sheet.height = 0;
        slot._done = false;
        continue;
      }
      const before = slot.offsetHeight;
      const aboveView = (slot.offsetTop + before) * cam.z + cam.y < 0;
      fill(slot, el);
      slot.style.height = el.style.height;
      // Pagina boven het beeld werd hoger of lager: beeld vasthouden.
      if (aboveView && el._h !== before) {
        cam.y -= (el._h - before) * cam.z;
        clampCam();
        applyCam();
      }
    }
  } finally {
    q.busy = false;
  }
}

function trackScrollPage() {
  const { H } = stageSize();
  const mid = (-cam.y + H * 0.35) / cam.z;
  let cur = 1;
  for (const s of scrollSlots) if (s.offsetTop <= mid) cur = +s.dataset.page;
  // Helemaal onderaan: de laatste pagina telt, ook als die korter is dan het scherm.
  const total = contentSize().h * cam.z;
  if (scrollSlots.length && total > H && -cam.y + H >= total - 2) cur = st.pages;
  if (cur !== st.page) {
    st.page = cur;
    updateChrome();
  }
}

function updateChrome() {
  if (!st.open || !st.song || !$("#v-t1")) return;
  $("#v-t1").textContent = st.song.title;
  const bits = [];
  if (st.list) bits.push(`${st.listIndex + 1}/${st.list.songIds.length} · ${st.list.name}`);
  if (st.song.composer) bits.push(st.song.composer);
  if (st.song.key) bits.push(st.song.key);
  if (st.song.bpm) bits.push(st.song.bpm + " bpm");
  $("#v-t2").textContent = bits.join(" · ");
  const mode = root().dataset.mode;
  const last = mode === "double" ? Math.min(st.pages, st.page + 1) : st.half ? st.page + 1 : st.page;
  $("#v-countn").textContent = (last > st.page ? `${st.page}-${last}` : st.page) + " / " + st.pages;
  updateBadge($("#v-count").textContent);
  const sl = $("#v-slider");
  sl.max = st.pages;
  sl.value = st.page;
  sl.hidden = st.pages < 2;
  $("#v-prevsong").hidden = $("#v-nextsong").hidden = !st.list;
  if (st.list) {
    $("#v-prevsong").disabled = st.listIndex <= 0;
    $("#v-nextsong").disabled = st.listIndex >= st.list.songIds.length - 1;
  }
  root().classList.toggle("has-audio", !!st.song.audioId);
  updateQuickBtn();
}

// Knop in de bovenbalk: titel van het sneltoets-nummer i.p.v. "Sneltoets".
async function updateQuickBtn() {
  const qb = $(".v-quickbtn");
  if (!qb || !st.song) return;
  const id = S().quickSong;
  const song = id && id !== st.song.id ? await getSong(id) : null;
  qb.hidden = !song;
  if (!song) return;
  qb.querySelector("span").textContent = song.title;
  qb.title = "Sneltoets: " + song.title;
  qb.setAttribute("aria-label", "Sneltoets: " + song.title);
}

// ---------- sneltoets ----------
// Eén tik op de bliksem: naar het sneltoets-nummer. De plek waar je was
// (nummer, pagina, afspeellijst) onthouden voor de knop "Terug".

async function openQuick() {
  const id = S().quickSong;
  if (!id || !st.song || id === st.song.id) return;
  const back = { id: st.song.id, page: st.page, listId: st.list ? st.list.id : null, order: st.list ? st.list.songIds : null, index: st.listIndex, title: st.song.title };
  await openSong(id, { quickBack: back });
}

async function quickReturn() {
  const b = st.quickBack;
  if (!b) return;
  await openSong(b.id, b.listId ? { setlistId: b.listId, order: b.order, index: b.index, page: b.page } : { page: b.page });
}

function updateQuickBack() {
  const el = $("#v-quickback");
  if (!el) return;
  const b = st.quickBack;
  el.hidden = !b;
  if (b) {
    el.innerHTML = icon("undo") + "<span></span>";
    el.lastChild.textContent = "Terug: " + b.title;
  }
}

function toggleQuick() {
  const on = S().quickSong !== st.song.id;
  setSetting("quickSong", on ? st.song.id : null);
  toast(on ? "Sneltoets: " + st.song.title : "Sneltoets weggehaald", 1800);
  updateChrome();
}

// ---------- halve pagina ----------
//
// Deze pagina vanaf scheiding f tot onder, en de volgende pagina van boven tot f.
// f is per pagina per nummer instelbaar met de roze greep rechts op de lijn
// (song.halfSplits[pagina]); standaard 0.5.

// Pagina's waar de halve stap is uitgezet: die slaan direct helemaal om.
const halfSkipped = (p) => !!(st.song && st.song.halfSkip && st.song.halfSkip[p]);

async function setHalfSkip(p, on) {
  const m = { ...(st.song.halfSkip || {}) };
  if (on) m[p] = true;
  else delete m[p];
  st.song.halfSkip = m;
  await saveSong(st.song);
}

// Halve stap voor pagina p weer aan en die meteen laten zien.
async function restoreHalf(p) {
  if (!st.open) return;
  await setHalfSkip(p, false);
  st.page = p;
  st.half = p < st.pages;
  render();
  toast("Halve stap weer aan", 1200);
}

const halfSplit = (p) => {
  const v = st.song.halfSplits && st.song.halfSplits[p];
  return typeof v === "number" ? v : 0.5;
};

function buildHalf(cur, nxt) {
  const nextTop = S().halfOrder === "nextTop";
  const comp = h("div", { class: "v-half" });
  const curPart = h("div", { class: "v-halfpart" }, cur);
  const nxtPart = h("div", { class: "v-halfpart" }, nxt);
  const line = h("div", { class: "v-halfline" });
  const grip = h("div", { class: "v-halfgrip", role: "slider", "aria-label": "Scheiding verschuiven", html: '<i></i><i></i><i></i>' });
  const hint = h("div", { class: "v-halfhint" }, "Loslaten: deze pagina meteen helemaal omslaan");
  line.append(grip, hint);
  if (nextTop) comp.classList.add("next-top");
  comp.append(...(nextTop ? [nxtPart, line, curPart] : [curPart, line, nxtPart]));
  comp.style.width = Math.max(cur._w, nxt._w) + "px";
  const layout = (f) => {
    // Deze pagina: deel f..1 zichtbaar; volgende: deel 0..f.
    curPart.style.height = (1 - f) * cur._h + "px";
    cur.style.top = -f * cur._h + "px";
    nxtPart.style.height = f * nxt._h + "px";
    nxt.style.top = "0px";
    grip.setAttribute("aria-valuenow", Math.round(f * 100));
  };
  let f = halfSplit(st.page);
  layout(f);

  // Greep slepen: scheiding verschuiven en onthouden voor deze pagina.
  let drag = null;
  grip.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, f, armed: false };
    comp.classList.add("dragging");
  });
  grip.addEventListener("pointermove", (e) => {
    if (!drag) return;
    e.stopPropagation();
    const dy = (e.clientY - drag.y) / cam.z;
    // Lijn omlaag: bij "deze pagina boven" wordt dat deel groter (f kleiner).
    const nf = nextTop ? drag.f + dy / nxt._h : drag.f - dy / cur._h;
    // Helemaal tegen de rand (volgende pagina vult alles): halve stap overslaan.
    f = Math.min(1, Math.max(0.1, nf));
    const armed = f >= 0.96;
    if (armed !== drag.armed) {
      drag.armed = armed;
      comp.classList.toggle("skip-armed", armed);
      if (armed) {
        try {
          navigator.vibrate && navigator.vibrate(30);
        } catch (err) {}
      }
    }
    layout(f);
  });
  const end = async (e) => {
    if (!drag) return;
    e.stopPropagation();
    const armed = drag.armed && e.type !== "pointercancel";
    drag = null;
    comp.classList.remove("dragging", "skip-armed");
    if (armed) {
      const p = st.page;
      const songId = st.song.id;
      await setHalfSkip(p, true);
      st.half = false;
      st.page = p + 1;
      turnAnim(1);
      render();
      toast(`Pagina ${p} slaat nu direct om`, 6000, {
        label: "Ongedaan",
        run: () => st.open && st.song.id === songId && restoreHalf(p),
      });
      return;
    }
    f = Math.min(0.9, f);
    layout(f);
    st.song.halfSplits = { ...(st.song.halfSplits || {}), [st.page]: +f.toFixed(3) };
    await saveSong(st.song);
    toast("Onthouden voor deze pagina", 1200);
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  return comp;
}

// ---------- bladeren ----------

function step() {
  return root().dataset.mode === "double" ? 2 : 1;
}

// Ingezoomd: eerst verder naar beneden schuiven, pas aan de onderkant omslaan.
function panPage(dir) {
  const { H } = stageSize();
  const { h: ch } = contentSize();
  const minY = H - ch * cam.z;
  if (dir > 0 && cam.y > minY + 2) {
    animateCam({ x: cam.x, y: cam.y - H * 0.85, z: cam.z });
    return true;
  }
  if (dir < 0 && cam.y < -2) {
    animateCam({ x: cam.x, y: cam.y + H * 0.85, z: cam.z });
    return true;
  }
  return false;
}

export function next() {
  if (!st.open) return;
  const mode = root().dataset.mode;
  if (mode === "scroll") {
    // Al helemaal onderaan: net als bij omslaan door naar het volgende nummer.
    if (scrollAtEdge(1)) {
      if (st.list && st.listIndex < st.list.songIds.length - 1) return gotoSong(1);
      return bump(1);
    }
    return scrollBy(1);
  }
  if (cam.z > 1.01 && panPage(1)) return;
  if (S().halfTurn && mode === "single" && !st.half && st.page < st.pages && !halfSkipped(st.page)) {
    st.half = true;
    return render();
  }
  if (st.half) {
    st.half = false;
    st.page += 1;
    turnAnim(1);
    return render();
  }
  if (st.page + step() <= st.pages) {
    st.page += step();
    turnAnim(1);
    render();
  } else if (st.list && st.listIndex < st.list.songIds.length - 1) {
    gotoSong(1);
  } else {
    bump(1);
  }
}

export function prev() {
  if (!st.open) return;
  const mode = root().dataset.mode;
  if (mode === "scroll") {
    // Al helemaal bovenaan: naar het einde van het vorige nummer.
    if (scrollAtEdge(-1)) {
      if (st.list && st.listIndex > 0) return gotoSong(-1, true);
      return bump(-1);
    }
    return scrollBy(-1);
  }
  if (cam.z > 1.01 && panPage(-1)) return;
  if (st.half) {
    st.half = false;
    return render();
  }
  if (st.page > 1) {
    st.page = Math.max(1, st.page - step());
    turnAnim(-1);
    render();
  } else if (st.list && st.listIndex > 0) {
    gotoSong(-1, true);
  } else {
    bump(-1);
  }
}

function goto(p) {
  st.page = Math.min(Math.max(1, p), st.pages);
  st.half = false;
  if (root().dataset.mode === "scroll") {
    const el = scrollSlots[st.page - 1];
    if (el) {
      stopCamAnim();
      cam.y = -el.offsetTop * cam.z;
      clampCam();
      applyCam();
    }
    updateChrome();
  } else render();
}

async function gotoSong(dir, toEnd = false) {
  if (!st.list) return;
  const i = st.listIndex + dir;
  if (i < 0 || i >= st.list.songIds.length) return;
  st.listIndex = i;
  const id = st.list.songIds[i];
  const s = await getSong(id);
  await openSong(id, { keepList: true, page: toEnd && s ? s.pages : 1 });
  toast(`${i + 1}. ${s ? s.title : ""}`, 1500);
}

// Scrollstand: staat (of schuift al naar) de onder- of bovenrand in beeld?
function scrollAtEdge(dir) {
  const { H } = stageSize();
  const y = camAnim && camTarget ? camTarget.y : cam.y;
  if (dir < 0) return y >= -2;
  return y <= H - contentSize().h * cam.z + 2;
}

function scrollBy(dir) {
  const { H } = stageSize();
  animateCam({ x: cam.x, y: cam.y - dir * H * 0.85, z: cam.z }, 300);
}

function turnAnim(dir) {
  const w = $("#v-pages");
  w.classList.remove("turn-l", "turn-r");
  void w.offsetWidth;
  w.classList.add(dir > 0 ? "turn-l" : "turn-r");
}

function bump(dir) {
  const w = $("#v-pages");
  w.classList.remove("bump-l", "bump-r");
  void w.offsetWidth;
  w.classList.add(dir > 0 ? "bump-l" : "bump-r");
}

// ---------- knoppenbalk ----------

let chromeTimer = 0;
function showChrome(show, autoHideMs = 0) {
  root().classList.toggle("chrome", show);
  clearTimeout(chromeTimer);
  if (show && autoHideMs) chromeTimer = setTimeout(() => !st.tool && !panelOpen() && showChrome(false), autoHideMs);
}
const chromeVisible = () => root().classList.contains("chrome");
const panelOpen = () => !!$("#v-panel") && !$("#v-panel").hidden;

// ---------- gebaren ----------
//
// 1 vinger: tikken (omslaan / knoppen), vegen (omslaan), schuiven als ingezoomd.
// 2 vingers: knijpen = zoomen, samen bewegen = schuiven. Werkt ook in tekenstand.

function attachGestures(stage) {
  const pts = new Map();
  let g = null; // huidig gebaar
  let lastTap = null;
  let inertia = 0;

  const local = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const canPan = () => cam.z > 1.01 || root().dataset.mode === "scroll";

  function startPinch() {
    const [a, b] = [...pts.values()];
    g = {
      type: "pinch",
      d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
      m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      cam0: { ...cam },
    };
  }

  function startPan(p, e, armGrab = true) {
    const pend = { type: "pending", x0: p.x, y0: p.y, t0: performance.now(), cam0: { ...cam }, vx: 0, vy: 0, lx: p.x, ly: p.y, lt: performance.now(), e };
    g = pend;
    // Lang indrukken op een krabbel (buiten tekenen): meteen selecteren en verslepen.
    // Alleen als de vinger stil bleef: wie (langzaam) schuift, pakt niets op.
    if (armGrab && !st.tool && S().showNotes) {
      const cx = e.clientX;
      const cy = e.clientY;
      setTimeout(() => {
        if (g !== pend || pend.type !== "pending" || pts.size !== 1) return;
        const d = grabAt({ clientX: cx, clientY: cy });
        if (!d) return;
        lastTap && clearTimeout(lastTap.timer);
        lastTap = null;
        g = { type: "draw", d };
      }, LONG_PRESS);
    }
  }

  stage.addEventListener("pointerdown", (e) => {
    // Vinger neergezet om een uitlopende scroll te stoppen: dat is geen "lang indrukken".
    const wasMoving = !!inertia || !!camAnim;
    stopCamAnim();
    cancelAnimationFrame(inertia);
    inertia = 0;
    stage.setPointerCapture(e.pointerId);
    const p = local(e);
    pts.set(e.pointerId, p);
    if (e.pointerType === "pen") st.penSeen = true;

    if (pts.size === 2) {
      if (g && g.type === "draw") abortDraw(g.d);
      lastTap && clearTimeout(lastTap.timer);
      lastTap = null;
      startPinch();
      return;
    }
    if (pts.size > 2) return;

    const drawTool = st.tool && st.tool !== "link";
    const touchPans = st.penSeen && e.pointerType === "touch";
    if (drawTool && !touchPans) {
      const d = beginDraw(e);
      if (d) {
        g = { type: "draw", d };
        return;
      }
    }
    startPan(p, e, !wasMoving);
  });

  stage.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = local(e);
    pts.set(e.pointerId, p);
    if (!g) return;

    if (g.type === "pinch" && pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const z = Math.max(1, Math.min(MAX_ZOOM, (g.cam0.z * d) / g.d0));
      // Het punt dat onder de vingers lag, blijft onder de vingers (ook bij schuiven).
      const px = (g.m0.x - g.cam0.x) / g.cam0.z;
      const py = (g.m0.y - g.cam0.y) / g.cam0.z;
      cam.z = z;
      cam.x = m.x - px * z;
      cam.y = m.y - py * z;
      clampCam();
      applyCam();
      return;
    }
    if (g.type === "draw") return moveDraw(g.d, e);
    if (g.type === "pending" || g.type === "pan") {
      const dx = p.x - g.x0;
      const dy = p.y - g.y0;
      if (g.type === "pending" && Math.hypot(dx, dy) > 8) g.type = canPan() ? "pan" : "swipe";
      if (g.type === "pan") {
        const now = performance.now();
        const dt = Math.max(1, now - g.lt);
        g.vx = (p.x - g.lx) / dt;
        g.vy = (p.y - g.ly) / dt;
        g.lx = p.x;
        g.ly = p.y;
        g.lt = now;
        cam.x = g.cam0.x + dx;
        cam.y = g.cam0.y + dy;
        clampCam();
        applyCam();
      }
    }
  });

  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = local(e);
    pts.delete(e.pointerId);
    if (!g) return;

    if (g.type === "pinch") {
      if (pts.size === 1) {
        // Eén vinger blijft staan: verder schuiven met die vinger.
        const [q] = [...pts.values()];
        startPan(q, e, false);
        g.type = "pan";
        return;
      }
      if (pts.size === 0) {
        g = null;
        if (cam.z < 1.08) animateCam({ x: 0, y: cam.y, z: 1 }, 180, sharpenSoon);
        else sharpenSoon();
      }
      return;
    }
    if (g.type === "draw") {
      endDraw(g.d);
      g = null;
      return;
    }
    const cur = g;
    g = null;
    if (e.type === "pointercancel") return;
    const dx = p.x - cur.x0;
    const dy = p.y - cur.y0;
    const dt = performance.now() - cur.t0;

    if (cur.type === "pan") return glide(cur.vx, cur.vy);
    if (cur.type === "swipe") {
      if (S().swipe && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4 && dt < 700) dx < 0 ? next() : prev();
      return;
    }
    if (dt < 500) handleTap(p, e);
  };
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);

  function glide(vx, vy) {
    let last = performance.now();
    const frame = (now) => {
      const dt = now - last;
      last = now;
      cam.x += vx * dt;
      cam.y += vy * dt;
      clampCam();
      applyCam();
      vx *= Math.pow(0.94, dt / 16);
      vy *= Math.pow(0.94, dt / 16);
      inertia = Math.abs(vx) + Math.abs(vy) > 0.02 ? requestAnimationFrame(frame) : 0;
    };
    if (Math.abs(vx) + Math.abs(vy) > 0.1) inertia = requestAnimationFrame(frame);
  }

  function handleTap(p, e) {
    const { W } = stageSize();
    const fx = p.x / W;
    if (st.tool === "link") return placeLink(e);
    // Selecteren: leeg vlak aan de rand tikken bladert gewoon om.
    if (st.tool && st.tool !== "select") return;

    const zoneW = 0.3;
    if (S().tapZones && fx > 1 - zoneW) {
      lastTap = null;
      return next();
    }
    if (S().tapZones && fx < zoneW) {
      lastTap = null;
      return S().tapLeftPrev ? prev() : next();
    }
    if (st.tool) return;
    // Midden: enkel = knoppen tonen/verbergen, dubbel = krabbels (ingezoomd: eerst uitzoomen).
    const now = performance.now();
    if (lastTap && now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
      clearTimeout(lastTap.timer);
      lastTap = null;
      if (cam.z > 1.01) animateCam({ x: 0, y: 0, z: 1 }, 220, sharpenSoon);
      else setTool("pen");
      return;
    }
    const timer = setTimeout(() => {
      lastTap = null;
      if (panelOpen()) closePanels();
      else showChrome(!chromeVisible());
    }, 260);
    lastTap = { t: now, x: p.x, y: p.y, timer };
  }

  let wheelAcc = 0;
  let wheelTimer = 0;
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const p = local(e);
      if (e.ctrlKey) return zoomAt(cam.z * Math.exp(-e.deltaY / 300), p.x, p.y, false);
      if (canPan()) {
        stopCamAnim();
        cam.x -= e.deltaX;
        cam.y -= e.deltaY;
        clampCam();
        applyCam();
        return;
      }
      // Muiswiel zonder zoom: omslaan.
      wheelAcc += e.deltaY;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => (wheelAcc = 0), 300);
      if (Math.abs(wheelAcc) > 120) {
        wheelAcc > 0 ? next() : prev();
        wheelAcc = -Math.sign(wheelAcc) * 1000; // één keer per zwiep
      }
    },
    { passive: false }
  );
}

// ---------- toetsen / pedaal ----------

document.addEventListener("keydown", (e) => {
  if (!st.open) return;
  if (e.target.closest && e.target.closest("input, textarea, select, .dlg-back")) return;
  if (e.target.tagName === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
  const fwd = ["PageDown", "ArrowRight", "ArrowDown", " ", "Enter", "MediaTrackNext"];
  const back = ["PageUp", "ArrowLeft", "ArrowUp", "Backspace", "MediaTrackPrevious"];
  if (st.selected && (e.key === "Delete" || e.key === "Backspace")) {
    e.preventDefault();
    return deleteSelected();
  }
  let dir = 0;
  if (fwd.includes(e.key)) dir = 1;
  else if (back.includes(e.key)) dir = -1;
  else if (e.key === "Escape") {
    if (st.selected) selectStamp(null);
    else if (st.tool) setTool(null);
    else if (panelOpen()) closePanels();
    else closeViewer();
    e.preventDefault();
    return;
  } else if (e.key === "+" || e.key === "=") return zoomCenter(1.25);
  else if (e.key === "-") return zoomCenter(1 / 1.25);
  else if ((e.ctrlKey || e.metaKey) && e.key === "z") return undo();
  if (!dir) return;
  e.preventDefault();
  if (S().pedalSwap) dir = -dir;
  dir > 0 ? next() : prev();
});

// ---------- krabbels ----------

function setTool(t) {
  st.tool = t;
  if (t !== "text") selectStamp(null);
  root().classList.toggle("drawing", !!t);
  const bar = $("#v-tools");
  if (!bar) return;
  bar.hidden = !t;
  if (t) {
    showChrome(false);
    renderToolbar();
    if (!S().showNotes) {
      setSetting("showNotes", true);
      document.querySelectorAll("#v-pages .v-page").forEach(drawPageInk);
    }
  }
}

const LONG_PRESS = 450;

// Krabbel onder de vinger zoeken (lijn of teken), met wat speling.
function itemAt(hit, items, except) {
  const pageW = hit.rect.width / hit.el._box.w;
  const list = items.filter((x) => x !== except);
  const i = hitTest(list, hit.x, hit.y, 18 / pageW, hit.el._aspect);
  return i >= 0 ? list[i] : null;
}

// Selectie-sleep: het item volgt de vinger.
function startMove(hit, item, items, before) {
  return {
    move: true,
    page: hit.page,
    el: hit.el,
    item,
    items,
    before,
    start: { x: hit.x, y: hit.y },
    x0: hit.cx,
    y0: hit.cy,
    cur: { x: hit.x, y: hit.y },
    orig: item.t === "text" ? { x: item.x, y: item.y } : item.p.slice(),
    moved: false,
  };
}

// Lang indrukken buiten tekenmodus: tekenmodus aan (Selecteren) en item pakken.
function grabAt(e) {
  const hit = pageAt(e);
  if (!hit) return null;
  const items = st.ink.get(hit.page) || [];
  const item = itemAt(hit, items);
  if (!item) return null;
  setTool("select");
  selectStamp({ page: hit.page, item });
  buzz();
  const d = startMove(hit, item, items, items.map((x) => ({ ...x })));
  if (item.t === "text") showLoupe(d, e.clientX, e.clientY);
  return d;
}

function buzz() {
  try {
    navigator.vibrate && navigator.vibrate(25);
  } catch (e) {}
}

function currentStamp() {
  return st.stamp || STAMP_GROUPS[0].items[4]; // mf
}

function renderToolbar() {
  const bar = $("#v-tools");
  const tb = (name, ic, label) =>
    h("button", {
      type: "button",
      class: "tbtn" + (st.tool === name ? " active" : ""),
      title: label,
      "aria-label": label,
      onclick: () => {
        if (name !== "text") selectStamp(null);
        st.tool = name;
        renderToolbar();
        if (name === "text" && !st.stamp) pickStamp();
      },
      html: icon(ic),
    });
  const colors = h(
    "div",
    { class: "tcolors" },
    COLORS.map((c) =>
      h("button", {
        type: "button",
        class: "tcolor" + (S().penColor === c ? " active" : ""),
        style: `--c:${c}`,
        "aria-label": "Kleur",
        onclick: () => {
          if (st.selected) {
            const it = st.selected.item;
            pushUndo(st.selected.page);
            it.c = it.t === "marker" ? markerColor(c) : c;
            saveSelected();
          } else setSetting("penColor", c);
          renderToolbar();
        },
      })
    )
  );
  const extra = [];
  const sel = st.selected;
  if (sel) {
    const it = sel.item;
    const isText = it.t === "text";
    if (st.tool === "text") {
      const s = currentStamp();
      extra.push(h("button", { type: "button", class: "tstamp-btn f-" + s.f, title: "Nieuw teken kiezen", onclick: () => pickStamp() }, s.v));
    }
    extra.push(
      h("button", { type: "button", class: "tbtn", "aria-label": "Kleiner", title: "Kleiner", onclick: () => resizeStamp(-1) }, h("span", { class: "tsize small" }, "A")),
      h("button", { type: "button", class: "tbtn", "aria-label": "Groter", title: "Groter", onclick: () => resizeStamp(1) }, h("span", { class: "tsize" }, "A"))
    );
    if (isHairpin(it))
      extra.push(
        h("button", { type: "button", class: "tbtn", "aria-label": "Korter", title: "Korter", onclick: () => stretchSelected(-1) }, h("span", { class: "tsize small" }, "\u2194")),
        h("button", { type: "button", class: "tbtn", "aria-label": "Langer", title: "Langer", onclick: () => stretchSelected(1) }, h("span", { class: "tsize" }, "\u2194"))
      );
    if (isText) extra.push(h("button", { type: "button", class: "tbtn", "aria-label": "Wijzigen", title: "Wijzigen", onclick: editSelected, html: icon("edit") }));
    extra.push(
      h("button", { type: "button", class: "tbtn", "aria-label": "Kopie", title: "Kopie", onclick: copySelected, html: icon("copy") }),
      h("button", { type: "button", class: "tbtn tdel", "aria-label": "Weghalen", title: "Weghalen", onclick: deleteSelected, html: icon("trash") })
    );
  } else if (st.tool === "text") {
    const s = currentStamp();
    extra.push(
      h("span", { class: "tsep" }),
      h("button", { type: "button", class: "tstamp-btn f-" + s.f, title: "Teken kiezen", onclick: pickStamp }, s.v),
      h("button", { type: "button", class: "tbtn", "aria-label": "Kleiner", title: "Kleiner", onclick: () => resizeStamp(-1) }, h("span", { class: "tsize small" }, "A")),
      h("button", { type: "button", class: "tbtn", "aria-label": "Groter", title: "Groter", onclick: () => resizeStamp(1) }, h("span", { class: "tsize" }, "A"))
    );
  } else if (st.tool === "pen" || st.tool === "marker") {
    extra.push(
      h(
        "div",
        { class: "twidths" },
        [2, 3, 6].map((w) =>
          h("button", { type: "button", class: "twidth" + (S().penWidth === w ? " active" : ""), "aria-label": "Dikte", onclick: () => { setSetting("penWidth", w); renderToolbar(); } }, h("i", { style: `height:${w + 1}px` }))
        )
      )
    );
  }
  // Twee rijen, zodat niets buiten beeld valt: boven gereedschap, onder kleur en maat.
  const row1 = h(
    "div",
    { class: "trow" },
    tb("select", "pointer", "Selecteren"),
    tb("pen", "pen", "Pen"),
    tb("marker", "marker", "Markeerstift"),
    tb("text", "stamp", "Tekens en tekst"),
    tb("eraser", "eraser", "Gum"),
    tb("link", "link", "Sprong maken"),
    h("span", { class: "tsep" }),
    h("button", { type: "button", class: "tbtn", title: "Ongedaan maken", "aria-label": "Ongedaan maken", onclick: undo, html: icon("undo") }),
    h("button", { type: "button", class: "tbtn", title: "Pagina wissen", "aria-label": "Pagina wissen", onclick: clearPage, html: icon("trash") }),
    h("button", { type: "button", class: "tbtn done", "aria-label": "Klaar", onclick: () => setTool(null), html: icon("check") + "<span>Klaar</span>" })
  );
  const row2 = sel
    ? h("div", { class: "trow" }, colors, ...extra)
    : st.tool === "select"
      ? h("div", { class: "trow" }, h("span", { class: "thint" }, "Tik op een krabbel"))
      : st.tool === "link"
        ? h("div", { class: "trow" }, h("span", { class: "thint" }, "Tik waar de sprong moet komen"))
        : st.tool === "eraser"
          ? h("div", { class: "trow" }, h("span", { class: "thint" }, "Veeg over wat weg moet"))
          : h("div", { class: "trow" }, colors, ...extra.filter((x) => !(x.classList && x.classList.contains("tsep"))));
  fill(bar, row1, row2);
}

// Kiezer met alle tekens als symbolen, per groep.
async function pickStamp(target = null) {
  let chosen = null;
  const grid = h(
    "div",
    { class: "stamp-picker" },
    STAMP_GROUPS.map((g) =>
      h(
        "section",
        {},
        h("h3", {}, g.name),
        h(
          "div",
          { class: "stamp-grid" },
          g.items.map((it) =>
            h(
              "button",
              {
                type: "button",
                class: "stamp-opt" + ((target ? target.v : st.stamp && st.stamp.v) === it.v ? " on" : ""),
                title: it.label,
                "aria-label": it.label,
                onclick: () => {
                  chosen = it;
                  dialog.close && dialog.close(true);
                },
              },
              h("span", { class: "glyph f-" + it.f }, it.v)
            )
          )
        )
      )
    )
  );
  const own = await dialog({ title: "Kies een teken", content: grid, buttons: [{ label: "Eigen tekst…", value: "own" }, { label: "Sluiten", value: false }] });
  if (own === "own") {
    const t = await promptDlg("Eigen tekst", "", { placeholder: "bijv. Solo, 2x, adem, Jan" });
    if (t) chosen = { label: t, v: t, f: "t" };
  }
  if (chosen && target && st.selected && st.selected.item === target) {
    // Geselecteerd teken vervangen, op dezelfde plek.
    pushUndo(st.selected.page);
    target.v = chosen.v;
    target.f = chosen.f;
    if (!isHairpin(target)) delete target.k;
    saveSelected();
  } else if (chosen) {
    st.stamp = chosen;
    st.tool = "text";
    selectStamp(null);
  }
  renderToolbar();
}

function stampSize() {
  const i = Math.max(0, Math.min(STAMP_SIZES.length - 1, S().stampSize ?? 2));
  return STAMP_SIZES[i];
}

function resizeStamp(dir) {
  if (st.selected) {
    const it = st.selected.item;
    const k = dir > 0 ? 1.25 : 0.8;
    pushUndo(st.selected.page);
    if (it.t === "text") it.s = Math.max(0.01, Math.min(0.2, it.s * k));
    else {
      // Lijn schalen rond het midden; nieuwe array zodat ongedaan maken klopt.
      const b = strokeBounds(it);
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      it.p = it.p.map((v, i) => +((i % 2 ? cy + (v - cy) * k : cx + (v - cx) * k)).toFixed(4));
      it.w = Math.max(0.0005, Math.min(0.08, it.w * k));
    }
    saveSelected();
  } else {
    setSetting("stampSize", Math.max(0, Math.min(STAMP_SIZES.length - 1, (S().stampSize ?? 2) + dir)));
    toast(["Heel klein", "Klein", "Normaal", "Groot", "Heel groot"][S().stampSize], 900);
  }
}

// Crescendo/decrescendo langer of korter maken (alleen in de breedte).
function stretchSelected(dir) {
  if (!st.selected || !isHairpin(st.selected.item)) return;
  const it = st.selected.item;
  pushUndo(st.selected.page);
  setHairpinLength(it, hairpinLength(it) * (dir > 0 ? 1.25 : 0.8));
  saveSelected();
}

function selectStamp(sel) {
  const prevPage = st.selected && st.selected.page;
  st.selected = sel;
  if (prevPage) refreshInk(prevPage);
  if (sel) refreshInk(sel.page);
  if ($("#v-tools") && !$("#v-tools").hidden) renderToolbar();
}

function saveSelected() {
  if (!st.selected) return;
  const p = st.selected.page;
  saveInk(st.song.id, p, st.ink.get(p));
  refreshInk(p);
}

// Kopie van de huidige pagina-krabbels op de ongedaan-stapel (items zelf gekopieerd).
function pushUndo(page) {
  st.undo.push({ page, before: (st.ink.get(page) || []).map((x) => ({ ...x })) });
}

async function editSelected() {
  if (!st.selected || st.selected.item.t !== "text") return;
  const it = st.selected.item;
  if ((it.f || "t") === "t" && !it.b) {
    const t = await promptDlg("Tekst wijzigen", it.v, { placeholder: "bijv. Solo, 2x, adem" });
    if (!t || !st.selected || st.selected.item !== it) return;
    pushUndo(st.selected.page);
    it.v = t;
    saveSelected();
    renderToolbar();
  } else pickStamp(it);
}

function copySelected() {
  if (!st.selected) return;
  const { page, item } = st.selected;
  const items = st.ink.get(page);
  pushUndo(page);
  const off = 0.03;
  const c = item.t === "text" ? { ...item, x: +(item.x + off).toFixed(4), y: +(item.y + off).toFixed(4) } : { ...item, p: item.p.map((v) => +(v + off).toFixed(4)) };
  items.push(c);
  saveInk(st.song.id, page, items);
  selectStamp({ page, item: c });
  toast("Kopie gemaakt, sleep hem op zijn plek", 1400);
}

function deleteSelected() {
  if (!st.selected) return;
  const { page, item } = st.selected;
  const items = st.ink.get(page);
  st.undo.push({ page, before: items.slice() });
  items.splice(items.indexOf(item), 1);
  saveInk(st.song.id, page, items);
  selectStamp(null);
  toast("Weggehaald", 900);
}

function pageAt(e) {
  const el = document.elementsFromPoint(e.clientX, e.clientY).find((x) => x.classList && x.classList.contains("v-page"));
  if (!el) return null;
  const r = el._ink.getBoundingClientRect();
  const box = el._box;
  const fx = (e.clientX - r.left) / r.width;
  const fy = (e.clientY - r.top) / r.height;
  return { el, page: el._p, x: box.x + fx * box.w, y: box.y + fy * box.h, rect: r, cx: e.clientX, cy: e.clientY };
}

function beginDraw(e) {
  const hit = pageAt(e);
  if (!hit) return null;
  if (!st.ink.has(hit.page)) st.ink.set(hit.page, []);
  const items = st.ink.get(hit.page);
  const pageW = hit.rect.width / hit.el._box.w; // schermbreedte van de hele pagina
  const before = items.map((x) => ({ ...x }));

  // Geselecteerde krabbel aangeraakt: verslepen (met elk gereedschap behalve de gum).
  const sel = st.selected && st.selected.page === hit.page ? st.selected.item : null;
  if (sel && st.tool !== "eraser" && isHairpin(sel)) {
    // Bolletje aan het eind van een crescendo: langer/korter slepen.
    const end = hairpinEnd(sel);
    const ex = (end.x - hit.x) * pageW;
    const ey = (end.y - hit.y) * pageW * hit.el._aspect;
    if (Math.hypot(ex, ey) < 24) {
      const d = { stretch: true, page: hit.page, el: hit.el, it: sel, items, before, x0: e.clientX, y0: e.clientY, cur: end, moved: false };
      showLoupe(d, e.clientX, e.clientY);
      return d;
    }
  }
  if (sel && st.tool !== "eraser" && itemAt(hit, [sel])) {
    const d = startMove(hit, sel, items, before);
    if (sel.t === "text") showLoupe(d, e.clientX, e.clientY);
    return d;
  }

  if (st.tool === "select") {
    const item = itemAt(hit, items);
    if (!item) {
      selectStamp(null);
      return null; // leeg vlak: gewoon schuiven/omslaan
    }
    selectStamp({ page: hit.page, item });
    const d = startMove(hit, item, items, before);
    if (item.t === "text") showLoupe(d, e.clientX, e.clientY);
    return d;
  }

  if (st.tool === "text") {
    // Bestaand teken aangeraakt: selecteren en verslepen. Anders: nieuw teken.
    const texts = items.filter((x) => x.t === "text");
    const i = hitTest(texts, hit.x, hit.y, 16 / pageW, hit.el._aspect);
    let item;
    if (i >= 0) item = texts[i];
    else {
      const s = currentStamp();
      item = { t: "text", c: S().penColor, s: stampSize(), x: hit.x, y: hit.y, v: s.v, f: s.f };
      items.push(item);
    }
    selectStamp({ page: hit.page, item });
    const d = startMove(hit, item, items, before);
    d.moved = i < 0; // nieuw teken: altijd bewaren
    showLoupe(d, e.clientX, e.clientY);
    return d;
  }
  if (sel) selectStamp(null);
  if (st.tool === "eraser") {
    const d = { erase: true, page: hit.page, el: hit.el, items, before, pageW };
    eraseAt(d, hit);
    return d;
  }
  const w = (st.tool === "marker" ? S().penWidth * 5 : S().penWidth) / pageW;
  const it = { t: st.tool, c: st.tool === "marker" ? markerColor(S().penColor) : S().penColor, w, p: [hit.x, hit.y] };
  items.push(it);
  refreshInk(hit.page);
  const d = { page: hit.page, el: hit.el, it, items, before, x0: e.clientX, y0: e.clientY };
  // Stil lang indrukken op een bestaande krabbel: die selecteren i.p.v. tekenen.
  d.lp = setTimeout(() => {
    d.lp = 0;
    if (d.done) return;
    const target = itemAt(hit, items, it);
    if (!target) return;
    items.splice(items.indexOf(it), 1);
    Object.assign(d, startMove(hit, target, items, before));
    selectStamp({ page: hit.page, item: target });
    buzz();
    if (target.t === "text") showLoupe(d, d.x0, d.y0);
  }, LONG_PRESS);
  return d;
}

// ---------- vergrootglas ----------
// Bij plaatsen/verslepen van een teken: rond vergrootglas boven de vinger met
// een kruisje op de plek van het teken, zodat je ziet waar het komt.

// Groot genoeg om echt te zien waar je zit: telefoon ±190 px, tablet tot 260 px.
const loupeSize = () => Math.round(Math.max(190, Math.min(260, Math.min(innerWidth, innerHeight) * 0.32)));
const LOUPE_ZOOM = 1.6; // niet te sterk: liever meer omgeving zien

function showLoupe(d, fingerX, fingerY) {
  const el = d.el;
  if (!el || !el.isConnected) return;
  let lp = $("#v-loupe");
  const dpr = DPR();
  const LOUPE = loupeSize();
  if (!lp) {
    lp = h("canvas", { id: "v-loupe", class: "v-loupe", "aria-hidden": "true" });
    root().append(lp);
  }
  if (lp.width !== Math.round(LOUPE * dpr)) {
    lp.width = lp.height = Math.round(LOUPE * dpr);
    lp.style.width = lp.style.height = LOUPE + "px";
  }
  const sheet = el._sheet;
  const r = sheet.getBoundingClientRect();
  const box = el._box;
  // Middelpunt = plek van het teken (niet de vinger zelf); bij een lijn de vinger.
  const c = d.item && d.item.t === "text" ? d.item : d.cur;
  const px = r.left + ((c.x - box.x) / box.w) * r.width;
  const py = r.top + ((c.y - box.y) / box.h) * r.height;
  const kx = sheet.width / r.width;
  const ky = sheet.height / r.height;
  const sw = (LOUPE / LOUPE_ZOOM) * kx;
  const sh = (LOUPE / LOUPE_ZOOM) * ky;
  const sx = (px - r.left) * kx - sw / 2;
  const sy = (py - r.top) * ky - sh / 2;
  const ctx = lp.getContext("2d");
  const W = lp.width;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, W);
  ctx.drawImage(sheet, sx, sy, sw, sh, 0, 0, W, W);
  if (el._mark.width) {
    // Zelfde menging als op de pagina (de loep wordt 's nachts als geheel omgekeerd).
    ctx.globalCompositeOperation = "multiply";
    ctx.drawImage(el._mark, sx, sy, sw, sh, 0, 0, W, W);
    ctx.globalCompositeOperation = "source-over";
  }
  if (el._ink.width) ctx.drawImage(el._ink, sx, sy, sw, sh, 0, 0, W, W);
  // Kruisje in het midden.
  ctx.strokeStyle = "#c41f6e";
  ctx.lineWidth = 2 * dpr;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 12 * dpr, W / 2);
  ctx.lineTo(W / 2 + 12 * dpr, W / 2);
  ctx.moveTo(W / 2, W / 2 - 12 * dpr);
  ctx.lineTo(W / 2, W / 2 + 12 * dpr);
  ctx.stroke();
  // Boven de vinger; is daar geen ruimte, dan ernaast.
  const rr = root().getBoundingClientRect();
  let left = fingerX - rr.left - LOUPE / 2;
  let top = fingerY - rr.top - LOUPE - 50;
  if (top < 8) {
    top = Math.max(8, fingerY - rr.top - LOUPE / 2);
    left = fingerX - rr.left + (fingerX - rr.left > rr.width / 2 ? -LOUPE - 50 : 50);
  }
  left = Math.max(8, Math.min(rr.width - LOUPE - 8, left));
  lp.style.left = left + "px";
  lp.style.top = top + "px";
  lp.hidden = false;
}

function hideLoupe() {
  const lp = $("#v-loupe");
  if (lp) lp.hidden = true;
}

function markerColor(c) {
  return c === "#111111" ? YELLOW : c;
}

function toPage(d, ev) {
  const r = d.el._ink.getBoundingClientRect();
  const box = d.el._box;
  return { x: box.x + ((ev.clientX - r.left) / r.width) * box.w, y: box.y + ((ev.clientY - r.top) / r.height) * box.h };
}

function moveDraw(d, e) {
  if (d.stretch) {
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
    const q = toPage(d, e);
    const left = d.it.x - hairpinLength(d.it) / 2;
    setHairpinLength(d.it, q.x - left);
    d.cur = hairpinEnd(d.it);
    d.moved = true;
    refreshInk(d.page);
    showLoupe(d, e.clientX, e.clientY);
    return;
  }
  if (d.move) {
    const q = toPage(d, e);
    const dx = q.x - d.start.x;
    const dy = q.y - d.start.y;
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return; // trillen telt niet
    d.cur = q;
    const it = d.item;
    if (it.t === "text") {
      it.x = +(d.orig.x + dx).toFixed(4);
      it.y = +(d.orig.y + dy).toFixed(4);
    } else it.p = d.orig.map((v, i) => +(v + (i % 2 ? dy : dx)).toFixed(4));
    d.moved = true;
    refreshInk(d.page);
    showLoupe(d, e.clientX, e.clientY);
    return;
  }
  if (d.lp && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 8) {
    clearTimeout(d.lp);
    d.lp = 0;
  }
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of events) {
    const q = toPage(d, ev);
    if (d.erase) eraseAt(d, q);
    else d.it.p.push(+q.x.toFixed(4), +q.y.toFixed(4));
  }
  if (!d.erase) refreshInk(d.page);
}

function eraseAt(d, pt) {
  const i = hitTest(d.items, pt.x, pt.y, 14 / d.pageW, d.el._aspect);
  if (i >= 0) {
    d.items.splice(i, 1);
    refreshInk(d.page);
  }
}

function endDraw(d) {
  d.done = true;
  clearTimeout(d.lp);
  hideLoupe();
  if ((d.move || d.stretch) && !d.moved) return renderToolbar();
  if (d.erase && d.items.length === d.before.length) return;
  st.undo.push({ page: d.page, before: d.before });
  saveInk(st.song.id, d.page, d.items);
  if (d.move) renderToolbar();
}

// Tweede vinger kwam erbij: het was knijpen, geen tekenen.
function abortDraw(d) {
  d.done = true;
  clearTimeout(d.lp);
  hideLoupe();
  if (d.move || d.erase || d.stretch) {
    st.ink.set(d.page, d.before);
    if (d.move || d.stretch) selectStamp(null);
  } else {
    d.items.splice(d.items.indexOf(d.it), 1);
  }
  refreshInk(d.page);
}

async function undo() {
  const u = st.undo.pop();
  if (!u) return toast("Niets om ongedaan te maken");
  st.ink.set(u.page, u.before);
  selectStamp(null);
  await saveInk(st.song.id, u.page, u.before);
  refreshInk(u.page);
}

async function clearPage() {
  const pages = [...new Set([...document.querySelectorAll("#v-pages .v-page")].map((el) => el._p))].filter((p) => (st.ink.get(p) || []).length);
  if (!pages.length) return toast("Geen krabbels op deze pagina");
  const label = pages.length > 1 ? `pagina ${pages.join(" en ")}` : `pagina ${pages[0]}`;
  if (!(await confirmDlg("Krabbels wissen?", `Alle krabbels op ${label} verdwijnen.`, "Wissen", true))) return;
  selectStamp(null);
  for (const p of pages) {
    st.undo.push({ page: p, before: st.ink.get(p).slice() });
    st.ink.set(p, []);
    await saveInk(st.song.id, p, []);
    refreshInk(p);
  }
}

// ---------- sprongen (herhalingen, D.S., coda) ----------

async function placeLink(e) {
  const hit = pageAt(e);
  if (!hit) return;
  const v = await promptDlg(`Sprong naar welke pagina? (1-${st.pages})`, "", { type: "number", okLabel: "Maken" });
  const to = parseInt(v, 10);
  if (!to || to < 1 || to > st.pages) return;
  st.song.links = st.song.links || [];
  st.song.links.push({ page: hit.page, x: +hit.x.toFixed(4), y: +hit.y.toFixed(4), to });
  await saveSong(st.song);
  setTool(null);
  toast("Sprong gemaakt. Tik erop om te springen.");
  refreshPage(hit.page);
}

async function onLinkTap(i) {
  const ln = st.song.links[i];
  if (!ln) return;
  if (st.tool === "link" || st.tool === "eraser") {
    if (await confirmDlg("Sprong verwijderen?", "", "Verwijderen", true)) {
      st.song.links.splice(i, 1);
      await saveSong(st.song);
      refreshPage(ln.page);
    }
    return;
  }
  st.returnPage = st.page;
  $("#v-return").hidden = false;
  goto(ln.to);
}

function jumpBack() {
  if (st.returnPage) goto(st.returnPage);
  st.returnPage = 0;
  $("#v-return").hidden = true;
}

// ---------- panelen: bladwijzers, metronoom, audio ----------

function closePanels() {
  const p = $("#v-panel");
  if (p) {
    p.hidden = true;
    p.dataset.kind = "";
  }
}

function togglePanel(kind) {
  const p = $("#v-panel");
  if (!p.hidden && p.dataset.kind === kind) return closePanels();
  p.dataset.kind = kind;
  p.hidden = false;
  clearTimeout(chromeTimer);
  if (kind === "marks") renderMarks(p);
  if (kind === "metro") renderMetro(p);
  if (kind === "audio") renderAudio(p);
  if (kind === "more") renderMore(p);
}

function panelHead(title) {
  return h("div", { class: "vp-head" }, h("b", {}, title), h("button", { type: "button", class: "vbtn", "aria-label": "Sluiten", onclick: closePanels, html: icon("close") }));
}

function renderMarks(p) {
  const marks = (st.song.bookmarks || []).slice().sort((a, b) => a.page - b.page);
  fill(p, 
    panelHead("Bladwijzers"),
    h(
      "div",
      { class: "vp-list" },
      marks.length
        ? marks.map((m) =>
            h(
              "div",
              { class: "vp-row" },
              h("button", { type: "button", class: "vp-mark", onclick: () => { goto(m.page); closePanels(); } }, h("span", { class: "pg" }, m.page), m.label),
              h("button", {
                type: "button",
                class: "vbtn",
                "aria-label": "Verwijderen",
                html: icon("trash"),
                onclick: async () => {
                  st.song.bookmarks = st.song.bookmarks.filter((x) => x !== m);
                  await saveSong(st.song);
                  renderMarks(p);
                },
              })
            )
          )
        : h("p", { class: "muted" }, "Nog geen bladwijzers.")
    ),
    h(
      "button",
      {
        type: "button",
        class: "btn primary block",
        onclick: async () => {
          const label = await promptDlg("Naam bladwijzer", `Pagina ${st.page}`, { placeholder: "bijv. Trio, Coda, Solo" });
          if (label == null) return;
          st.song.bookmarks = st.song.bookmarks || [];
          st.song.bookmarks.push({ page: st.page, label: label || `Pagina ${st.page}` });
          await saveSong(st.song);
          renderMarks(p);
        },
        html: icon("plus") + "<span>Deze pagina</span>",
      }
    )
  );
}

let bpmSaveTimer = 0;
function renderMetro(p) {
  const m = st.metro;
  const bpmEl = h("div", { class: "metro-bpm" }, String(m.bpm));
  const nameEl = h("div", { class: "metro-name" }, tempoName(m.bpm));
  const set = (v) => {
    m.setBpm(v);
    bpmEl.textContent = m.bpm;
    nameEl.textContent = tempoName(m.bpm);
    clearTimeout(bpmSaveTimer);
    bpmSaveTimer = setTimeout(() => {
      st.song.bpm = m.bpm;
      st.song.beats = m.beats;
      saveSong(st.song);
      updateChrome();
    }, 800);
  };
  const playBtn = h("button", {
    type: "button",
    class: "btn primary metro-play",
    html: icon(m.running ? "pause" : "play"),
    onclick: () => {
      m.toggle();
      playBtn.innerHTML = icon(m.running ? "pause" : "play");
    },
  });
  m.onBeat = (beat, accent) => {
    if (!S().metroFlash) return;
    const f = $("#v-flash");
    if (!f) return;
    f.classList.remove("on", "accent");
    void f.offsetWidth;
    f.classList.add("on");
    if (accent) f.classList.add("accent");
  };
  const beats = h(
    "select",
    { class: "field small", onchange: (e) => { m.beats = +e.target.value; set(m.bpm); } },
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 12].map((n) => h("option", { value: n, selected: n === m.beats }, n + "/4"))
  );
  fill(p, 
    panelHead("Metronoom"),
    h(
      "div",
      { class: "metro-row" },
      h("button", { type: "button", class: "round", onclick: () => set(m.bpm - 1) }, "−"),
      h("div", { class: "metro-mid" }, bpmEl, nameEl),
      h("button", { type: "button", class: "round", onclick: () => set(m.bpm + 1) }, "+")
    ),
    h("input", { type: "range", min: 30, max: 240, value: m.bpm, class: "block", oninput: (e) => set(+e.target.value) }),
    h(
      "div",
      { class: "metro-row" },
      h("button", { type: "button", class: "btn", onclick: () => { const b = m.tap(); if (b) set(b); } }, "Tik tempo"),
      beats,
      playBtn
    )
  );
}

// ---------- meespelen: opname (mp3) of YouTube ----------
//
// Bediening in een smalle balk onderin (#v-mini), zodat het blad zelf zichtbaar
// blijft: spelen, −10/+10 s, schuifbalk met tijd, A-B herhalen, tempo. Het blad
// krimpt mee (de balk bedekt niets). Koppelen en wisselen van bron gaat via ⋯
// (paneel). YouTube staat klein in een hoek (#v-yt-box), te verslepen naar een
// andere hoek; een iframe verplaatsen herlaadt hem, dus hij blijft in dat vak.
// Wegklappen schuift het vak alleen buiten beeld (de video speelt door); aan de
// rand blijft een lipje (#v-yt-tab) staan om hem terug te halen.

let audioTimer = 0;
const YT_CORNER = "muzivotheek.ytCorner";
const YT_BIG = "muzivotheek.ytBig";
const YT_HIDDEN = "muzivotheek.ytHidden";
const MINI_TOP = "muzivotheek.miniTop";

function miniAtTop() {
  try {
    return localStorage.getItem(MINI_TOP) === "1";
  } catch (e) {
    return false;
  }
}

// Greep links in de balk: slepen naar boven of onder, loslaten = daar vastzetten.
function miniGrip() {
  const grip = h("div", { class: "vm-grip", title: "Sleep naar boven of onder", "aria-hidden": "true" }, h("span", { class: "vy-dots" }));
  let start = null;
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    start = e.clientY;
    $("#v-mini").classList.add("dragging");
  });
  grip.addEventListener("pointermove", (e) => {
    if (start == null) return;
    $("#v-mini").style.translate = `0 ${e.clientY - start}px`;
  });
  const end = (e) => {
    if (start == null) return;
    start = null;
    const bar = $("#v-mini");
    bar.classList.remove("dragging");
    bar.style.translate = "";
    const r = root().getBoundingClientRect();
    const top = e.clientY < r.top + r.height / 2;
    try {
      localStorage.setItem(MINI_TOP, top ? "1" : "0");
    } catch (err) {}
    root().classList.toggle("mini-top", top);
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  return grip;
}

function player() {
  return st.src === "yt" ? st.yt : $("#v-audio-el");
}
const hasMedia = () => !!(st.song && (st.song.audioId || st.song.youtube));

function setupAudio() {
  const a = $("#v-audio-el");
  a.pause();
  if (st.audioUrl) URL.revokeObjectURL(st.audioUrl);
  st.audioUrl = null;
  st.loopA = st.loopB = null;
  a.removeAttribute("src");
  if (st.yt) st.yt.destroy();
  st.yt = null;
  const wrap = $("#v-yt-wrap");
  if (wrap) fill(wrap, h("div", { id: "v-yt-frame" }));
  st.src = st.song.audioId ? "file" : st.song.youtube ? "yt" : "file";
  if (st.song.audioId) {
    db.get("audio", st.song.audioId).then((rec) => {
      if (!rec || !st.open) return;
      st.audioUrl = URL.createObjectURL(rec.blob);
      a.src = st.audioUrl;
      a.preservesPitch = true;
    });
  }
  clearInterval(audioTimer);
  // Positie bijwerken en A-B herhalen (voor beide bronnen).
  audioTimer = setInterval(() => {
    if (!st.open) return clearInterval(audioTimer);
    const pl = player();
    if (!pl) return;
    const t = pl.currentTime;
    if (st.loopA != null && st.loopB != null && t >= st.loopB) pl.currentTime = st.loopA;
    const pos = $("#vp-pos");
    // Tijdens slepen (en even daarna, tot de speler er is) wint de vinger.
    if (pos && !pos._drag && performance.now() > (pos._hold || 0)) {
      const d = pl.duration || 0;
      if (+pos.max !== d) {
        pos.max = d;
        markLoop();
      }
      pos.value = t;
      $("#vp-cur").textContent = fmtTime(t);
      $("#vp-dur").textContent = fmtTime(d);
    }
    const play = $("#vp-play");
    if (play && play._paused !== pl.paused) {
      play._paused = pl.paused;
      play.innerHTML = icon(pl.paused ? "play" : "pause");
      play.setAttribute("aria-label", pl.paused ? "Afspelen" : "Pauze");
    }
  }, 200);
  // Volgend nummer in een afspeellijst: balk blijft open als er iets te spelen is.
  if (st.playalong) hasMedia() ? renderMini() : closeMini();
}

function ensureYouTube() {
  if (st.yt || !st.song.youtube) return;
  const yt = parseYouTube(st.song.youtube);
  if (!yt) return;
  st.yt = new YouTubePlayer($("#v-yt-frame"), yt);
  st.yt.ready.catch((e) => toast(e.message, 3000));
}

// Knop "Meespelen" bovenin: balk aan/uit; nog niets gekoppeld = eerst koppelen.
function toggleAudio() {
  if (!hasMedia()) return togglePanel("audio");
  st.playalong ? closeMini() : openMini();
}

function openMini() {
  closePanels();
  st.playalong = true;
  root().classList.add("playalong");
  root().classList.toggle("mini-top", miniAtTop());
  renderMini();
}

function closeMini() {
  stopMedia();
  st.playalong = false;
  root().classList.remove("playalong", "mini-top");
  const bar = $("#v-mini");
  if (bar) {
    bar.hidden = true;
    fill(bar);
  }
  syncYtBox();
}

// Ruimte die balken innemen, voor de plek van de video en de knoppen erboven.
function watchBars() {
  const ro = new ResizeObserver(() => {
    const r = root();
    const mini = $("#v-mini");
    r.style.setProperty("--mini-h", (mini && !mini.hidden ? mini.offsetHeight : 0) + "px");
    r.style.setProperty("--vt-h", ($("#v-top") ? $("#v-top").offsetHeight : 0) + "px");
    r.style.setProperty("--vb-h", ($("#v-bottom") ? $("#v-bottom").offsetHeight : 0) + "px");
  });
  ["#v-mini", "#v-top", "#v-bottom"].forEach((s) => $(s) && ro.observe($(s)));
}

// Video in een hoek tonen zolang de balk open is en de bron YouTube is.
function syncYtBox() {
  const box = $("#v-yt-box");
  if (!box) return;
  const tab = $("#v-yt-tab");
  const show = !!st.playalong && st.src === "yt" && !!st.yt;
  box.classList.toggle("show", show);
  let hid = false;
  try {
    hid = localStorage.getItem(YT_HIDDEN) === "1";
  } catch (e) {}
  box.classList.toggle("hid", show && hid);
  if (tab) tab.hidden = !(show && hid);
  if (!show) return;
  let corner = "tr";
  try {
    corner = localStorage.getItem(YT_CORNER) || "tr";
  } catch (e) {}
  for (const el of [box, tab]) {
    if (!el) continue;
    el.classList.remove("c-tl", "c-tr", "c-bl", "c-br");
    el.classList.add("c-" + corner);
  }
  let big = false;
  try {
    big = localStorage.getItem(YT_BIG) === "1";
  } catch (e) {}
  box.classList.toggle("big", big);
}

// Video wegklappen naar de rand of weer tonen. Het geluid loopt gewoon door.
function setYtHidden(hid) {
  try {
    localStorage.setItem(YT_HIDDEN, hid ? "1" : "0");
  } catch (e) {}
  syncYtBox();
}

// Video verslepen aan de greep; loslaten = naar de dichtstbijzijnde hoek.
// Een flink stuk over de zijrand heen slepen = wegklappen.
function ytGrip(box) {
  const grip = h("div", { class: "vy-grip", title: "Verslepen naar een andere hoek" }, h("span", { class: "vy-dots" }));
  const size = h("button", {
    type: "button",
    class: "vy-size",
    "aria-label": "Video groter of kleiner",
    html: icon("expand"),
    onclick: (e) => {
      e.stopPropagation();
      const big = !box.classList.contains("big");
      box.classList.toggle("big", big);
      try {
        localStorage.setItem(YT_BIG, big ? "1" : "0");
      } catch (e) {}
    },
  });
  const hide = h("button", {
    type: "button",
    class: "vy-size vy-hide",
    "aria-label": "Video wegklappen",
    title: "Wegklappen",
    html: icon("right"),
    onclick: (e) => {
      e.stopPropagation();
      setYtHidden(true);
    },
  });
  grip.append(size, hide);
  let start = null;
  grip.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".vy-size")) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    start = { x: e.clientX, y: e.clientY };
    box.classList.add("dragging");
  });
  grip.addEventListener("pointermove", (e) => {
    if (!start) return;
    box.style.translate = `${e.clientX - start.x}px ${e.clientY - start.y}px`;
  });
  const end = () => {
    if (!start) return;
    start = null;
    box.classList.remove("dragging");
    const b = box.getBoundingClientRect();
    const r = root().getBoundingClientRect();
    const corner = (b.top + b.height / 2 < r.top + r.height / 2 ? "t" : "b") + (b.left + b.width / 2 < r.left + r.width / 2 ? "l" : "r");
    const out = Math.max(r.left - b.left, b.right - r.right) > b.width / 3;
    box.style.translate = "";
    try {
      localStorage.setItem(YT_CORNER, corner);
    } catch (e) {}
    if (out) setYtHidden(true);
    else syncYtBox();
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  return grip;
}

function stopMedia() {
  $("#v-audio-el") && $("#v-audio-el").pause();
  st.yt && st.yt.pause();
}

// Naar een tijd springen. Tijdens slepen (final = false) loopt de video/opname
// mee; YouTube haalt dan nog niets nieuws op (allowSeekAhead), pas bij loslaten.
function seekTo(pl, t, final) {
  if (!pl) return;
  if (pl.seek) pl.seek(t, final);
  else pl.currentTime = t;
}

// A-B-stuk als gekleurd blok op de schuifbalk.
function markLoop() {
  const mark = $("#vp-loop");
  const pos = $("#vp-pos");
  if (!mark || !pos) return;
  const d = +pos.max || 0;
  if (st.loopA == null || !d) return (mark.hidden = true);
  const a = st.loopA / d;
  const b = st.loopB != null ? st.loopB / d : a;
  mark.hidden = false;
  // Zelfde rekensom als de duim van de schuifbalk (± 20 px breed).
  mark.style.left = `calc(10px + (100% - 20px) * ${a})`;
  mark.style.width = st.loopB != null ? `calc((100% - 20px) * ${b - a})` : "3px";
}

function renderMini() {
  const bar = $("#v-mini");
  if (!bar) return;
  bar.hidden = false;
  if (st.src === "yt") ensureYouTube();
  syncYtBox();
  const pl = player();
  if (!pl) {
    fill(
      bar,
      miniGrip(),
      h("span", { class: "vm-msg" }, navigator.onLine ? "Deze YouTube-link werkt niet." : "YouTube werkt alleen met internet."),
      h("button", { type: "button", class: "vbtn vm-b", "aria-label": "Instellen", onclick: () => togglePanel("audio"), html: icon("more") }),
      h("button", { type: "button", class: "vbtn vm-b", "aria-label": "Meespelen sluiten", onclick: closeMini, html: icon("close") })
    );
    return;
  }

  const play = h("button", {
    type: "button",
    id: "vp-play",
    class: "vm-play",
    "aria-label": pl.paused ? "Afspelen" : "Pauze",
    html: icon(pl.paused ? "play" : "pause"),
    onclick: () => (pl.paused ? pl.play() : pl.pause()),
  });
  play._paused = pl.paused;
  const skip = (d, label) =>
    h("button", { type: "button", class: "vbtn vm-b vm-skip", "aria-label": label, onclick: () => seekTo(pl, Math.max(0, pl.currentTime + d), true) }, (d < 0 ? "−" : "+") + Math.abs(d));

  const cur = h("span", { class: "vm-t", id: "vp-cur" }, fmtTime(pl.currentTime || 0));
  const dur = h("span", { class: "vm-t", id: "vp-dur" }, fmtTime(pl.duration || 0));
  const pos = h("input", { type: "range", id: "vp-pos", "aria-label": "Positie", min: 0, step: 0.1, max: pl.duration || 0, value: pl.currentTime || 0 });
  const tip = h("div", { class: "vm-tip", hidden: true });
  const loop = h("div", { class: "vm-loop", id: "vp-loop", hidden: true });

  // Tijd boven de vinger tonen en de video/opname meteen mee laten lopen.
  let lastSeek = 0;
  const showTip = () => {
    const d = +pos.max || 0;
    const v = +pos.value;
    tip.style.left = `calc(10px + (100% - 20px) * ${d ? v / d : 0})`;
    tip.textContent = fmtTime(v);
    cur.textContent = fmtTime(v);
  };
  const drag = () => {
    pos._drag = true;
    tip.hidden = false;
    showTip();
    const now = performance.now();
    if (now - lastSeek > (st.src === "yt" ? 200 : 50)) {
      lastSeek = now;
      seekTo(pl, +pos.value, false);
    }
  };
  const release = () => {
    if (!pos._drag) return;
    pos._drag = false;
    tip.hidden = true;
    pos._hold = performance.now() + 700;
    seekTo(pl, +pos.value, true);
  };
  pos.addEventListener("pointerdown", drag);
  pos.addEventListener("input", drag);
  pos.addEventListener("change", release);
  pos.addEventListener("pointerup", release);
  pos.addEventListener("pointercancel", release);

  const loopBtn = (label, which) =>
    h(
      "button",
      {
        type: "button",
        class: "vbtn vm-b vm-ab" + (st[which] != null ? " on" : ""),
        "aria-label": `Herhalen: punt ${label}` + (st[which] != null ? " (" + fmtTime(st[which]) + ", tik = wissen)" : ""),
        title: st[which] != null ? `${label} = ${fmtTime(st[which])} (tik = wissen)` : `Punt ${label} hier zetten`,
        onclick: () => {
          st[which] = st[which] == null ? pl.currentTime : null;
          if (which === "loopA" && st.loopA == null) st.loopB = null;
          if (st.loopA != null && st.loopB != null && st.loopB <= st.loopA) st.loopB = null;
          renderMini();
        },
      },
      label
    );

  const rates = st.src === "yt" ? [0.5, 0.75, 1, 1.25, 1.5] : [0.5, 0.6, 0.7, 0.75, 0.8, 0.9, 1, 1.1, 1.25];
  const speed = h(
    "select",
    { class: "vm-speed", "aria-label": "Tempo", onchange: (e) => (pl.playbackRate = +e.target.value) },
    rates.map((v) => h("option", { value: v, selected: Math.abs((pl.playbackRate || 1) - v) < 0.01 }, Math.round(v * 100) + "%"))
  );

  fill(
    bar,
    miniGrip(),
    h("div", { class: "vm-ctl" }, skip(-10, "10 seconden terug"), play, skip(10, "10 seconden verder")),
    h("div", { class: "vm-seek" }, cur, h("div", { class: "vm-track" }, loop, pos, tip), dur),
    h(
      "div",
      { class: "vm-ctl" },
      loopBtn("A", "loopA"),
      loopBtn("B", "loopB"),
      speed,
      h("button", { type: "button", class: "vbtn vm-b", "aria-label": "Meespelen instellen", title: "Opname of YouTube kiezen", onclick: () => togglePanel("audio"), html: icon("more") }),
      h("button", { type: "button", class: "vbtn vm-b", "aria-label": "Meespelen sluiten", title: "Sluiten (stopt)", onclick: closeMini, html: icon("close") })
    )
  );
  markLoop();
}

// Paneel: opname/YouTube koppelen en kiezen. Spelen gaat via de balk onderin.
function renderAudio(p) {
  const hasFile = !!st.song.audioId;
  const hasYt = !!st.song.youtube;
  if (!hasFile && hasYt) st.src = "yt";
  if (hasFile && !hasYt) st.src = "file";

  // Na koppelen meteen de balk openen.
  const linked = (src, msg) => {
    setupAudio();
    st.src = src;
    updateChrome();
    openMini();
    if (msg) toast(msg, 1500);
  };
  const fileIn = h("input", {
    type: "file",
    accept: "audio/*,.mp3,.m4a,.wav,.ogg",
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      await attachAudio(st.song, f);
      linked("file", "Opname gekoppeld");
    },
  });
  const setYt = async () => {
    const v = await promptDlg("YouTube-link", st.song.youtube || "", { placeholder: "https://youtu.be/…", type: "url", paste: true });
    if (v == null) return;
    if (v && !parseYouTube(v)) return toast("Dat is geen geldige YouTube-link", 3000);
    st.song.youtube = v || "";
    await saveSong(st.song);
    if (v) return linked("yt");
    setupAudio();
    updateChrome();
    renderAudio(p);
  };
  const linkRow = h(
    "div",
    { class: "vp-links" },
    fileIn,
    h("button", { type: "button", class: "btn small", onclick: () => fileIn.click(), html: icon("upload") + `<span>${hasFile ? "Andere opname" : "Opname (mp3)"}</span>` }),
    h("button", { type: "button", class: "btn small", onclick: setYt, html: icon("play") + `<span>${hasYt ? "Andere YouTube" : "YouTube-link"}</span>` }),
    h("button", {
      type: "button",
      class: "btn small",
      onclick: async () => {
        const link = await pickYouTube(st.song);
        if (!link) return;
        st.song.youtube = link;
        await saveSong(st.song);
        linked("yt", "YouTube gekoppeld");
      },
      html: icon("search") + "<span>Zoek op YouTube</span>",
    })
  );

  if (!hasFile && !hasYt) {
    fill(p, panelHead("Meespelen"), h("p", { class: "muted" }, "Koppel een opname (mp3) of een YouTube-video om mee te spelen."), linkRow);
    return;
  }

  const tabs =
    hasFile && hasYt
      ? h(
          "div",
          { class: "seg" },
          [["file", "Opname"], ["yt", "YouTube"]].map(([v, l]) =>
            h("button", {
              type: "button",
              class: st.src === v ? "on" : "",
              onclick: () => {
                if (st.src === v) return;
                stopMedia();
                st.src = v;
                st.loopA = st.loopB = null;
                renderAudio(p);
                if (st.playalong) renderMini();
              },
            }, l)
          )
        )
      : null;

  fill(
    p,
    panelHead("Meespelen"),
    tabs,
    st.playalong
      ? h("p", { class: "muted" }, "De bediening staat in de balk. Sleep de balk aan het greepje naar boven of onder, en de video aan zijn randje naar een andere hoek.")
      : h("button", { type: "button", class: "btn primary block", onclick: openMini, html: icon("play") + "<span>Meespelen</span>" }),
    linkRow
  );
}

export async function attachAudio(song, file) {
  if (song.audioId) await db.del("audio", song.audioId);
  const id = "a" + song.id;
  await db.put("audio", id, { blob: file, name: file.name, type: file.type });
  song.audioId = id;
  await saveSong(song);
}

// ---------- draaien ----------

// Zichtbare pagina('s) of alle pagina's 90° draaien in het bestand zelf.
async function rotateView(turns) {
  if (st.rotating || !st.song) return;
  st.rotating = true;
  try {
    const mode = effectiveMode();
    const last = mode === "double" ? Math.min(st.pages, st.page + 1) : st.half ? Math.min(st.pages, st.page + 1) : st.page;
    const pages = st.rotAll ? Array.from({ length: st.pages }, (_, i) => i + 1) : Array.from({ length: last - st.page + 1 }, (_, i) => st.page + i);
    const id = st.song.id;
    st.song = await rotatePages(id, pages, turns);
    const blob = await db.get("files", id);
    if (!st.open || !st.song || st.song.id !== id) return;
    st.doc.destroy();
    st.doc = await loadPdf(blob);
    for (const p of pages) {
      st.boxes.delete(p);
      st.aspects.delete(p);
      st.ink.delete(p);
    }
    clearCache();
    st.undo = [];
    selectStamp(null);
    cam.x = cam.y = 0;
    cam.z = 1;
    await render();
  } catch (e) {
    toast(e.message || "Draaien lukt niet");
  } finally {
    st.rotating = false;
  }
}

// ---------- pagina's bewerken ----------

// Volgorde, draaien, verwijderen, toevoegen. Daarna het nummer opnieuw laden.
async function editPagesView() {
  if (!st.song) return;
  closePanels();
  const id = st.song.id;
  flushGeo();
  const saved = await editPages(id, { selectPage: st.page });
  if (!saved || !st.open || !st.song || st.song.id !== id) return;
  st.song = await getSong(id);
  const blob = await db.get("files", id);
  st.doc.destroy();
  st.doc = await loadPdf(blob);
  st.pages = st.doc.numPages;
  st.page = Math.min(st.page, st.pages);
  st.half = false;
  st.boxes.clear();
  st.aspects.clear();
  st.ink.clear();
  loadGeo();
  clearCache();
  st.undo = [];
  selectStamp(null);
  cam.x = cam.y = 0;
  cam.z = 1;
  await render();
  updateChrome();
}

// ---------- scrollstand ----------

// Snelknop: gewone scrollstand aan/uit (terug naar de vorige weergave).
function toggleScrollMode() {
  if (S().viewMode === "scroll") {
    setSetting("viewMode", st.prevMode && st.prevMode !== "scroll" ? st.prevMode : "auto");
    toast("Pagina voor pagina", 1000);
  } else {
    st.prevMode = S().viewMode;
    setSetting("viewMode", "scroll");
    setSetting("halfTurn", false);
    toast("Omlaag vegen om te scrollen", 1600);
  }
  st.half = false;
  cam.z = 1;
  render();
  if ($("#v-panel") && !$("#v-panel").hidden) closePanels();
}

function toggleScrollFill() {
  setSetting("scrollFill", !S().scrollFill);
  cam.z = 1;
  cam.x = 0;
  render();
  toast(S().scrollFill ? "Schermbreed" : "Normale breedte", 1100);
}

// Rond knopje onderin (alleen icoon), alleen zichtbaar in de scrollstand: schermbreed aan/uit.
function updateScrollUi(mode = effectiveMode()) {
  const inScroll = mode === "scroll";
  const sb = root().querySelector(".v-scrollbtn");
  if (sb) sb.classList.toggle("on", inScroll);
  const pill = $("#v-scrollpill");
  if (!pill) return;
  pill.hidden = !inScroll;
  if (!inScroll) return;
  const on = !!S().scrollFill;
  fill(
    pill,
    h("button", {
      type: "button",
      class: "scrollfill" + (on ? " on" : ""),
      "aria-pressed": on ? "true" : "false",
      "aria-label": "Schermbreed",
      title: "Schermbreed",
      onclick: toggleScrollFill,
      html: icon("fitw"),
    })
  );
}

// ---------- paginanummer in beeld ----------
//
// "3 / 8" in een hoek. Slepen = verplaatsen, tikken = groter/kleiner.

const BADGE_SIZES = [15, 20, 28, 38];

function updateBadge(text) {
  const b = $("#v-badge");
  if (!b) return;
  b.hidden = !S().pageBadge;
  b.textContent = text;
  const pos = S().pageBadgePos || { x: 0.93, y: 0.86 };
  b.style.setProperty("--bx", pos.x);
  b.style.setProperty("--by", pos.y);
  b.style.fontSize = BADGE_SIZES[S().pageBadgeSize ?? 1] + "px";
}

function attachBadge(b) {
  let d = null;
  b.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    b.setPointerCapture(e.pointerId);
    d = { x: e.clientX, y: e.clientY, moved: false };
  });
  b.addEventListener("pointermove", (e) => {
    if (!d) return;
    e.stopPropagation();
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) d.moved = true;
    if (!d.moved) return;
    // Binnen het blad (zonder de meespeelbalk), zodat hij nooit onder de balk valt.
    const r = $("#v-stage").getBoundingClientRect();
    const x = Math.min(0.97, Math.max(0.03, (e.clientX - r.left) / r.width));
    const y = Math.min(0.97, Math.max(0.03, (e.clientY - r.top) / r.height));
    b.style.setProperty("--bx", x);
    b.style.setProperty("--by", y);
    d.pos = { x: +x.toFixed(3), y: +y.toFixed(3) };
  });
  const end = (e) => {
    if (!d) return;
    e.stopPropagation();
    if (d.moved && d.pos) setSetting("pageBadgePos", d.pos);
    else if (!d.moved) {
      // Tikken: volgende maat.
      setSetting("pageBadgeSize", ((S().pageBadgeSize ?? 1) + 1) % BADGE_SIZES.length);
      updateBadge(b.textContent);
    }
    d = null;
  };
  b.addEventListener("pointerup", end);
  b.addEventListener("pointercancel", end);
}

// ---------- meer-paneel ----------
//
// Compact: weergave als vier knoppen, aan/uit-dingen als tegels, zoom met − en +.

function renderMore(p) {
  const mode = S().viewMode;
  const redraw = () => renderMore(p);
  const tile = (ic, label, on, onclick) =>
    h("button", { type: "button", class: "more-tile" + (on ? " on" : ""), "aria-pressed": on ? "true" : "false", onclick, html: icon(ic) + `<span>${label}</span>` });
  const setMode = (m) => {
    setSetting("viewMode", m);
    cam.z = 1;
    st.half = false;
    if (m !== "single" && m !== "auto") setSetting("halfTurn", false);
    render();
    redraw();
  };
  const modes = h(
    "div",
    { class: "seg more-seg" },
    [["single", "single", "1"], ["double", "double", "2"], ["auto", "rotate", "Auto"], ["scroll", "vertical", "Scroll"]].map(([m, ic, l]) =>
      h("button", { type: "button", class: mode === m ? "on" : "", "aria-label": l, onclick: () => setMode(m), html: icon(ic) + `<span>${l}</span>` })
    )
  );
  const toggleHalf = () => {
    const on = !S().halfTurn;
    setSetting("halfTurn", on);
    st.half = false;
    if (on) {
      if (effectiveMode() !== "single") setSetting("viewMode", "single");
      cam.z = 1;
      if (st.page < st.pages) st.half = true;
    }
    render();
    redraw();
  };
  // Halve stap hier (of op de vorige pagina) uitgezet? Tegel om hem terug te zetten.
  const skipP = !S().halfTurn ? 0 : halfSkipped(st.page) ? st.page : !st.half && halfSkipped(st.page - 1) ? st.page - 1 : 0;
  const tiles = h(
    "div",
    { class: "more-grid" },
    tile("half", "Halve pagina", S().halfTurn, toggleHalf),
    skipP ? tile("undo", `Half terug (p. ${skipP})`, false, () => { closePanels(); restoreHalf(skipP); }) : null,
    mode === "scroll" ? tile("fitw", "Schermbreed", !!S().scrollFill, () => { toggleScrollFill(); redraw(); }) : null,
    S().halfTurn ? tile("repeat", "Helften wisselen", false, () => { setSetting("halfOrder", S().halfOrder === "nextTop" ? "curTop" : "nextTop"); if (st.page < st.pages) st.half = true; render(); }) : null,
    tile("info", "Pagina­nummer", S().pageBadge, () => { setSetting("pageBadge", !S().pageBadge); updateBadge($("#v-count").textContent); if (S().pageBadge) toast("Sleep om te verplaatsen, tik voor groter", 2500); redraw(); }),
    tile("crop", "Randen weg", S().autoCrop, () => { setSetting("autoCrop", !S().autoCrop); clearCache(); render(); redraw(); }),
    tile("moon", "Nacht", S().nightSheet, () => { setSetting("nightSheet", !S().nightSheet); render(); redraw(); }),
    tile("pen", "Krabbels", S().showNotes, () => { setSetting("showNotes", !S().showNotes); document.querySelectorAll("#v-pages .v-page").forEach(drawPageInk); redraw(); }),
    tile("bolt", "Sneltoets", S().quickSong === st.song.id, () => { toggleQuick(); redraw(); })
  );
  const turn = h(
    "div",
    { class: "more-row" },
    h("button", { type: "button", class: "round", "aria-label": "Linksom draaien", onclick: () => rotateView(-1), html: icon("turnL") }),
    h("span", { class: "more-label" }, st.rotAll && st.pages > 1 ? "Draaien: alles" : "Draaien"),
    h("button", { type: "button", class: "round", "aria-label": "Rechtsom draaien", onclick: () => rotateView(1), html: icon("turnR") })
  );
  const zoom = h(
    "div",
    { class: "more-row" },
    h("button", { type: "button", class: "round", "aria-label": "Kleiner", onclick: () => zoomCenter(1 / 1.25) }, "−"),
    h("span", { class: "more-label" }, "Grootte"),
    h("button", { type: "button", class: "round", "aria-label": "Groter", onclick: () => zoomCenter(1.25) }, "+")
  );
  const actions = h(
    "div",
    { class: "more-grid" },
    tile("right", "Naar pagina", false, async () => {
      const n = await promptDlg(`Naar pagina (1-${st.pages})`, "", { type: "number" });
      if (n) goto(parseInt(n, 10));
    }),
    tile("expand", "Volledig scherm", appIsFullscreen(), () => {
      document.fullscreenElement ? document.exitFullscreen().catch(() => {}) : enterFullscreen();
      setTimeout(redraw, 400);
    }),
    tile("edit", "Gegevens", false, () => {
      closePanels();
      document.dispatchEvent(new CustomEvent("edit-song", { detail: { id: st.song.id, onSaved: async () => { st.song = await getSong(st.song.id); updateChrome(); setupAudio(); } } }));
    })
  );
  const turnAll = st.pages > 1 ? h("div", { class: "more-grid" }, tile("copy", "Draai alle pagina's", !!st.rotAll, () => { st.rotAll = !st.rotAll; redraw(); })) : null;
  fill(p, panelHead("Weergave"), modes, tiles, turn, turnAll, zoom, actions);
}

export const viewerOpen = () => st.open;
