// Pagina's van een nummer bewerken: volgorde (vasthouden en slepen), draaien,
// verwijderen en toevoegen. Alles gebeurt eerst op een werkkopie; pas bij
// "Opslaan" wordt de PDF opnieuw opgebouwd (zie rebuildPages in library.js).
//
// Grootte: −/+ (of knijpen, of Ctrl+scrollwiel) in stappen tot één pagina per rij.
// Groot bekijken: vergrootglas op een pagina of dubbeltik; daar vegen naar vorige/volgende.

import { getSong, rebuildPages } from "./library.js";
import { db } from "./db.js";
import { loadPdf, renderPage } from "./pdf.js";
import { imagesToPdf, isImageFile } from "./imgpdf.js";
import { settings, setSetting } from "./settings.js";
import { $, h, fill, toast, confirmDlg } from "./ui.js";
import { icon } from "./icons.js";

let addPicker = null; // (song, onFiles) => void — gezet door app.js (foto's, telefoon of PDF)
export function setAddPicker(fn) {
  addPicker = fn;
}

let openNow = false;
export const pagesOpen = () => openNow;

const LONG_PRESS = 280; // ms vasthouden voordat slepen begint (aanraken)
const DOUBLE_TAP = 350; // ms tussen twee tikken = groot bekijken
// Grootte-stappen: minimale breedte van een pagina in het raster (laatste = één per rij).
const LEVELS = ["110px", "160px", "240px", "360px", "100%"];
const LEVEL_NAMES = ["heel klein", "klein", "middel", "groot", "één per rij"];
const MAX_RES = 1200; // px: scherper heeft geen zin en kost geheugen

// Canvas (of plaatje) een aantal kwartslagen draaien naar een nieuw canvas.
function rotated(src, turns) {
  const t = ((turns % 4) + 4) % 4;
  const w = src.naturalWidth || src.width;
  const hh = src.naturalHeight || src.height;
  const out = document.createElement("canvas");
  out.width = t % 2 ? hh : w;
  out.height = t % 2 ? w : hh;
  const c = out.getContext("2d");
  c.translate(out.width / 2, out.height / 2);
  c.rotate((t * Math.PI) / 2);
  c.drawImage(src, -w / 2, -hh / 2);
  return out;
}
const toUrl = (cv) => new Promise((r) => cv.toBlob((b) => r(b ? URL.createObjectURL(b) : null), "image/jpeg", 0.85));
async function loadImg(url) {
  const im = new Image();
  im.src = url;
  await im.decode();
  return im;
}

