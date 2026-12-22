// SharePoint-mappen via een deellink. Twee manieren:
//
// 1. Zonder account (standaard): via de Muzivotheek-tussenservice (Cloudflare
//    Worker, map worker/). Werkt voor links "Iedereen met de link".
// 2. Met Microsoft-account (reserve): Microsoft Graph met inloggen (MSAL). Voor
//    links die alleen voor bepaalde personen of een organisatie gelden.
//
// Beide geven dezelfde vorm terug (id, name, folder/file, cTag), zodat bladeren,
// importeren en bijwerken er niets van merken. Alles is alleen-lezen.

import { db, uid } from "./db.js";
import { importPdf, findBySrc, replaceFile, allSongs, saveSongQuiet } from "./library.js";

const CFG = () => window.MUZI_CONFIG || {};
const SCOPES = ["User.Read", "Files.Read.All"];
const GRAPH = "https://graph.microsoft.com/v1.0";
const MSAL_URL = "https://cdn.jsdelivr.net/npm/@azure/msal-browser@3.28.0/lib/msal-browser.min.js";

export const graphConfigured = () => {
  const id = CFG().clientId;
  return !!id && !id.startsWith("VUL_");
};
export const proxyConfigured = () => /^https:\/\//.test(CFG().proxyUrl || "");
export const spConfigured = () => graphConfigured() || proxyConfigured();

// ---------- zonder account: tussenservice ----------

async function proxy(kind, params) {
  const u = new URL(kind, CFG().proxyUrl.replace(/\/?$/, "/"));
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  let r;
  try {
    r = await fetch(u);
  } catch (e) {
    throw new Error("Geen verbinding met SharePoint (internet?)");
  }
  if (kind === "file" && r.ok) return r;
  const d = await r.json().catch(() => null);
  if (!d || (r.ok && kind === "list" && !Array.isArray(d.files))) {
    // Bv. nog de voorbeeldcode ("Hello World") op de tussenservice.
    throw new Error("De SharePoint-tussenservice is niet goed ingesteld. Vraag de beheerder van de app.");
  }
  if (!r.ok) {
    const err = new Error(d.error || "SharePoint gaf fout " + r.status);
    err.status = d.expired ? 404 : r.status;
    err.needLogin = !!d.needLogin;
    // Mapdeellink (/:f:/) waarin geen map te vinden is = verlopen of ingetrokken
    // (SharePoint toont dan alleen een foutpagina).
    if (d.expired || (r.status === 422 && /\/:f:\//i.test(params.link || ""))) {
      err.status = 404;
      err.expired = true;
      err.message = "Deze link werkt niet meer: verlopen of ingetrokken.";
    }
    throw err;
  }
  return d;
}

// Antwoord van de tussenservice omzetten naar dezelfde vorm als Graph.
function fromProxy(d) {
  return [
    ...d.folders.map((f) => ({ id: f.path, name: f.name, folder: {} })),
    ...d.files.map((f) => ({ id: f.path, name: f.name, file: {}, size: f.size, cTag: String(f.etag || f.modified || f.size) })),
  ];
}

// ---------- inloggen ----------

let msalPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Kon Microsoft-login niet laden (geen internet?)"));
    document.head.append(s);
  });
}

function base() {
  // Map waarin de app staat, bv. https://imetech-engineering.github.io/muzivotheek-pwa/
  return new URL("./", location.href.split("#")[0]).href;
}

export function msal() {
  if (msalPromise) return msalPromise;
  msalPromise = (async () => {
    if (!spConfigured()) throw new Error("SharePoint is nog niet ingesteld (config.js).");
    if (!window.msal) await loadScript(MSAL_URL);
    const app = new window.msal.PublicClientApplication({
      auth: {
        clientId: CFG().clientId,
        authority: CFG().authority || "https://login.microsoftonline.com/common",
        redirectUri: base(),
      },
      cache: { cacheLocation: "localStorage", storeAuthStateInCookie: true },
    });
    await app.initialize();
    const res = await app.handleRedirectPromise();
    if (res && res.account) app.setActiveAccount(res.account);
    else if (!app.getActiveAccount() && app.getAllAccounts()[0]) app.setActiveAccount(app.getAllAccounts()[0]);
    return app;
  })();
  msalPromise.catch(() => (msalPromise = null));
  return msalPromise;
}

