// Inventaris-app – jaarlijkse telling van onderdelen (gsm/tablet, via /inventaris/).
// Alleen-lezen t.o.v. BBT. Tellingen worden bewaard in SQLite (DATA_DIR/inventaris.sqlite);
// de app schrijft automatisch een Excel-lijst weg (EXPORT_DIR/inventaris/inventaris_<datum>.xlsx).
//
// Toegang: tellers met INVENTARIS_PIN (+ eigen naam), beheer met INVENTARIS_ADMIN_PIN (beide in .env).
// Live updates via Server-Sent Events (één verbinding per toestel, spaart ngrok-aanvragen).
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { maakXlsx } = require("./inventaris-xlsx.js");

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;   // 14 dagen ingelogd
const EXCEL_DEBOUNCE_MS = 20 * 1000;                 // Excel max. 20 s na een wijziging bijwerken
const EXCEL_RETRY_MS = 60 * 1000;                    // bestand open in Excel? elke minuut opnieuw proberen
const COOKIE = "vag_inv";
const PUBLIC_DIR = path.join(__dirname, "..", "public", "inventaris");
const STATIC = {
  "": ["index.html", "text/html; charset=utf-8"],
  "index.html": ["index.html", "text/html; charset=utf-8"],
  "app.js": ["app.js", "text/javascript; charset=utf-8"],
  "app.css": ["app.css", "text/css; charset=utf-8"],
  "manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "icon.svg": ["icon.svg", "image/svg+xml"],
  "zxing.min.js": ["zxing.min.js", "text/javascript; charset=utf-8"], // barcodelezer voor iPhone (Safari heeft geen BarcodeDetector)
};
const APP_VERSIE = (() => {
  const h = crypto.createHash("sha256");
  for (const f of ["index.html", "app.js", "app.css"]) { try { h.update(fs.readFileSync(path.join(PUBLIC_DIR, f))); } catch (_) {} }
  return h.digest("hex").slice(0, 12);
})();
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:", "media-src 'self' blob: mediastream:", // mediastream: nodig voor de camera op iPhone/iPad (WebKit)
  "connect-src 'self'", "manifest-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join("; ");
const TZ = "Europe/Brussels";