// Opent het scherm. selectPage: deze pagina meteen geselecteerd (vanuit de lezer).
// intro: uitleg bovenaan (bijv. na foto's samenvoegen). Geeft true terug als er is opgeslagen.
export async function editPages(songId, { selectPage = 0, intro = "" } = {}) {
  if (openNow) return false;
  const song = await getSong(songId);
  if (!song) return toast("Nummer niet gevonden"), false;
  const blob = await db.get("files", songId);
  if (!blob) return toast("PDF ontbreekt"), false;

  // Bronnen: 0 = het huidige bestand, daarna toegevoegde PDF's.
  const sources = [{ blob, doc: await loadPdf(blob) }];
  let nextKey = 1;
  const mk = (src, page) => ({ key: nextKey++, src, page, turns: 0 });
  let items = Array.from({ length: sources[0].doc.numPages }, (_, i) => mk(0, i + 1));
  const original = items.map((x) => x.key).join(",");
  let sel = new Set(selectPage ? [items[selectPage - 1]?.key].filter(Boolean) : []);
  const undoStack = []; // werkkopieën voor "ongedaan maken"
  const itemOf = (key) => items.find((x) => x.key === key);
  const indexOf = (key) => items.findIndex((x) => x.key === key);

  const snapshot = () => {
    undoStack.push({ items: items.map((x) => ({ ...x })), sel: new Set(sel) });
    if (undoStack.length > 50) undoStack.shift();
  };
  const changed = () => items.map((x) => x.key).join(",") !== original || items.some((x) => x.turns % 4 !== 0);

  // ---------- opbouw ----------
  const titleEl = h("div", { class: "pg-title" }, h("b", {}, "Pagina's"), h("small", {}, song.title));
  const undoBtn = h("button", { type: "button", class: "icon-btn", "aria-label": "Ongedaan maken", html: icon("undo"), onclick: () => undo() });
  const saveBtn = h("button", { type: "button", class: "btn primary", onclick: () => save() }, "Opslaan");
  const head = h(
    "div",
    { class: "pg-head" },
    h("button", { type: "button", class: "icon-btn", "aria-label": "Sluiten", html: icon("close"), onclick: () => close(false) }),
    titleEl,
    undoBtn,
    saveBtn
  );
  const hint = h("p", { class: "pg-hint" });
  const smallerBtn = h("button", { type: "button", class: "pg-zbtn", "aria-label": "Kleiner", html: icon("zoomOut"), onclick: () => setLevel(level - 1) });
  const biggerBtn = h("button", { type: "button", class: "pg-zbtn", "aria-label": "Groter", html: icon("zoomIn"), onclick: () => setLevel(level + 1) });
  const zoom = h("div", { class: "pg-zoomctl", role: "group", "aria-label": "Grootte" }, smallerBtn, h("span", {}, "Grootte"), biggerBtn);
  const tools = h("div", { class: "pg-tools" }, hint, zoom);
  const introEl = intro ? h("p", { class: "pg-intro" }, intro) : null;
  const grid = h("div", { class: "pg-grid" });
  // Altijd zichtbaar, als laatste tegel: nieuwe pagina's komen achteraan.
  const addTile = h("button", {
    type: "button",
    class: "pg-add",
    disabled: addPicker ? null : true,
    onclick: () => add(),
    html: icon("plus") + "<span>Pagina's toevoegen</span><small>foto, scan of PDF</small>",
  });
  const scroller = h("div", { class: "pg-scroll" }, introEl, tools, grid);
  const bar = h("div", { class: "pg-bar" });
  const root = h("div", { class: "pg-org", role: "dialog", "aria-modal": "true", "aria-label": `Pagina's van ${song.title}` }, head, scroller, bar);
  document.body.append(root);
  openNow = true;
  window.history.pushState({ pages: true }, "");
  requestAnimationFrame(() => root.classList.add("show"));

  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  let closing = false;
  let saved = false;

  const onPop = async () => {
    if (!openNow) return;
    if (pv) return closePreview(true); // terug vanuit groot bekijken
    if (closing) return finish();
    // Terugknop van het apparaat: bij wijzigingen eerst vragen.
    if (changed() && !saved) {
      window.history.pushState({ pages: true }, "");
      if (await confirmDlg("Wijzigingen weggooien?", "De pagina's blijven zoals ze waren.", "Weggooien", true)) close(true);
      return;
    }
    finish();
  };
  window.addEventListener("popstate", onPop);

  async function close(force) {
    if (!force && changed() && !saved && !(await confirmDlg("Wijzigingen weggooien?", "De pagina's blijven zoals ze waren.", "Weggooien", true))) return;
    closing = true;
    window.history.back();
  }
  function finish() {
    openNow = false;
    window.removeEventListener("popstate", onPop);
    document.removeEventListener("keydown", onPreviewKey, true);
    window.removeEventListener("resize", onResize);
    root.classList.remove("show");
    setTimeout(() => root.remove(), 180);
    for (const s of sources) s.doc.destroy();
    for (const v of imgs.values()) URL.revokeObjectURL(v.url);
    imgs.clear();
    resolveDone(saved);
  }

  // ---------- grootte ----------
  let level = Math.max(0, Math.min(LEVELS.length - 1, settings().pagesSize ?? 1));
  function applyLevel() {
    grid.style.setProperty("--pg-min", LEVELS[level]);
    grid.classList.toggle("one", level === LEVELS.length - 1);
    smallerBtn.disabled = level === 0;
    biggerBtn.disabled = level === LEVELS.length - 1;
    zoom.title = "Grootte: " + LEVEL_NAMES[level];
  }
  // anchorKey: deze pagina blijft in beeld (anders de pagina midden in beeld).
  function setLevel(n, anchorKey = null) {
    n = Math.max(0, Math.min(LEVELS.length - 1, n));
    if (n === level) return;
    const anchor = anchorKey ?? keyAtCenter();
    level = n;
    setSetting("pagesSize", n);
    applyLevel();
    needRes = computeRes();
    for (const it of items) ensureImg(it.key);
    if (anchor) tiles.get(anchor)?.scrollIntoView({ block: "center" });
  }
  function keyAtCenter() {
    const r = scroller.getBoundingClientRect();
    return keyAt(r.left + r.width / 2, r.top + r.height / 2);
  }
  function keyAt(x, y) {
    let best = null;
    let bestD = Infinity;
    for (const [k, el] of tiles) {
      const r = el.getBoundingClientRect();
      const d = Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y);
      if (d < bestD) (bestD = d), (best = k);
    }
    return best;
  }

  // ---------- plaatjes ----------
  // Per pagina een JPEG (blob-URL) op de resolutie die de huidige grootte nodig heeft.
  // Draaien draait het bestaande plaatje; groter maken tekent de pagina opnieuw.
  const imgs = new Map(); // key -> { url, res, turns }
  const jobs = new Set(); // keys die gecontroleerd moeten worden
  let working = false;
  let needRes = 400;
  function computeRes() {
    const t = grid.querySelector(".pg-thumb");
    const w = t && t.clientWidth ? t.clientWidth : 160;
    return Math.min(MAX_RES, Math.max(300, Math.ceil((w * (window.devicePixelRatio || 1)) / 150) * 150));
  }
  function ensureImg(key) {
    jobs.add(key);
    work();
  }
  async function work() {
    if (working) return;
    working = true;
    try {
      while (jobs.size && openNow) {
        // Eerst alleen-draaien (snel), dan wat in beeld is, dan de rest.
        const list = [...jobs];
        const view = scroller.getBoundingClientRect();
        const inView = (k) => {
          const el = tiles.get(k);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.bottom > view.top - 200 && r.top < view.bottom + 200;
        };
        const key =
          list.find((k) => imgs.get(k) && imgs.get(k).res >= needRes) ?? list.find(inView) ?? list[0];
        jobs.delete(key);
        try {
          await job(key);
        } catch (e) {
          console.warn(e);
        }
      }
    } finally {
      working = false;
    }
  }
  async function job(key) {
    const it = itemOf(key);
    if (!it) return;
    const have = imgs.get(key);
    if (have && have.res >= needRes && have.turns === it.turns) return;
    const turns = it.turns;
    let cv;
    let res;
    if (have && have.res >= needRes) {
      cv = rotated(await loadImg(have.url), turns - have.turns);
      res = have.res;
    } else {
      res = needRes;
      cv = rotated(await renderPage(sources[it.src].doc, it.page, res), turns);
    }
    const url = await toUrl(cv);
    if (!url) return;
    if (!openNow) return URL.revokeObjectURL(url);
    imgs.set(key, { url, res, turns });
    const im = tiles.get(key)?.querySelector("img");
    if (im) im.src = url;
    if (have) setTimeout(() => URL.revokeObjectURL(have.url), 1000);
    if (pv && pv.key === key && !pv.big) showPreviewImage();
    // Intussen opnieuw gedraaid? Dan nog een keer.
    const now = itemOf(key);
    if (now && now.turns !== turns) jobs.add(key);
  }

  // ---------- tekenen ----------
  const tiles = new Map(); // key -> element
  function tileFor(it) {
    let el = tiles.get(it.key);
    if (!el) {
      const key = it.key;
      el = h(
        "div",
        { class: "pg-tile", dataset: { key }, tabindex: 0 },
        h("div", { class: "pg-thumb" }, h("img", { class: "pg-img", alt: "", draggable: "false" })),
        h("span", { class: "pg-num" }),
        h("span", { class: "pg-check", html: icon("check") }),
        h("button", {
          type: "button",
          class: "pg-zoom",
          "aria-label": "Groot bekijken",
          html: icon("zoomIn"),
          onclick: (e) => {
            e.stopPropagation();
            openPreview(key);
          },
        }),
        h("button", {
          type: "button",
          class: "pg-turn",
          "aria-label": "Rechtsom draaien",
          html: icon("turnR"),
          onclick: (e) => {
            e.stopPropagation();
            turn([key], 1);
          },
        })
      );
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle(key);
        }
      });
      tiles.set(key, el);
      const have = imgs.get(key);
      if (have) el.querySelector("img").src = have.url;
    }
    return el;
  }

  function draw() {
    const list = items.map((it, i) => {
      const el = tileFor(it);
      el.querySelector(".pg-num").textContent = i + 1;
      el.classList.toggle("sel", sel.has(it.key));
      el.classList.toggle("is-new", it.src > 0);
      el.setAttribute("aria-label", `Pagina ${i + 1}${sel.has(it.key) ? ", geselecteerd" : ""}`);
      return el;
    });
    for (const [k, el] of tiles) if (!itemOf(k)) tiles.delete(k), el.remove();
    // Alleen verplaatsen wat nodig is (anders knippert het tijdens slepen).
    list.forEach((el, i) => {
      if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
    });
    if (grid.lastElementChild !== addTile) grid.append(addTile);
    hint.textContent =
      items.length > 1 ? "Tik = kiezen · dubbeltik of 🔍 = groot bekijken · vasthouden en slepen = verplaatsen" : "Tik = kiezen · dubbeltik of 🔍 = groot bekijken";
    undoBtn.disabled = !undoStack.length;
    // Niets veranderd: "Klaar" (sluit). Wel veranderd: "Opslaan".
    saveBtn.textContent = changed() ? "Opslaan" : "Klaar";
    saveBtn.disabled = !items.length;
    drawBar();
    for (const it of items) {
      const have = imgs.get(it.key);
      if (!have || have.res < needRes || have.turns !== it.turns) ensureImg(it.key);
    }
    if (pv) drawPreview();
  }

  const actBtn = (ic, label, onclick, opts = {}) =>
    h("button", { type: "button", class: "pg-act" + (opts.danger ? " danger" : ""), disabled: opts.disabled || null, onclick, html: icon(ic) + `<span>${label}</span>` });

  function drawBar() {
    const n = sel.size;
    if (!n) {
      fill(bar, items.length > 1 ? actBtn("check", "Alles selecteren", () => { sel = new Set(items.map((x) => x.key)); draw(); }) : null);
      return;
    }
    const idx = items.map((x, i) => (sel.has(x.key) ? i : -1)).filter((i) => i >= 0);
    fill(
      bar,
      h("button", { type: "button", class: "pg-count", "aria-label": "Selectie opheffen", onclick: () => { sel.clear(); draw(); }, html: icon("close") + `<span>${n}</span>` }),
      actBtn("turnL", "Linksom", () => turn([...sel], -1)),
      actBtn("turnR", "Rechtsom", () => turn([...sel], 1)),
      actBtn("left", "Eerder", () => move(-1), { disabled: idx[0] === 0 }),
      actBtn("right", "Later", () => move(1), { disabled: idx[idx.length - 1] === items.length - 1 }),
      actBtn("trash", "Verwijderen", () => remove(), { danger: true })
    );
  }

  // ---------- acties ----------
  function toggle(key) {
    sel.has(key) ? sel.delete(key) : sel.add(key);
    draw();
  }
  function turn(keys, dir) {
    snapshot();
    for (const it of items) if (keys.includes(it.key)) it.turns = (it.turns + dir + 4) % 4;
    draw();
  }
  // Pagina's één plek naar voren (-1) of naar achteren (+1). Standaard: de selectie.
  function move(dir, keys = sel) {
    snapshot();
    const order = dir < 0 ? items.map((_, i) => i) : items.map((_, i) => items.length - 1 - i);
    for (const i of order) {
      const j = i + dir;
      if (!keys.has(items[i].key) || j < 0 || j >= items.length || keys.has(items[j].key)) continue;
      [items[i], items[j]] = [items[j], items[i]];
    }
    draw();
    if (!pv) grid.querySelector(".pg-tile.sel")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function remove(keys = sel) {
    if (keys.size >= items.length) return toast("Er moet minstens één pagina overblijven. Verwijder anders het hele nummer.", 3500), false;
    snapshot();
    const n = keys.size;
    const gone = new Set(keys);
    items = items.filter((x) => !gone.has(x.key));
    for (const k of gone) sel.delete(k);
    draw();
    toast(`${n} ${n === 1 ? "pagina" : "pagina's"} weg`, 3000, { label: "Ongedaan maken", run: undo });
    return true;
  }
  function undo() {
    const last = undoStack.pop();
    if (!last) return;
    items = last.items;
    sel = last.sel;
    draw();
  }
  // Nieuwe pagina's komen achteraan (waar de +-tegel staat) en zijn daarna geselecteerd,
  // zodat je ze meteen met "Eerder" of slepen op hun plek zet.
  function add() {
    if (!addPicker) return;
    addPicker(song, async (files) => {
      const photos = files.filter((f) => isImageFile(f) && !/pdf/i.test(f.type || ""));
      const pdfs = files.filter((f) => !photos.includes(f));
      const blobs = [...pdfs];
      try {
        if (photos.length) blobs.push(await imagesToPdf(photos.sort((a, b) => (a.name || "").localeCompare(b.name || "", "nl", { numeric: true }))));
        const fresh = [];
        for (const b of blobs) {
          const doc = await loadPdf(b);
          sources.push({ blob: b, doc });
          const src = sources.length - 1;
          for (let p = 1; p <= doc.numPages; p++) fresh.push(mk(src, p));
        }
        if (!fresh.length || !openNow) return;
        snapshot();
        items.push(...fresh);
        sel = new Set(fresh.map((x) => x.key));
        draw();
        tiles.get(fresh[0].key)?.scrollIntoView({ block: "center", behavior: "smooth" });
        toast(`${fresh.length} ${fresh.length === 1 ? "pagina" : "pagina's"} achteraan toegevoegd. Sleep ze naar de goede plek of tik op "Eerder".`, 4000);
      } catch (e) {
        toast(e.message || "Toevoegen lukt niet", 4000);
      }
    });
  }

  async function save() {
    if (!items.length) return;
    if (!changed()) return close(true);
    saveBtn.disabled = true;
    const prog = $("#progress");
    if (prog) {
      prog.hidden = false;
      prog.querySelector("span").textContent = "Pagina's opslaan…";
      prog.querySelector("i").style.width = "60%";
    }
    try {
      await rebuildPages(
        songId,
        items.map(({ src, page, turns }) => ({ src, page, turns })),
        sources.slice(1).map((s) => s.blob)
      );
      saved = true;
      toast("Pagina's opgeslagen");
      close(true);
    } catch (e) {
      toast(e.message || "Opslaan lukt niet", 4000);
      saveBtn.disabled = false;
    } finally {
      if (prog) prog.hidden = true;
    }
  }

  // ---------- groot bekijken ----------
  // Eén pagina schermvullend. Vegen of pijlen = vorige/volgende; onderin dezelfde acties.
  let pv = null; // { key, el, label, img, prev, next, bar, token, shown, big }
  function openPreview(key) {
    if (pv || !itemOf(key)) return;
    const img = h("div", { class: "pg-pv-img" });
    const prev = h("button", { type: "button", class: "pg-pv-nav prev", "aria-label": "Vorige pagina", html: icon("left"), onclick: () => step(-1) });
    const next = h("button", { type: "button", class: "pg-pv-nav next", "aria-label": "Volgende pagina", html: icon("right"), onclick: () => step(1) });
    const stage = h("div", { class: "pg-pv-stage" }, img, prev, next);
    const label = h("div", { class: "pg-pv-label" });
    const pbar = h("div", { class: "pg-bar pg-pv-bar" });
    const el = h(
      "div",
      { class: "pg-pv", role: "dialog", "aria-label": "Pagina groot bekijken" },
      h("div", { class: "pg-pv-head" }, h("button", { type: "button", class: "icon-btn", "aria-label": "Terug naar overzicht", html: icon("back"), onclick: () => closePreview(false) }), label, h("span", { class: "pg-pv-sp" })),
      stage,
      pbar
    );
    // Vegen: horizontaal schuiven = vorige/volgende.
    let sw = null;
    stage.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      sw = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    stage.addEventListener("pointerup", (e) => {
      if (!sw || sw.id !== e.pointerId) return;
      const dx = e.clientX - sw.x;
      const dy = e.clientY - sw.y;
      sw = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    });
    stage.addEventListener("pointercancel", () => (sw = null));
    root.append(el);
    pv = { key, el, label, img, prev, next, bar: pbar, token: 0, shown: "", big: false };
    window.history.pushState({ pages: true, preview: true }, "");
    document.addEventListener("keydown", onPreviewKey, true);
    requestAnimationFrame(() => el.classList.add("show"));
    drawPreview();
  }
  function closePreview(fromPop) {
    if (!pv) return;
    if (!fromPop) return window.history.back(); // onPop sluit hem
    const { el, key } = pv;
    pv = null;
    document.removeEventListener("keydown", onPreviewKey, true);
    el.classList.remove("show");
    setTimeout(() => el.remove(), 160);
    tiles.get(key)?.scrollIntoView({ block: "nearest" });
  }
  function onPreviewKey(e) {
    if (!pv || document.querySelector(".dlg-back")) return;
    if (e.key === "ArrowLeft" || e.key === "PageUp") step(-1);
    else if (e.key === "ArrowRight" || e.key === "PageDown") step(1);
    else if (e.key === "Escape") closePreview(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function step(dir) {
    const i = indexOf(pv.key) + dir;
    if (i < 0 || i >= items.length) return;
    pv.key = items[i].key;
    drawPreview();
  }
  function drawPreview() {
    const i = indexOf(pv.key);
    if (i < 0) return closePreview(false);
    const one = new Set([pv.key]);
    pv.label.textContent = `Pagina ${i + 1} van ${items.length}`;
    pv.prev.disabled = i === 0;
    pv.next.disabled = i === items.length - 1;
    fill(
      pv.bar,
      actBtn("turnL", "Linksom", () => turn([pv.key], -1)),
      actBtn("turnR", "Rechtsom", () => turn([pv.key], 1)),
      actBtn("left", "Eerder", () => move(-1, one), { disabled: i === 0 }),
      actBtn("right", "Later", () => move(1, one), { disabled: i === items.length - 1 }),
      actBtn("trash", "Verwijderen", () => {
        // Daarna de volgende pagina tonen (of de vorige als dit de laatste was).
        const k = pv.key;
        const nb = items[i + 1] || items[i - 1];
        if (nb) pv.key = nb.key;
        if (!remove(new Set([k]))) pv.key = k;
      }, { danger: true })
    );
    const it = items[i];
    const state = it.key + ":" + it.turns;
    if (pv.shown === state) return;
    pv.shown = state;
    pv.big = false;
    showPreviewImage();
    renderBig(it);
  }
  // Meteen het plaatje uit het overzicht tonen; de scherpe versie volgt.
  function showPreviewImage() {
    const have = imgs.get(pv.key);
    const it = itemOf(pv.key);
    if (!have || !it || have.turns !== it.turns) return;
    fill(pv.img, h("img", { src: have.url, alt: "" }));
  }
  async function renderBig(it) {
    const token = ++pv.token;
    const r = pv.img.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.min(2000, Math.max(600, Math.round((it.turns % 2 ? r.height : r.width) * dpr)));
    try {
      const cv = rotated(await renderPage(sources[it.src].doc, it.page, w), it.turns);
      if (!pv || token !== pv.token) return;
      pv.big = true;
      fill(pv.img, cv);
    } catch (e) {
      console.warn(e);
    }
  }

  // ---------- tikken, slepen en knijpen ----------
  // Aanraken: kort tikken = selecteren; dubbeltik = groot bekijken; even vasthouden en dan
  // schuiven = verplaatsen; meteen schuiven = gewoon scrollen; met twee vingers knijpen =
  // grootte. Muis: klikken = selecteren, dubbelklik = groot, slepen = verplaatsen.
  let press = null;
  let drag = null;
  let lastTap = null;

  grid.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || drag) return;
    if (press && press.id !== e.pointerId) return cancelPress(); // tweede vinger: knijpen
    const tile = e.target.closest(".pg-tile");
    if (!tile || e.target.closest("button")) return;
    press = { id: e.pointerId, tile, key: +tile.dataset.key, x: e.clientX, y: e.clientY, mouse: e.pointerType === "mouse", timer: 0 };
    if (!press.mouse && items.length > 1) press.timer = setTimeout(() => startDrag(e.clientX, e.clientY), LONG_PRESS);
  });

  grid.addEventListener("pointermove", (e) => {
    if (drag && e.pointerId === drag.id) return dragMove(e.clientX, e.clientY);
    if (!press || e.pointerId !== press.id) return;
    const d = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    if (press.mouse && d > 6 && items.length > 1) startDrag(e.clientX, e.clientY);
    else if (!press.mouse && d > 10) cancelPress(); // scrollen
  });

  const endPointer = (e) => {
    if (drag && e.pointerId === drag.id) return endDrag();
    if (!press || e.pointerId !== press.id) return;
    const key = press.key;
    const wasTap = e.type === "pointerup";
    cancelPress();
    if (!wasTap) return;
    const now = Date.now();
    if (lastTap && lastTap.key === key && now - lastTap.t < DOUBLE_TAP) {
      // Dubbeltik: de eerste tik (selecteren) terugdraaien en groot bekijken.
      lastTap = null;
      toggle(key);
      openPreview(key);
    } else {
      lastTap = { key, t: now };
      toggle(key);
    }
  };
  grid.addEventListener("pointerup", endPointer);
  grid.addEventListener("pointercancel", (e) => {
    if (drag && e.pointerId === drag.id) return endDrag();
    cancelPress();
  });
  // Tijdens slepen mag de pagina niet gaan scrollen.
  grid.addEventListener("touchmove", (e) => drag && e.cancelable && e.preventDefault(), { passive: false });
  grid.addEventListener("contextmenu", (e) => e.preventDefault());

  // Knijpen met twee vingers: grootte in stappen.
  let pinch = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scroller.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 2 || drag) return;
      cancelPress();
      const t = e.touches;
      pinch = { d: dist(t), level, anchor: keyAt((t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2) };
    },
    { passive: true }
  );
  scroller.addEventListener(
    "touchmove",
    (e) => {
      if (!pinch || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const steps = Math.round(Math.log(dist(e.touches) / pinch.d) / Math.log(1.6));
      setLevel(pinch.level + steps, pinch.anchor);
    },
    { passive: false }
  );
  scroller.addEventListener("touchend", (e) => e.touches.length < 2 && (pinch = null));
  scroller.addEventListener("touchcancel", () => (pinch = null));
  // Computer: Ctrl + scrollwiel (of knijpen op het touchpad).
  let wheelAt = 0;
  scroller.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const now = Date.now();
      if (now - wheelAt < 250) return;
      wheelAt = now;
      setLevel(level + (e.deltaY < 0 ? 1 : -1), keyAt(e.clientX, e.clientY));
    },
    { passive: false }
  );

  function cancelPress() {
    if (press) clearTimeout(press.timer);
    press = null;
  }

  function startDrag(x, y) {
    if (!press) return;
    const { tile, key, id } = press;
    cancelPress();
    snapshot();
    const r = tile.getBoundingClientRect();
    const ghost = tile.cloneNode(true);
    ghost.classList.add("pg-ghost");
    Object.assign(ghost.style, { width: r.width + "px", height: r.height + "px", left: r.left + "px", top: r.top + "px" });
    root.append(ghost);
    tile.classList.add("pg-hole");
    try {
      grid.setPointerCapture(id);
    } catch {}
    if (navigator.vibrate) navigator.vibrate(12);
    drag = { id, key, tile, ghost, dx: x - r.left, dy: y - r.top, x, y, raf: 0 };
    autoScroll();
  }

  function dragMove(x, y) {
    drag.x = x;
    drag.y = y;
    drag.ghost.style.left = x - drag.dx + "px";
    drag.ghost.style.top = y - drag.dy + "px";
    // Doelplek: de tegel onder de vinger; links van het midden = ervoor, rechts = erna
    // (één per rij: boven het midden = ervoor, eronder = erna).
    const from = indexOf(drag.key);
    const oneRow = level === LEVELS.length - 1;
    let to = -1;
    for (const [i, it] of items.entries()) {
      if (it.key === drag.key) continue;
      const r = tiles.get(it.key).getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const before = oneRow ? y < r.top + r.height / 2 : x < r.left + r.width / 2;
        to = before ? i : i + 1;
        break;
      }
    }
    if (to < 0) return;
    if (to > from) to--;
    if (to === from) return;
    const [m] = items.splice(from, 1);
    items.splice(to, 0, m);
    draw();
  }

  // Meescrollen als je bij de boven- of onderrand sleept.
  function autoScroll() {
    if (!drag) return;
    const r = scroller.getBoundingClientRect();
    const edge = 70;
    let v = 0;
    if (drag.y < r.top + edge) v = -Math.ceil((r.top + edge - drag.y) / 6);
    else if (drag.y > r.bottom - edge) v = Math.ceil((drag.y - (r.bottom - edge)) / 6);
    if (v) {
      scroller.scrollTop += v;
      dragMove(drag.x, drag.y);
    }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function endDrag() {
    cancelAnimationFrame(drag.raf);
    drag.ghost.remove();
    drag.tile.classList.remove("pg-hole");
    // Niets verplaatst: geen lege stap in "ongedaan maken".
    const last = undoStack[undoStack.length - 1];
    if (last && last.items.map((x) => x.key).join(",") === items.map((x) => x.key).join(",")) undoStack.pop();
    drag = null;
    draw();
  }

  // Tablet gedraaid of venster groter: zo nodig scherper tekenen.
  let resizeT = 0;
  const onResize = () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (!openNow) return;
      needRes = computeRes();
      for (const it of items) ensureImg(it.key);
    }, 300);
  };
  window.addEventListener("resize", onResize);

  applyLevel();
  draw();
  needRes = computeRes();
  draw();
  if (sel.size) requestAnimationFrame(() => grid.querySelector(".pg-tile.sel")?.scrollIntoView({ block: "center" }));
  return done;
}