// Is er ooit ingelogd? (MSAL bewaart dan gegevens in localStorage.) Zo niet,
// dan de Microsoft-bibliotheek niet eens laden.
function everLoggedIn() {
  try {
    return Object.keys(localStorage).some((k) => k.startsWith("msal.") || k.includes("login.windows.net") || k.includes("login.microsoftonline"));
  } catch (e) {
    return false;
  }
}

export async function account() {
  if (!spConfigured()) return null;
  if (!window.msal && !everLoggedIn()) return null;
  try {
    return (await msal()).getActiveAccount();
  } catch (e) {
    return null;
  }
}

export async function login() {
  const app = await msal();
  try {
    const r = await app.loginPopup({ scopes: SCOPES, prompt: "select_account", redirectUri: base() + "auth.html" });
    app.setActiveAccount(r.account);
    return r.account;
  } catch (e) {
    if (e && (e.errorCode === "user_cancelled" || e.errorCode === "access_denied")) throw new Error("Inloggen geannuleerd");
    // Pop-ups geblokkeerd (bv. geïnstalleerde app): via doorverwijzen.
    localStorage.setItem("muzi.sp.resume", "1");
    await app.loginRedirect({ scopes: SCOPES, prompt: "select_account" });
    return null;
  }
}

export async function logout() {
  const app = await msal();
  const acc = app.getActiveAccount();
  if (!acc) return;
  // Alleen lokaal afmelden (geen Microsoft-venster).
  await app.clearCache({ account: acc }).catch(() => {});
  app.setActiveAccount(null);
}

// interactive = false: alleen stil (bij opstarten), anders mag er een venster komen.
export async function token(interactive = true) {
  const app = await msal();
  const acc = app.getActiveAccount();
  if (!acc) {
    if (!interactive) return null;
    await login();
    return token(false);
  }
  try {
    return (await app.acquireTokenSilent({ scopes: SCOPES, account: acc })).accessToken;
  } catch (e) {
    if (!interactive) return null;
    return (await app.acquireTokenPopup({ scopes: SCOPES, account: acc, redirectUri: base() + "auth.html" })).accessToken;
  }
}

// ---------- Graph ----------

async function graph(path, tok, extraHeaders = {}) {
  const url = path.startsWith("http") ? path : GRAPH + path;
  const r = await fetch(url, { headers: { Authorization: "Bearer " + tok, ...extraHeaders } });
  if (!r.ok) {
    let msg = "";
    try {
      msg = (await r.json()).error.message;
    } catch (e) {}
    const err = new Error(explain(r.status, msg));
    err.status = r.status;
    throw err;
  }
  return r.json();
}

function explain(status, msg) {
  if (status === 401) return "Niet (meer) ingelogd. Log opnieuw in.";
  if (status === 403) return "Geen toegang tot deze map met dit account.";
  if (status === 404) return "Map niet gevonden. Klopt de link nog?";
  if (status === 429) return "Microsoft vraagt even te wachten. Probeer het zo opnieuw.";
  return msg || "SharePoint gaf fout " + status;
}

// Deellink → id voor /shares (base64url met "u!" ervoor).
export function shareId(link) {
  const b64 = btoa(unescape(encodeURIComponent(link.trim()))).replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  return "u!" + b64;
}

export function looksLikeLink(s) {
  try {
    const u = new URL(s.trim());
    return /sharepoint\.com$|onedrive\.live\.com$|1drv\.ms$|sharepoint\.[a-z]+$/i.test(u.hostname);
  } catch (e) {
    return false;
  }
}

