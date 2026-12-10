// Pagina's van een nummer bewerken: volgorde (vasthouden en slepen), draaien,
// verwijderen en toevoegen. Alles gebeurt eerst op een werkkopie; pas bij
// "Opslaan" wordt de PDF opnieuw opgebouwd (zie rebuildPages in library.js).

import { getSong, rebuildPages } from "./library.js";
import { db } from "./db.js";
import { loadPdf, renderPage } from "./pdf.js";
import { imagesToPdf, isImageFile } from "./imgpdf.js";
import { $, h, fill, toast, confirmDlg } from "./ui.js";
import { icon } from "./icons.js";

let addPicker = null; // (song, onFiles) => void — gezet door app.js (PDF, foto's of telefoon)
export function setAddPicker(fn) {
  addPicker = fn;
}

let openNow = false;
export const pagesOpen = () => openNow;

const THUMB_W = 260;
const LONG_PRESS = 280; // ms vasthouden voordat slepen begint (aanraken)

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
  const thumbs = new Map(); // "src:page" -> canvas (onrotated)

  const snapshot = () => {
    undoStack.push({ items: items.map((x) => ({ ...x })), sel: new Set(sel) });
    if (undoStack.length > 50) undoStack.shift();
  };
  const changed = () => items.map((x) => x.key).join(",") !== original || items.some((x) => x.turns % 4 !== 0);

  // ---------- opbouw ----------
  const titleEl = h("div", { class: "pg-title" }, h("b", {}, "Pagina's"), h("small", {}, song.title));
  const undoBtn = h("button", { type: "button", class: "icon-btn", "aria-label": "Ongedaan maken", html: icon("undo"), onclick: undo });
  const saveBtn = h("button", { type: "button", class: "btn primary", onclick: save }, "Opslaan");
  const head = h(
    "div",
    { class: "pg-head" },
    h("button", { type: "button", class: "icon-btn", "aria-label": "Sluiten", html: icon("close"), onclick: () => close(false) }),
    titleEl,
    undoBtn,
    saveBtn
  );
  const hint = h("p", { class: "pg-hint" });
  const introEl = intro ? h("p", { class: "pg-intro" }, intro) : null;
  const grid = h("div", { class: "pg-grid" });
  // Altijd zichtbaar, als laatste tegel: nieuwe pagina's komen achteraan.
  const addTile = h(
    "button",
    { type: "button", class: "pg-add", disabled: addPicker ? null : true, onclick: () => add(), html: icon("plus") + "<span>Pagina's toevoegen</span><small>foto, scan of PDF</small>" }
  );
  const scroller = h("div", { class: "pg-scroll" }, introEl, hint, grid);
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
    root.classList.remove("show");
    setTimeout(() => root.remove(), 180);
    for (const s of sources) s.doc.destroy();
    resolveDone(saved);
  }

  // ---------- miniaturen ----------
  async function baseThumb(it) {
    const k = it.src + ":" + it.page;
    if (!thumbs.has(k)) thumbs.set(k, renderPage(sources[it.src].doc, it.page, THUMB_W).catch(() => null));
    return thumbs.get(k);
  }
  // Gedraaide kopie van de miniatuur tekenen (klein, dus snel).
  function drawRotated(target, base, turns) {
    const t = ((turns % 4) + 4) % 4;
    const odd = t % 2 === 1;
    target.width = odd ? base.height : base.width;
    target.height = odd ? base.width : base.height;
    const c = target.getContext("2d");
    c.save();
    c.translate(target.width / 2, target.height / 2);
    c.rotate((t * Math.PI) / 2);
    c.drawImage(base, -base.width / 2, -base.height / 2);
    c.restore();
  }

  // ---------- tekenen ----------
  const tiles = new Map(); // key -> element
  function tileFor(it) {
    let el = tiles.get(it.key);
    if (!el) {
      const cv = h("canvas", { class: "pg-img" });
      el = h(
        "div",
        { class: "pg-tile", dataset: { key: it.key }, tabindex: 0 },
        h("div", { class: "pg-thumb" }, cv),
        h("span", { class: "pg-num" }),
        h("span", { class: "pg-check", html: icon("check") }),
        h("button", {
          type: "button",
          class: "pg-turn",
          "aria-label": "Rechtsom draaien",
          html: icon("turnR"),
          onclick: (e) => {
            e.stopPropagation();
            turn([it.key], 1);
          },
        })
      );
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle(it.key);
        }
      });
      tiles.set(it.key, el);
    }
    const cv = el.querySelector("canvas");
    if (cv.dataset.turns !== String(it.turns)) {
      cv.dataset.turns = String(it.turns);
      baseThumb(it).then((b) => b && drawRotated(cv, b, it.turns));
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
    for (const [k, el] of tiles) if (!items.some((x) => x.key === k)) tiles.delete(k), el.remove();
    // Alleen verplaatsen wat nodig is (anders knippert het tijdens slepen).
    list.forEach((el, i) => {
      if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
    });
    if (grid.lastElementChild !== addTile) grid.append(addTile);
    hint.textContent =
      items.length > 1 ? "Tik op een pagina om te kiezen · houd vast en sleep om te verplaatsen · ↻ = draaien" : "Tik op een pagina om te kiezen · ↻ = draaien";
    undoBtn.disabled = !undoStack.length;
    // Niets veranderd: "Klaar" (sluit). Wel veranderd: "Opslaan".
    saveBtn.textContent = changed() ? "Opslaan" : "Klaar";
    saveBtn.disabled = !items.length;
    drawBar();
  }

  function drawBar() {
    const n = sel.size;
    const btn = (ic, label, onclick, opts = {}) =>
      h("button", { type: "button", class: "pg-act" + (opts.danger ? " danger" : ""), disabled: opts.disabled || null, onclick, html: icon(ic) + `<span>${label}</span>` });
    if (!n) {
      fill(
        bar,
        items.length > 1 ? btn("check", "Alles selecteren", () => { sel = new Set(items.map((x) => x.key)); draw(); }) : null
      );
      return;
    }
    const idx = items.map((x, i) => (sel.has(x.key) ? i : -1)).filter((i) => i >= 0);
    fill(
      bar,
      h("button", { type: "button", class: "pg-count", "aria-label": "Selectie opheffen", onclick: () => { sel.clear(); draw(); }, html: icon("close") + `<span>${n}</span>` }),
      btn("turnL", "Linksom", () => turn([...sel], -1)),
      btn("turnR", "Rechtsom", () => turn([...sel], 1)),
      btn("left", "Eerder", () => move(-1), { disabled: idx[0] === 0 }),
      btn("right", "Later", () => move(1), { disabled: idx[idx.length - 1] === items.length - 1 }),
      btn("trash", "Verwijderen", remove, { danger: true })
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
  // Geselecteerde pagina's één plek naar voren (-1) of naar achteren (+1).
  function move(dir) {
    snapshot();
    const order = dir < 0 ? items.map((_, i) => i) : items.map((_, i) => items.length - 1 - i);
    for (const i of order) {
      const j = i + dir;
      if (!sel.has(items[i].key) || j < 0 || j >= items.length || sel.has(items[j].key)) continue;
      [items[i], items[j]] = [items[j], items[i]];
    }
    draw();
    grid.querySelector(".pg-tile.sel")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function remove() {
    if (sel.size >= items.length) return toast("Er moet minstens één pagina overblijven. Verwijder anders het hele nummer.", 3500);
    snapshot();
    const n = sel.size;
    items = items.filter((x) => !sel.has(x.key));
    sel.clear();
    draw();
    toast(`${n} ${n === 1 ? "pagina" : "pagina's"} weg`, 3000, { label: "Ongedaan maken", run: undo });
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

  // ---------- tikken en slepen ----------
  // Aanraken: kort tikken = selecteren; even vasthouden en dan schuiven = verplaatsen;
  // meteen schuiven = gewoon scrollen. Muis: klikken = selecteren, slepen = verplaatsen.
  let press = null;
  let drag = null;

  grid.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || drag) return;
    const tile = e.target.closest(".pg-tile");
    if (!tile || e.target.closest(".pg-turn")) return;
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
    if (wasTap) toggle(key);
  };
  grid.addEventListener("pointerup", endPointer);
  grid.addEventListener("pointercancel", (e) => {
    if (drag && e.pointerId === drag.id) return endDrag();
    cancelPress();
  });
  // Tijdens slepen mag de pagina niet gaan scrollen.
  grid.addEventListener("touchmove", (e) => drag && e.cancelable && e.preventDefault(), { passive: false });
  grid.addEventListener("contextmenu", (e) => e.preventDefault());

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
    const cvFrom = tile.querySelector("canvas");
    const cvTo = ghost.querySelector("canvas");
    cvTo.width = cvFrom.width;
    cvTo.height = cvFrom.height;
    cvTo.getContext("2d").drawImage(cvFrom, 0, 0);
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
    // Doelplek: de tegel onder de vinger; links van het midden = ervoor, rechts = erna.
    const from = items.findIndex((it) => it.key === drag.key);
    let to = -1;
    for (const [i, it] of items.entries()) {
      if (it.key === drag.key) continue;
      const r = tiles.get(it.key).getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        to = x < r.left + r.width / 2 ? i : i + 1;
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

  draw();
  if (sel.size) requestAnimationFrame(() => grid.querySelector(".pg-tile.sel")?.scrollIntoView({ block: "center" }));
  return done;
}