// ---------------------------------------------------------------- hulpfuncties
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("base64url");
const rnd = (n = 32) => crypto.randomBytes(n).toString("base64url");
function safeEqual(a, b) { return crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b))); }
const num = (v) => { const n = parseFloat(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
const str = (v) => (v === null || v === undefined ? "" : String(v)).replace(/\s+/g, " ").trim();
const schoon = (v) => str(v).toLowerCase().replace(/[^a-z0-9]/g, "");   // artikelnr zonder spaties/punten
const r2 = (n) => Math.round(n * 100) / 100;
// Aantal uit de app: 0 tot 100000, max. 2 decimalen ("2,5" mag). Al de rest → null.
function aantalUit(v) {
  const t = typeof v === "number" ? String(v) : String(v ?? "").trim().replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = r2(parseFloat(t));
  return n <= 100000 ? n : null;
}
// Rek = de letter(s) vooraan: "A/78/H" → "A", "Z91A" → "Z", "B-12" → "B". Vrije tekst ("magazijn boven wc") → "OVERIGE".
function rekVan(loc) {
  const s = str(loc).toUpperCase();
  if (!s) return "";
  const m = s.match(/^([A-Z]{1,3})(?=\s*[/\-.]?\s*\d|\s*\/)/);
  return m ? m[1] : "OVERIGE";
}
function lokaal(iso, metDatum = true) {
  if (!iso) return "";
  const d = new Date(iso);
  const p = Object.fromEntries(new Intl.DateTimeFormat("nl-BE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return metDatum ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` : `${p.hour}:${p.minute}`;
}
const vandaag = () => lokaal(new Date().toISOString()).slice(0, 10);
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; } }
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("te groot")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function mainArray(d) {
  if (Array.isArray(d)) return d;
  if (d && typeof d === "object") { let best = []; for (const v of Object.values(d)) if (Array.isArray(v) && v.length > best.length) best = v; return best; }
  return [];
}

// ---------------------------------------------------------------- module
module.exports = function createInventaris({ bbtPost, log, DATA_DIR }) {
  const PIN = String(process.env.INVENTARIS_PIN || "").trim();
  const ADMIN_PIN = String(process.env.INVENTARIS_ADMIN_PIN || "").trim();
  const FIXTURE = process.env.INVENTARIS_FIXTURE || ""; // enkel voor testen: JSON-bestand i.p.v. BBT
  const ORDERS_FIXTURE = process.env.INVENTARIS_ORDERS_FIXTURE || ""; // idem voor de orders (reservaties)
  // Reservaties = artikellijnen op orders die nog niet afgesloten zijn. BBT trekt die al af van current_stock,
  // maar de stukken zijn nog van ons. Verwacht bij de telling = vrije BBT-stock + gereserveerd.
  const RES_MAANDEN = Math.max(1, Math.min(60, parseInt(process.env.INVENTARIS_RESERVATIE_MAANDEN || "24", 10) || 24));
  const RES_TYPES = new Set(String(process.env.INVENTARIS_RESERVATIE_TYPES || "1,3,5,6").split(",").map((x) => Number(x.trim())).filter(Boolean)); // werkorder, leveringsbon, bestelbon, ticket
  const GESLOTEN = new Set([1, 5, 6]); // BBT-orderstatus: gefactureerd, geannuleerd, gearchiveerd
  const EXPORT_DIR = path.resolve(process.env.INVENTARIS_EXPORT_DIR
    || path.join(process.env.BBT_EXPORT_DIR || path.join(DATA_DIR, "..", "export"), "inventaris"));

  let uitReden = "";
  if (!PIN || !ADMIN_PIN) uitReden = "De inventaris-app is niet ingesteld: INVENTARIS_PIN en INVENTARIS_ADMIN_PIN ontbreken in .env.";
  else if (PIN.length < 4) uitReden = "INVENTARIS_PIN is te kort (minstens 4 tekens).";
  else if (ADMIN_PIN.length < 6) uitReden = "INVENTARIS_ADMIN_PIN is te kort (minstens 6 tekens).";
  else if (PIN === ADMIN_PIN) uitReden = "INVENTARIS_PIN en INVENTARIS_ADMIN_PIN moeten verschillen.";

  let DatabaseSync = null;
  if (!uitReden) {
    try { ({ DatabaseSync } = require("node:sqlite")); }
    catch (_) { uitReden = `Node ${process.version} is te oud voor de inventaris-app (minstens 22.13 nodig). Op de pc: winget upgrade OpenJS.NodeJS.LTS`; }
  }
  if (uitReden) { log("INVENTARIS: uitgeschakeld – " + uitReden); return uitgeschakeld(uitReden); }

  // ------------------------------------------------ database
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, "inventaris.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS artikels (
      id INTEGER PRIMARY KEY, sku TEXT NOT NULL, sku_clean TEXT, naam TEXT, bbt_stock REAL, locatie TEXT, rek TEXT,
      prijs REAL, barcode_clean TEXT, bijgewerkt TEXT);
    CREATE TABLE IF NOT EXISTS tellingen (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artikel_id INTEGER,            -- NULL = nieuw/onbekend artikel (niet in BBT gevonden)
      sku TEXT, naam TEXT, aantal REAL NOT NULL,
      bbt_stock REAL,                -- BBT-stock op het moment van tellen
      prijs REAL, locatie TEXT, teller TEXT NOT NULL, tijd TEXT NOT NULL,
      modus TEXT,                    -- eerste | bijtellen | vervangen | onbekend
      vervangen_door INTEGER,        -- gezet als een latere telling deze lijn vervangt
      ongedaan INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS tellingen_artikel ON tellingen(artikel_id);
    CREATE INDEX IF NOT EXISTS tellingen_teller ON tellingen(teller);
    CREATE TABLE IF NOT EXISTS instellingen (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS sessies (hash TEXT PRIMARY KEY, naam TEXT NOT NULL, beheer INTEGER NOT NULL, exp INTEGER NOT NULL);
  `);
  // Nieuwere kolommen (bestaande databanken bijwerken)
  const kolommen = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  if (!kolommen("artikels").has("gereserveerd")) db.exec("ALTER TABLE artikels ADD COLUMN gereserveerd REAL NOT NULL DEFAULT 0");
  if (!kolommen("artikels").has("orders")) db.exec("ALTER TABLE artikels ADD COLUMN orders TEXT NOT NULL DEFAULT ''");
  if (!kolommen("tellingen").has("gereserveerd")) db.exec("ALTER TABLE tellingen ADD COLUMN gereserveerd REAL"); // gereserveerd op het moment van tellen
  const q = {
    get: db.prepare("SELECT v FROM instellingen WHERE k = ?"),
    set: db.prepare("INSERT INTO instellingen (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
    artikel: db.prepare("SELECT * FROM artikels WHERE id = ?"),
    alleArtikels: db.prepare("SELECT id, sku, sku_clean, naam, bbt_stock, gereserveerd, orders, locatie, rek, prijs, barcode_clean FROM artikels ORDER BY rek, locatie, sku_clean"),
    actief: db.prepare("SELECT * FROM tellingen WHERE ongedaan = 0 AND vervangen_door IS NULL ORDER BY id"),
    actiefArtikel: db.prepare("SELECT * FROM tellingen WHERE artikel_id = ? AND ongedaan = 0 AND vervangen_door IS NULL ORDER BY id"),
    alleLijnen: db.prepare("SELECT * FROM tellingen ORDER BY id"),
    insert: db.prepare("INSERT INTO tellingen (artikel_id, sku, naam, aantal, bbt_stock, gereserveerd, prijs, locatie, teller, tijd, modus) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
    vervang: db.prepare("UPDATE tellingen SET vervangen_door = ? WHERE artikel_id = ? AND ongedaan = 0 AND vervangen_door IS NULL AND id <> ?"),
    laatsteEigen: db.prepare("SELECT * FROM tellingen WHERE teller = ? AND ongedaan = 0 AND vervangen_door IS NULL ORDER BY id DESC LIMIT 1"),
    maakOngedaan: db.prepare("UPDATE tellingen SET ongedaan = 1 WHERE id = ?"),
    herstel: db.prepare("UPDATE tellingen SET vervangen_door = NULL WHERE vervangen_door = ?"),
    sessie: db.prepare("SELECT * FROM sessies WHERE hash = ?"),
    nieuweSessie: db.prepare("INSERT INTO sessies (hash, naam, beheer, exp) VALUES (?, ?, ?, ?)"),
    wisSessie: db.prepare("DELETE FROM sessies WHERE hash = ?"),
    oudeSessies: db.prepare("DELETE FROM sessies WHERE exp < ?"),
    upsert: db.prepare(`INSERT INTO artikels (id, sku, sku_clean, naam, bbt_stock, locatie, rek, prijs, barcode_clean, bijgewerkt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET sku = excluded.sku, sku_clean = excluded.sku_clean, naam = excluded.naam, bbt_stock = excluded.bbt_stock,
        locatie = excluded.locatie, rek = excluded.rek, prijs = excluded.prijs, barcode_clean = excluded.barcode_clean, bijgewerkt = excluded.bijgewerkt`),
  };
  const instelling = (k, def = "") => { const r = q.get.get(k); return r ? r.v : def; };
  const zet = (k, v) => q.set.run(k, String(v));
  const afgesloten = () => instelling("afgesloten") === "1";
  function transactie(fn) {
    db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { try { db.exec("ROLLBACK"); } catch (_) {} throw e; }
  }
  if (!instelling("gestart")) zet("gestart", vandaag());
  q.oudeSessies.run(Date.now());

  // ------------------------------------------------ catalogus uit BBT
  let catalogusBezig = null;
  let catalogusCache = null; // { versie, gz, json }
  async function laadCatalogus() {
    if (catalogusBezig) return catalogusBezig;
    catalogusBezig = (async () => {
      const raw = FIXTURE ? readJson(FIXTURE, []) : await bbtPost("/stock/getArticles/", { webshop: "0", includingInactive: "0" });
      const lijst = mainArray(raw).filter((a) => a && typeof a === "object" && Number(a.active) === 1 && Number(a.track_stock) === 1);
      if (!lijst.length) throw new Error("BBT gaf geen artikels terug.");
      let res = null, resFout = "";
      try { res = reservaties(await haalOrders(), lijst); }
      catch (e) { resFout = "Reservaties ophalen mislukt: " + e.message; log("INVENTARIS: " + resFout); }
      const nu = new Date().toISOString();
      const ids = new Set();
      transactie(() => {
        for (const a of lijst) {
          const id = Number(a.id); if (!Number.isInteger(id)) continue;
          ids.add(id);
          const loc = str(a.location) || str(a.location_name);
          q.upsert.run(id, str(a.stock_number), schoon(a.stock_number_clean || a.stock_number), str(a.name), r2(num(a.current_stock)),
            loc, rekVan(loc), r2(num(a.purchase_price)), schoon(a.barcode), nu);
        }
        // Artikels die niet meer in BBT staan (of inactief werden) en nog niet geteld zijn: weg uit de lijst.
        const geteld = new Set(db.prepare("SELECT DISTINCT artikel_id FROM tellingen WHERE artikel_id IS NOT NULL").all().map((r) => r.artikel_id));
        const del = db.prepare("DELETE FROM artikels WHERE id = ?");
        for (const r of db.prepare("SELECT id FROM artikels").all()) if (!ids.has(r.id) && !geteld.has(r.id)) del.run(r.id);
        if (res) {   // lukt het ophalen niet, dan blijven de vorige reservaties staan
          db.exec("UPDATE artikels SET gereserveerd = 0, orders = ''");
          const upd = db.prepare("UPDATE artikels SET gereserveerd = ?, orders = ? WHERE id = ?");
          for (const [id, r] of res) upd.run(r.aantal, [...r.orders].slice(0, 12).join(", ") + (r.orders.size > 12 ? " …" : ""), id);
          zet("reservatie_tijd", nu);
        }
        zet("reservatie_fout", resFout);
        zet("catalogus_tijd", nu);
        zet("catalogus_versie", Number(instelling("catalogus_versie", "0")) + 1);
      });
      catalogusCache = null;
      log(`INVENTARIS: ${ids.size} artikels geladen${FIXTURE ? " (testbestand)" : " uit BBT"}${res ? `, ${res.size} met reservatie op een open order` : ""}`);
      broadcast("catalogus", { versie: catalogusVersie() });
      wijziging();
      return ids.size;
    })().finally(() => { catalogusBezig = null; });
    return catalogusBezig;
  }
  const catalogusVersie = () => Number(instelling("catalogus_versie", "0"));

  // Open orders van de laatste RES_MAANDEN maanden ophalen (per maand, 3 tegelijk).
  async function haalOrders() {
    if (FIXTURE) return ORDERS_FIXTURE ? mainArray(readJson(ORDERS_FIXTURE, [])) : [];
    const nu = new Date(); const perioden = [];
    const d = (x) => x.toISOString().slice(0, 10);
    for (let i = 0; i < RES_MAANDEN; i++) {
      const van = new Date(Date.UTC(nu.getUTCFullYear(), nu.getUTCMonth() - i, 1));
      const tot = new Date(Date.UTC(van.getUTCFullYear(), van.getUTCMonth() + 1, 0));
      perioden.push([d(van), d(tot)]);
    }
    const uit = [];
    for (let i = 0; i < perioden.length; i += 3) {
      const delen = await Promise.all(perioden.slice(i, i + 3).map(([from, to]) => bbtPost("/orders/", { from, to })));
      for (const x of delen) uit.push(...mainArray(x));
    }
    return uit;
  }
  // Per artikel: hoeveel staat er op open orders, en op welke.
  function reservaties(orders, artikels) {
    const perSku = new Map();
    for (const a of artikels) { const k = schoon(a.stock_number_clean || a.stock_number); if (k && !perSku.has(k)) perSku.set(k, Number(a.id)); }
    const per = new Map(); const gezien = new Set();
    for (const o of orders) {
      if (!o || typeof o !== "object" || !RES_TYPES.has(Number(o.order_type)) || GESLOTEN.has(Number(o.invoiced))) continue;
      if (gezien.has(o.id)) continue; gezien.add(o.id);   // dubbel bij overlappende periodes
      for (const l of Array.isArray(o.order_content) ? o.order_content : []) {
        const id = perSku.get(schoon(l && l.product_id)); if (id === undefined) continue;
        const n = num(l.amount); if (!n) continue;
        const r = per.get(id) || { aantal: 0, orders: new Set() };
        r.aantal = r2(r.aantal + n); r.orders.add(str(o.order_number_full || o.order_number || o.id));
        per.set(id, r);
      }
    }
    for (const [id, r] of per) if (r.aantal <= 0) per.delete(id);
    return per;
  }
  const totaal = (a) => r2(num(a.bbt_stock) + num(a.gereserveerd));   // vrij + gereserveerd
  function catalogus() {
    const v = catalogusVersie();
    if (catalogusCache && catalogusCache.versie === v) return catalogusCache;
    // Compact: [id, artikelnr, omschrijving, locatie, BBT-stock vrij, barcode_clean, gereserveerd, orders]
    const rijen = q.alleArtikels.all().map((a) => [a.id, a.sku, a.naam, a.locatie, a.bbt_stock, a.barcode_clean && a.barcode_clean !== a.sku_clean ? a.barcode_clean : "", a.gereserveerd || 0, a.orders || ""]);
    const json = Buffer.from(JSON.stringify({ versie: v, bijgewerkt: instelling("catalogus_tijd"), artikels: rijen }));
    catalogusCache = { versie: v, json, gz: zlib.gzipSync(json) };
    return catalogusCache;
  }

  // ------------------------------------------------ tellingen samenvatten
  function samenvatting(lijnen) {
    const perArtikel = new Map(); const onbekend = [];
    for (const l of lijnen) {
      if (l.artikel_id === null || l.artikel_id === undefined) { onbekend.push(l); continue; }
      let s = perArtikel.get(l.artikel_id);
      if (!s) {
        // Telling van vóór de reservaties (kolom leeg): neem de huidige reservatie van het artikel.
        const res = l.gereserveerd === null || l.gereserveerd === undefined ? num((q.artikel.get(l.artikel_id) || {}).gereserveerd) : num(l.gereserveerd);
        s = { id: l.artikel_id, geteld: 0, bbt: l.bbt_stock, res, verwacht: r2(num(l.bbt_stock) + res), tellers: [], locaties: [], tijd: l.tijd, lijnen: [] };
        perArtikel.set(l.artikel_id, s);
      }
      s.geteld = r2(s.geteld + l.aantal);
      if (!s.tellers.includes(l.teller)) s.tellers.push(l.teller);
      if (l.locatie && !s.locaties.includes(l.locatie)) s.locaties.push(l.locatie);
      s.tijd = l.tijd;
      s.lijnen.push({ teller: l.teller, aantal: l.aantal, locatie: l.locatie, tijd: l.tijd });
    }
    return { perArtikel, onbekend };
  }
  const publiek = (s) => s && { geteld: s.geteld, tellers: s.tellers, tijd: s.tijd, lijnen: s.lijnen.map((l) => [l.teller, l.aantal, l.locatie]) };

  // ------------------------------------------------ live updates (SSE)
  const klanten = new Set();
  let versie = 1;
  function broadcast(type, data) {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of klanten) { try { res.write(msg); } catch (_) {} }
  }
  setInterval(() => { for (const res of klanten) { try { res.write(": ping\n\n"); } catch (_) {} } }, 20 * 1000).unref();
  function wijziging(artikelId) {
    versie++;
    if (artikelId !== undefined) {
      const lijnen = artikelId === null ? [] : q.actiefArtikel.all(artikelId);
      broadcast("telling", { versie, id: artikelId, telling: artikelId === null ? null : publiek(samenvatting(lijnen).perArtikel.get(artikelId)) || null });
    }
    planExcel();
  }

  // ------------------------------------------------ Excel
  const excel = { pad: "", laatst: "", fout: "", timer: null };
  const bestandsnaam = () => `inventaris_${instelling("gestart", vandaag())}.xlsx`;
  function excelBladen() {
    const { perArtikel, onbekend } = samenvatting(q.actief.all());
    const art = new Map(q.alleArtikels.all().map((a) => [a.id, a]));
    const tellingRij = (s) => {
      const a = art.get(s.id) || {};
      const prijs = num(a.prijs); const verschil = r2(s.geteld - s.verwacht);
      return { verschil, waarde: r2(verschil * prijs), rij: [a.sku || "", a.naam || "", a.locatie || "", s.locaties.join(", "), num(s.bbt), s.res, s.verwacht, s.geteld, verschil, prijs, r2(verschil * prijs), s.tellers.join(", "), lokaal(s.tijd), a.orders || ""] };
    };
    const kolommen = [
      { titel: "Artikelnr", breedte: 20 }, { titel: "Omschrijving", breedte: 34 }, { titel: "Locatie BBT", breedte: 16 }, { titel: "Geteld op locatie", breedte: 18 },
      { titel: "BBT vrij bij telling", breedte: 11, type: "getal" }, { titel: "Gereserveerd bij telling", breedte: 12, type: "getal" }, { titel: "Verwacht (vrij + gereserveerd)", breedte: 13, type: "getal" },
      { titel: "Geteld", breedte: 9, type: "getal" }, { titel: "Verschil (geteld − verwacht)", breedte: 12, type: "getal" },
      { titel: "Aankoopprijs", breedte: 13, type: "euro" }, { titel: "Waarde verschil", breedte: 15, type: "euro" }, { titel: "Teller", breedte: 16 }, { titel: "Tijdstip", breedte: 17 },
      { titel: "Open orders met reservatie (nu)", breedte: 28 },
    ];
    const alle = [...perArtikel.values()].map(tellingRij).sort((x, y) => String(x.rij[2]).localeCompare(String(y.rij[2])) || String(x.rij[0]).localeCompare(String(y.rij[0])));
    const verschillen = alle.filter((x) => x.verschil !== 0).sort((x, y) => Math.abs(y.waarde) - Math.abs(x.waarde));
    const plus = r2(verschillen.reduce((t, x) => t + (x.waarde > 0 ? x.waarde : 0), 0));
    const min = r2(verschillen.reduce((t, x) => t + (x.waarde < 0 ? x.waarde : 0), 0));
    const nietGeteld = q.alleArtikels.all().filter((a) => totaal(a) > 0 && !perArtikel.has(a.id))
      .map((a) => [a.sku, a.naam, a.locatie, a.bbt_stock, a.gereserveerd || 0, totaal(a), a.prijs, r2(totaal(a) * a.prijs), a.orders || ""]);
    const lijnen = q.alleLijnen.all();
    return [
      { naam: "Verschillen", kolommen, voor: [
        [{ v: "Inventaris VAG N.V. – onderdelen", stijl: "vet" }, "", "", "", { v: "Telling gestart", stijl: "vet" }, instelling("gestart"), "", { v: "Afgedrukt", stijl: "vet" }, lokaal(new Date().toISOString())],
        [{ v: "Aantal lijnen met verschil", stijl: "vet" }, { v: verschillen.length, stijl: "vetAantal" }],
        [{ v: "Som waarde + (meer geteld)", stijl: "vet" }, { v: plus, stijl: "vetEuro" }],
        [{ v: "Som waarde − (minder geteld)", stijl: "vet" }, { v: min, stijl: "vetEuro" }],
        [{ v: "Netto verschil", stijl: "vet" }, { v: r2(plus + min), stijl: "vetEuro" }],
        [afgesloten() ? { v: "Telling AFGESLOTEN", stijl: "vet" } : "Telling loopt nog"],
      ], rijen: verschillen.map((x) => x.rij) },
      { naam: "Alle tellingen", kolommen, rijen: alle.map((x) => x.rij) },
      { naam: "Niet geteld", kolommen: [
        { titel: "Artikelnr", breedte: 20 }, { titel: "Omschrijving", breedte: 34 }, { titel: "Locatie BBT", breedte: 16 },
        { titel: "BBT vrij nu", breedte: 11, type: "getal" }, { titel: "Gereserveerd nu", breedte: 12, type: "getal" }, { titel: "Totaal", breedte: 10, type: "getal" },
        { titel: "Aankoopprijs", breedte: 13, type: "euro" }, { titel: "Waarde", breedte: 14, type: "euro" }, { titel: "Open orders met reservatie", breedte: 28 },
      ], rijen: nietGeteld },
      { naam: "Nieuw of onbekend", kolommen: [
        { titel: "Artikelnr", breedte: 20 }, { titel: "Omschrijving", breedte: 34 }, { titel: "Aantal", breedte: 9, type: "getal" },
        { titel: "Locatie", breedte: 16 }, { titel: "Teller", breedte: 16 }, { titel: "Tijdstip", breedte: 17 },
      ], rijen: onbekend.map((l) => [l.sku, l.naam, l.aantal, l.locatie, l.teller, lokaal(l.tijd)]) },
      { naam: "Tellijnen (detail)", kolommen: [
        { titel: "Nr", breedte: 7, type: "getal" }, { titel: "Artikelnr", breedte: 20 }, { titel: "Omschrijving", breedte: 30 }, { titel: "Aantal", breedte: 9, type: "getal" },
        { titel: "BBT vrij bij telling", breedte: 11, type: "getal" }, { titel: "Gereserveerd bij telling", breedte: 12, type: "getal" }, { titel: "Locatie", breedte: 16 }, { titel: "Teller", breedte: 16 }, { titel: "Tijdstip", breedte: 17 },
        { titel: "Soort", breedte: 11 }, { titel: "Status", breedte: 22 },
      ], rijen: lijnen.map((l) => [l.id, l.sku, l.naam, l.aantal, l.bbt_stock ?? "", l.artikel_id === null || l.gereserveerd === null ? "" : num(l.gereserveerd), l.locatie, l.teller, lokaal(l.tijd), l.modus,
        l.ongedaan ? "ongedaan gemaakt" : l.vervangen_door ? `vervangen door nr ${l.vervangen_door}` : "geldig"]) },
    ];
  }
  const excelBuffer = () => maakXlsx(excelBladen());
  function schrijfExcel() {
    clearTimeout(excel.timer); excel.timer = null;
    const pad = path.join(EXPORT_DIR, bestandsnaam());
    try {
      const tmp = pad + ".tmp";
      fs.writeFileSync(tmp, excelBuffer());
      fs.renameSync(tmp, pad);
      excel.pad = pad; excel.laatst = new Date().toISOString(); excel.fout = "";
      return true;
    } catch (e) {
      excel.fout = /EBUSY|EPERM|EACCES/.test(e.code || "") ? "Excel-bestand is open op de pc. Sluit het; de app probeert elke minuut opnieuw." : "Excel schrijven mislukt: " + e.message;
      log("INVENTARIS: " + excel.fout);
      excel.timer = setTimeout(schrijfExcel, EXCEL_RETRY_MS); excel.timer.unref();
      return false;
    }
  }
  function planExcel() { if (!excel.timer) { excel.timer = setTimeout(schrijfExcel, EXCEL_DEBOUNCE_MS); excel.timer.unref(); } }

  // ------------------------------------------------ overzicht voor beheer
  function overzicht() {
    const { perArtikel, onbekend } = samenvatting(q.actief.all());
    const arts = q.alleArtikels.all();
    let metStock = 0, getelMetStock = 0, plus = 0, min = 0, lijnenVerschil = 0;
    const prijs = new Map();
    let metReservatie = 0;
    for (const a of arts) { prijs.set(a.id, a.prijs); if (a.gereserveerd > 0) metReservatie++; if (totaal(a) > 0) { metStock++; if (perArtikel.has(a.id)) getelMetStock++; } }
    for (const s of perArtikel.values()) {
      const w = r2((s.geteld - s.verwacht) * num(prijs.get(s.id)));
      if (s.geteld !== s.verwacht) lijnenVerschil++;
      if (w > 0) plus += w; else min += w;
    }
    const tellers = new Map();
    for (const l of q.actief.all()) {
      const t = tellers.get(l.teller) || { naam: l.teller, lijnen: 0, artikels: new Set(), onbekend: 0, laatst: "" };
      t.lijnen++; if (l.artikel_id === null) t.onbekend++; else t.artikels.add(l.artikel_id); t.laatst = l.tijd;
      tellers.set(l.teller, t);
    }
    return {
      artikels_totaal: arts.length, met_stock: metStock, geteld_met_stock: getelMetStock, nog_te_tellen: metStock - getelMetStock,
      geteld_totaal: perArtikel.size, onbekend: onbekend.length, lijnen_verschil: lijnenVerschil,
      waarde_plus: r2(plus), waarde_min: r2(min), waarde_netto: r2(plus + min),
      tellers: [...tellers.values()].map((t) => ({ naam: t.naam, lijnen: t.lijnen, artikels: t.artikels.size, onbekend: t.onbekend, laatst: t.laatst })).sort((a, b) => b.lijnen - a.lijnen),
      met_reservatie: metReservatie, reservatie_tijd: instelling("reservatie_tijd"), reservatie_fout: instelling("reservatie_fout"), reservatie_maanden: RES_MAANDEN,
      afgesloten: afgesloten(), gestart: instelling("gestart"), catalogus_tijd: instelling("catalogus_tijd"),
      excel: { map: EXPORT_DIR, bestand: bestandsnaam(), laatst: excel.laatst, fout: excel.fout }, live: klanten.size,
    };
  }

  // ------------------------------------------------ sessies + login-rem
  function sessie(req) {
    const t = parseCookies(req)[COOKIE]; if (!t) return null;
    const s = q.sessie.get(sha(t));
    return s && s.exp > Date.now() ? s : null;
  }
  const failures = new Map();
  const global = { n: 0, since: Date.now(), until: 0 };
  function ipOf(req) { const p = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean); return p.length ? p[p.length - 1] : req.socket.remoteAddress || "?"; }
  function locked(ip) { if (global.until > Date.now()) return true; const f = failures.get(ip); return !!(f && f.until > Date.now()); }
  function fail(ip) {
    if (Date.now() - global.since > 3600e3) { global.n = 0; global.since = Date.now(); }
    if (++global.n >= 20) { global.until = Date.now() + 15 * 60e3; global.n = 0; log("INVENTARIS: alle logins 15 min geblokkeerd"); }
    const f = failures.get(ip) || { n: 0, until: 0 }; f.n += 1;
    if (f.n >= 5) { f.until = Date.now() + 15 * 60e3; f.n = 0; log(`INVENTARIS: login geblokkeerd voor ${ip}`); }
    failures.set(ip, f);
  }

  // Eerste start: artikellijst meteen uit BBT halen.
  if (db.prepare("SELECT COUNT(*) n FROM artikels").get().n === 0) {
    setImmediate(() => laadCatalogus().catch((e) => log("INVENTARIS: artikels laden mislukt – " + e.message)));
  }

  // ------------------------------------------------ HTTP
  const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Content-Security-Policy": CSP };
  function json(res, status, body, extra = {}) {
    res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
    res.end(JSON.stringify(body));
  }
  function serveStatic(req, res, name) {
    const s = STATIC[name];
    if (!s) return false;
    let body; try { body = fs.readFileSync(path.join(PUBLIC_DIR, s[0])); } catch (_) { return false; }
    const headers = { ...BASE_HEADERS, "Content-Type": s[1], "Cache-Control": "no-cache" };
    if (/gzip/.test(String(req.headers["accept-encoding"] || "")) && body.length > 1024) { body = zlib.gzipSync(body); headers["Content-Encoding"] = "gzip"; headers.Vary = "Accept-Encoding"; }
    res.writeHead(200, headers); res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }
  const fromApp = (req) => req.headers["x-inventaris"] === "1" && String(req.headers["content-type"] || "").includes("application/json");
  async function body(req) { try { return JSON.parse(await readBody(req) || "{}"); } catch (_) { return null; } }
  const naamOk = (v) => str(v).slice(0, 40);

  return async function handleInventaris(req, res, url) {
    const raw = url.pathname;
    if (raw === "/inventaris") { res.writeHead(301, { Location: "/inventaris/" }); res.end(); return; }
    const sub = raw.slice("/inventaris/".length);

    if (!sub.startsWith("api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { fout: "Method not allowed" });
      if (serveStatic(req, res, sub)) return;
      return json(res, 404, { fout: "Niet gevonden" });
    }
    const route = sub.slice(4);

    if (route === "info" && req.method === "GET") {
      const s = sessie(req);
      return json(res, 200, { actief: true, app: APP_VERSIE, afgesloten: afgesloten(), ingelogd: !!s, naam: s ? s.naam : "", beheer: s ? !!s.beheer : false });
    }
    if (route === "login" && req.method === "POST") {
      if (!fromApp(req)) return json(res, 400, { fout: "Ongeldige aanvraag" });
      const ip = ipOf(req);
      if (locked(ip)) return json(res, 429, { fout: "Te veel foute pogingen. Probeer over 15 minuten opnieuw." });
      const p = (await body(req)) || {};
      const naam = naamOk(p.naam);
      if (naam.length < 2) return json(res, 400, { fout: "Vul je naam in." });
      const pin = String(p.pin || "").trim();
      const beheer = safeEqual(pin, ADMIN_PIN);
      if (!beheer && !safeEqual(pin, PIN)) { fail(ip); log(`INVENTARIS: foute pincode vanaf ${ip}`); return json(res, 401, { fout: "Foute pincode." }); }
      failures.delete(ip);
      const t = rnd(32); q.nieuweSessie.run(sha(t), naam, beheer ? 1 : 0, Date.now() + SESSION_TTL_MS);
      log(`INVENTARIS: ${naam} aangemeld${beheer ? " (beheer)" : ""} vanaf ${ip}`);
      return json(res, 200, { ok: true, naam, beheer }, { "Set-Cookie": `${COOKIE}=${t}; Path=/inventaris; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}` });
    }
    if (route === "logout" && req.method === "POST") {
      const t = parseCookies(req)[COOKIE]; if (t) q.wisSessie.run(sha(t));
      return json(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE}=; Path=/inventaris; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
    }

    const s = sessie(req);
    if (!s) return json(res, 401, { fout: "Inloggen vereist" });
    if (req.method === "POST" && !fromApp(req)) return json(res, 400, { fout: "Ongeldige aanvraag" });

    // ---- tellers
    if (route === "artikels" && req.method === "GET") {
      if (catalogusBezig && !q.alleArtikels.all().length) await catalogusBezig.catch(() => {});
      const c = catalogus();
      const gz = /gzip/.test(String(req.headers["accept-encoding"] || ""));
      res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...(gz ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}) });
      return res.end(gz ? c.gz : c.json);
    }
    if (route === "tellingen" && req.method === "GET") {
      const { perArtikel } = samenvatting(q.actief.all());
      const out = {}; for (const [id, x] of perArtikel) out[id] = publiek(x);
      return json(res, 200, { versie, app: APP_VERSIE, afgesloten: afgesloten(), catalogus: catalogusVersie(), tellingen: out });
    }
    if (route === "live" && req.method === "GET") {
      if (klanten.size >= 200) return json(res, 503, { fout: "Te veel verbindingen" });
      res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", Connection: "keep-alive" });
      res.write(`retry: 3000\nevent: hallo\ndata: ${JSON.stringify({ versie, afgesloten: afgesloten(), catalogus: catalogusVersie(), app: APP_VERSIE })}\n\n`);
      klanten.add(res);
      req.on("close", () => klanten.delete(res));
      return;
    }
    if (route === "laatste" && req.method === "GET") {
      const l = q.laatsteEigen.get(s.naam);
      return json(res, 200, { laatste: l ? { id: l.id, sku: l.sku, naam: l.naam, aantal: l.aantal, locatie: l.locatie, tijd: l.tijd } : null });
    }

    const schrijf = ["tel", "onbekend", "ongedaan"].includes(route) && req.method === "POST";
    if (schrijf && afgesloten()) return json(res, 423, { fout: "De telling is afgesloten. Wijzigen kan niet meer." });

    if (route === "tel" && req.method === "POST") {
      const p = await body(req); if (!p) return json(res, 400, { fout: "Ongeldige gegevens" });
      const a = q.artikel.get(Number(p.artikel_id));
      if (!a) return json(res, 404, { fout: "Artikel niet gevonden. Vernieuw de lijst." });
      const aantal = aantalUit(p.aantal);
      if (aantal === null) return json(res, 400, { fout: "Ongeldig aantal." });
      const modus = ["bijtellen", "vervangen"].includes(p.modus) ? p.modus : "";
      const locatie = str(p.locatie).slice(0, 60);
      const uit = transactie(() => {
        const bestaand = q.actiefArtikel.all(a.id);
        if (bestaand.length && !modus) {
          const sv = samenvatting(bestaand).perArtikel.get(a.id);
          return { conflict: { tellers: sv.tellers, geteld: sv.geteld, lijnen: sv.lijnen.map((l) => [l.teller, l.aantal, l.locatie]) } };
        }
        const r = q.insert.run(a.id, a.sku, a.naam, aantal, a.bbt_stock, a.gereserveerd || 0, a.prijs, locatie, s.naam, new Date().toISOString(), bestaand.length ? modus : "eerste");
        const id = Number(r.lastInsertRowid);
        if (modus === "vervangen") q.vervang.run(id, a.id, id);
        return { id };
      });
      if (uit.conflict) return json(res, 409, { fout: "al_geteld", ...uit.conflict });
      wijziging(a.id);
      return json(res, 201, { ok: true, id: uit.id, telling: publiek(samenvatting(q.actiefArtikel.all(a.id)).perArtikel.get(a.id)) });
    }
    if (route === "onbekend" && req.method === "POST") {
      const p = await body(req); if (!p) return json(res, 400, { fout: "Ongeldige gegevens" });
      const sku = str(p.sku).slice(0, 40), naam = str(p.naam).slice(0, 120), aantal = aantalUit(p.aantal);
      if (!sku && !naam) return json(res, 400, { fout: "Vul een artikelnummer of omschrijving in." });
      if (!aantal) return json(res, 400, { fout: "Ongeldig aantal." });
      const r = q.insert.run(null, sku, naam, aantal, null, null, null, str(p.locatie).slice(0, 60), s.naam, new Date().toISOString(), "onbekend");
      wijziging(null);
      return json(res, 201, { ok: true, id: Number(r.lastInsertRowid) });
    }
    if (route === "ongedaan" && req.method === "POST") {
      const p = (await body(req)) || {};
      const uit = transactie(() => {
        const l = q.laatsteEigen.get(s.naam);
        if (!l) return { fout: "Je hebt geen telling om ongedaan te maken." };
        if (Number(p.id) !== l.id) return { fout: "Je laatste telling is intussen veranderd. Probeer opnieuw." };
        q.maakOngedaan.run(l.id); q.herstel.run(l.id);
        return { l };
      });
      if (uit.fout) return json(res, 409, { fout: uit.fout });
      log(`INVENTARIS: ${s.naam} maakte telling ${uit.l.id} (${uit.l.sku}) ongedaan`);
      wijziging(uit.l.artikel_id);
      return json(res, 200, { ok: true, artikel_id: uit.l.artikel_id });
    }

    // ---- beheer
    if (route.startsWith("beheer/")) {
      if (!s.beheer) return json(res, 403, { fout: "Enkel voor beheer (beheerderspincode)." });
      const act = route.slice(7);
      if (act === "overzicht" && req.method === "GET") return json(res, 200, overzicht());
      if (act === "excel" && req.method === "GET") {
        const buf = excelBuffer();
        res.writeHead(200, { ...BASE_HEADERS, "Cache-Control": "no-store", "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${bestandsnaam()}"` });
        return res.end(buf);
      }
      if (req.method !== "POST") return json(res, 405, { fout: "Method not allowed" });
      const p = (await body(req)) || {};
      if (act === "vernieuwen") {
        try { const n = await laadCatalogus(); log(`INVENTARIS: BBT-stock vernieuwd door ${s.naam}`); return json(res, 200, { ok: true, artikels: n }); }
        catch (e) { log("INVENTARIS: vernieuwen mislukt – " + e.message); return json(res, 502, { fout: "BBT-stock vernieuwen mislukt: " + e.message }); }
      }
      if (act === "export") { const ok = schrijfExcel(); return json(res, ok ? 200 : 500, ok ? { ok: true, pad: excel.pad } : { fout: excel.fout }); }
      if (act === "afsluiten" || act === "heropenen") {
        zet("afgesloten", act === "afsluiten" ? "1" : "0");
        log(`INVENTARIS: telling ${act === "afsluiten" ? "afgesloten" : "heropend"} door ${s.naam}`);
        broadcast("status", { afgesloten: afgesloten() });
        wijziging(); schrijfExcel();
        return json(res, 200, { ok: true, afgesloten: afgesloten() });
      }
      if (act === "reset") {
        if (p.bevestig !== "RESET") return json(res, 400, { fout: "Typ RESET om te bevestigen." });
        // Eerst een reservekopie van de huidige Excel, dan alles wissen.
        const n = db.prepare("SELECT COUNT(*) n FROM tellingen").get().n;
        let kopie = "";
        if (n) {
          kopie = path.join(EXPORT_DIR, `inventaris_${instelling("gestart")}_voor-reset_${lokaal(new Date().toISOString()).replace(/[: ]/g, "")}.xlsx`);
          try { fs.writeFileSync(kopie, excelBuffer()); } catch (e) { return json(res, 500, { fout: "Reservekopie maken mislukt, reset niet uitgevoerd: " + e.message }); }
        }
        transactie(() => {
          db.exec("DELETE FROM tellingen; DELETE FROM sqlite_sequence WHERE name = 'tellingen';");
          zet("afgesloten", "0"); zet("gestart", vandaag());
        });
        log(`INVENTARIS: RESET door ${s.naam} (${n} tellijnen gewist${kopie ? ", kopie: " + kopie : ""})`);
        broadcast("reset", {});
        broadcast("status", { afgesloten: false });
        wijziging(); schrijfExcel();
        return json(res, 200, { ok: true, gewist: n, kopie });
      }
      return json(res, 404, { fout: "Niet gevonden" });
    }
    return json(res, 404, { fout: "Niet gevonden" });
  };
};

// Als de app niet ingesteld is: één duidelijke melding, de rest van de server draait gewoon verder.
function uitgeschakeld(reden) {
  return async function (req, res) {
    res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inventaris</title><body style="font-family:system-ui;padding:24px"><h1>Inventaris niet beschikbaar</h1><p>${String(reden).replace(/[<>&]/g, "")}</p></body>`);
  };
}

module.exports._internals = { rekVan, schoon };