// Adres uit de adresbalk van OneDrive/SharePoint in plaats van een deellink?
// Zo'n adres werkt alleen als je bent ingelogd. Een echte deellink heeft een
// stukje als "/:f:/" in het adres (of is een oude gastlink met ?share= / authkey).
export function isBrowserAddress(s) {
  try {
    const u = new URL(String(s).trim());
    if (!/\.sharepoint\.[a-z.]+$/i.test(u.hostname)) return false;
    let path = u.pathname;
    try {
      path = decodeURIComponent(path);
    } catch (e) {}
    if (/\/:[a-z]:\//i.test(path)) return false;
    if (/guestaccess\.aspx|download\.aspx/i.test(path)) return false;
    if (["share", "authkey", "guestaccesstoken"].some((k) => u.searchParams.has(k))) return false;
    return /\/_layouts\/|\.aspx$|^\/(personal|sites|teams)\/[^/]+|\/(Documents|Shared Documents|Gedeelde documenten)(\/|$)/i.test(path);
  } catch (e) {
    return false;
  }
}

export async function resolveLink(link, tok) {
  const sid = shareId(link);
  const item = await graph(`/shares/${sid}/driveItem?$select=id,name,folder,file,parentReference,webUrl`, tok, { Prefer: "redeemSharingLink" });
  return { sid, item };
}

// Inhoud van een map. Eerst via de drive; lukt dat niet (gastlink), via de deellink.
export async function listChildren(src, itemId, tok) {
  if (src.via === "proxy") return fromProxy(await proxy("list", { link: src.link, path: itemId }));
  const sel = "$select=id,name,folder,file,size,lastModifiedDateTime,cTag,eTag&$top=999";
  const paths = [`/drives/${src.driveId}/items/${itemId}/children?${sel}`, `/shares/${src.sid}/items/${itemId}/children?${sel}`];
  let lastErr;
  for (const p of paths) {
    try {
      let out = [];
      let page = await graph(p, tok);
      out = out.concat(page.value);
      while (page["@odata.nextLink"]) {
        page = await graph(page["@odata.nextLink"], tok);
        out = out.concat(page.value);
      }
      return out;
    } catch (e) {
      lastErr = e;
      if (e.status !== 403 && e.status !== 404) throw e;
    }
  }
  throw lastErr;
}

// PDF's en foto's (foto's worden bij importeren een PDF).
export const isPdf = (it) => it.file && /\.(pdf|jpe?g|png)$/i.test(it.name);

// Alle PDF's onder een map, met pad (voor zoeken en volgen).
export async function listAll(src, itemId, tok, path = [], onProgress) {
  const out = [];
  const kids = await listChildren(src, itemId, tok);
  onProgress && onProgress(path.join(" / ") || src.name);
  for (const k of kids) {
    if (k.folder) out.push(...(await listAll(src, k.id, tok, [...path, k.name], onProgress)));
    else if (isPdf(k)) out.push({ ...k, path });
  }
  return out;
}

async function download(src, itemId, tok) {
  if (src.via === "proxy") {
    const r = await proxy("file", { link: src.link, path: itemId });
    const name = itemId.split("/").pop();
    return new File([await r.blob()], name, { type: /\.pdf$/i.test(name) ? "application/pdf" : "image/jpeg" });
  }
  const meta = await graph(`/drives/${src.driveId}/items/${itemId}?$select=id,name,@microsoft.graph.downloadUrl`, tok).catch(() =>
    graph(`/shares/${src.sid}/items/${itemId}?$select=id,name,@microsoft.graph.downloadUrl`, tok)
  );
  const url = meta["@microsoft.graph.downloadUrl"];
  // De downloadlink is vooraf geautoriseerd en werkt zonder token (CORS-veilig).
  const r = url ? await fetch(url) : await fetch(`${GRAPH}/drives/${src.driveId}/items/${itemId}/content`, { headers: { Authorization: "Bearer " + tok } });
  if (!r.ok) throw new Error("Downloaden mislukt (" + r.status + ")");
  const blob = await r.blob();
  return new File([blob], meta.name, { type: /\.pdf$/i.test(meta.name) ? "application/pdf" : "image/jpeg" });
}

// ---------- bronnen (gekoppelde SharePoint-mappen) ----------

export async function spSources() {
  return (await db.all("sources")).filter((s) => s.type === "sp");
}

// Eerst zonder account proberen; vraagt de link om inloggen, dan via Microsoft.
async function resolveAny(link) {
  if (proxyConfigured()) {
    try {
      const d = await proxy("list", { link });
      return { via: "proxy", name: d.name, driveId: new URL(link).hostname, itemId: d.path, sid: null };
    } catch (e) {
      if (!(e.needLogin && graphConfigured())) throw e;
    }
  }
  if (!graphConfigured()) throw new Error("Deze link vraagt om inloggen. Vraag om een link 'Iedereen met de link'.");
  const tok = await token(true);
  const { sid, item } = await resolveLink(link, tok);
  if (!item.folder) throw new Error("Deze link wijst naar een bestand, niet naar een map. Deel de map zelf.");
  return { via: "graph", name: item.name, driveId: item.parentReference && item.parentReference.driveId, itemId: item.id, sid };
}

// ---------- van inloggen naar zonder account ----------
//
// Mappen die ooit via inloggen zijn gekoppeld (van vóór de tussenservice, of zo
// teruggezet uit een back-up) bleven altijd om inloggen vragen. Werkt de link ook
// zonder account, dan zetten we de map stil om. De nummers krijgen een nieuwe
// sleutel (Graph-id → pad), gevonden op bestandsnaam, zodat er niets dubbel komt
// en krabbels, lijsten en gegevens gewoon blijven.

const hostOf = (l) => {
  try {
    return new URL(l).hostname;
  } catch (e) {
    return "";
  }
};
const canUpgrade = (src) => src.via !== "proxy" && proxyConfigured() && /\.sharepoint\.com$/i.test(hostOf(src.link));

// Bestaande nummers van oldSrc koppelen aan de bestanden (items, met .path) van newSrc.
async function remapSongs(oldSrc, newSrc, items) {
  const prefix = `sp:${oldSrc.driveId}:`;
  const songs = await allSongs();
  const mine = songs.filter((s) => s.src && s.src.startsWith(prefix));
  if (!mine.length) return 0;
  const byName = new Map();
  for (const it of items) {
    const k = it.name.toLowerCase();
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(it);
  }
  const taken = new Set(songs.map((s) => s.src).filter(Boolean));
  let n = 0;
  for (const s of mine) {
    const cands = (byName.get(String(s.fileName || "").toLowerCase()) || []).filter((it) => !taken.has(srcKey(newSrc, it)));
    // Zelfde naam op meer plekken: dan dezelfde map, of dezelfde grootte.
    const it = cands.length === 1 ? cands[0] : cands.find((c) => (c.path[0] || "") === (s.folder || "")) || cands.find((c) => c.size && c.size === s.fileSize);
    if (!it) continue;
    s.src = srcKey(newSrc, it);
    // Huidige versie: niet alles opnieuw downloaden. Wijzigingen daarna komen gewoon binnen.
    s.srcVersion = it.cTag || s.srcVersion;
    taken.add(s.src);
    await saveSongQuiet(s);
    n++;
  }
  return n;
}

// Geeft true als de map nu zonder account werkt.
export async function upgradeToProxy(src, onProgress) {
  if (!canUpgrade(src)) return false;
  let d;
  try {
    d = await proxy("list", { link: src.link });
  } catch (e) {
    return false; // vraagt echt om inloggen, of geen verbinding: zoals het was
  }
  const next = { ...src, via: "proxy", driveId: hostOf(src.link), itemId: d.path, sid: null };
  let items;
  try {
    items = await listAll(next, next.itemId, null, [], (p) => onProgress && onProgress("Omzetten: " + p));
  } catch (e) {
    return false;
  }
  const n = await remapSongs(src, next, items);
  Object.assign(src, next);
  await saveSource(src, { quiet: true });
  console.info(`SharePoint: "${src.name}" werkt nu zonder inloggen (${n} nummers omgezet)`);
  return true;
}

export async function addSource(link) {
  const r = await resolveAny(link);
  const src = { id: uid(), type: "sp", link: link.trim(), follow: false, added: Date.now(), lastSync: 0, ...r };
  await db.put("sources", src.id, src);
  return src;
}

// Nieuwe deellink voor een bestaande map (de oude link is verlopen of vervangen).
// Nummers, krabbels en "volgen" blijven; zelfde bestanden worden herkend.
export async function relinkSource(src, link) {
  const r = await resolveAny(link);
  // Was via inloggen, nu zonder account: nummers meenemen naar de nieuwe sleutels.
  if (src.via !== "proxy" && r.via === "proxy") {
    const next = { ...src, ...r, link: link.trim() };
    await remapSongs(src, next, await listAll(next, next.itemId, null));
  }
  Object.assign(src, { link: link.trim(), broken: false, ...r });
  await db.put("sources", src.id, src);
  return src;
}

// opts.quiet: alleen bijwerk-gegevens (lastSync, broken), telt niet als wijziging voor de back-up.
export const saveSource = (src, opts) => db.put("sources", src.id, src, opts);
export const removeSource = (id) => db.del("sources", id);

const srcKey = (src, it) => `sp:${src.driveId}:${it.id}`;

export async function isImported(src, it) {
  return !!(await findBySrc(srcKey(src, it)));
}

// Gekozen bestanden binnenhalen. items: driveItems met .path (submappen).
export async function importItems(src, items, onProgress) {
  const tok = src.via === "proxy" ? null : await token(true);
  let added = 0;
  let updated = 0;
  let i = 0;
  for (const it of items) {
    i++;
    onProgress && onProgress(`${i} van ${items.length}: ${it.name}`, i / items.length);
    const key = srcKey(src, it);
    const version = it.cTag || it.eTag || it.lastModifiedDateTime || "";
    const existing = await findBySrc(key);
    if (existing && existing.srcVersion === version) continue;
    const file = await download(src, it.id, tok);
    if (existing) {
      await replaceFile(existing, file, version);
      updated++;
    } else {
      const r = await importPdf(file, { folder: (it.path && it.path[0]) || "", src: key, srcVersion: version });
      if (!r.duplicate) added++;
    }
  }
  src.lastSync = Date.now();
  await saveSource(src, { quiet: true });
  return { added, updated };
}

// Bijwerken: gewijzigde nummers vervangen; bij "volgen" ook nieuwe toevoegen.
export async function syncSource(src, { interactive = false, onProgress } = {}) {
  if (src.via !== "proxy") await upgradeToProxy(src, onProgress);
  const tok = src.via === "proxy" ? null : await token(interactive);
  if (!tok && src.via !== "proxy") return { added: 0, updated: 0, needLogin: true };
  let all;
  try {
    all = await listAll(src, src.itemId, tok, [], (p) => onProgress && onProgress("Kijken in " + p));
  } catch (e) {
    if (e.status === 403 || e.status === 404) {
      // Link verlopen of ingetrokken: onthouden, zodat de app om de nieuwe link kan vragen.
      src.broken = true;
      await saveSource(src, { quiet: true });
      e.message = `De link van "${src.name}" werkt niet meer. Plak de nieuwe link.`;
    }
    throw e;
  }
  if (src.broken) src.broken = false;
  const todo = [];
  for (const it of all) {
    const existing = await findBySrc(srcKey(src, it));
    const version = it.cTag || it.eTag || it.lastModifiedDateTime || "";
    if (existing ? existing.srcVersion !== version : src.follow) todo.push(it);
  }
  const r = await importItems(src, todo, onProgress);
  src.lastSync = Date.now();
  await saveSource(src, { quiet: true });
  return r;
}

export async function syncAllSharePoint(opts = {}) {
  let added = 0;
  let updated = 0;
  let needLogin = false;
  const broken = [];
  if (!spConfigured() || !navigator.onLine) return { added, updated, needLogin, broken };
  const sources = await spSources();
  if (!sources.length) return { added, updated, needLogin, broken };
  for (const src of sources) {
    try {
      const r = await syncSource(src, opts);
      added += r.added;
      updated += r.updated;
      needLogin = needLogin || !!r.needLogin;
    } catch (e) {
      console.warn("SharePoint bijwerken mislukt", src.name, e);
      if (e.status === 401) needLogin = true;
    }
    if (src.broken) broken.push(src);
  }
  return { added, updated, needLogin, broken };
}
