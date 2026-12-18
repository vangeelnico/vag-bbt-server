#!/usr/bin/env node
// Test inventaris-app: start de webserver met een testbestand (verzonnen artikels, of een eigen
// momentopname via INVENTARIS_FIXTURE) en controleert login, tellen, twee tellers tegelijk,
// bijtellen/vervangen, ongedaan maken, beheer, afsluiten, Excel en reset.
//   node test/inventaris.test.js
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert/strict");

const ROOT = path.join(__dirname, "..");
const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "invtest-"));
const EXPORT = path.join(DATA, "export");
const PIN = "4321", ADMIN = "987654";

// Verzonnen artikels (geen echte prijzen in de repo)
const FIXTURE = process.env.INVENTARIS_FIXTURE || path.join(DATA, "artikels.json");
const ORDERS = process.env.INVENTARIS_ORDERS_FIXTURE || path.join(DATA, "orders.json");
if (!process.env.INVENTARIS_FIXTURE) {
  const a = (id, sku, name, stock, loc, prijs, extra = {}) => ({ id, stock_number: sku, stock_number_clean: sku.replace(/[^A-Za-z0-9]/g, ""), name, current_stock: String(stock), location: loc, location_name: null, purchase_price: String(prijs), barcode: sku.replace(/\s/g, ""), track_stock: 1, active: 1, ...extra });
  fs.writeFileSync(FIXTURE, JSON.stringify([
    a(1, "A 000 111 22 33", "testfilter", 4, "A/1/A", 10),
    a(2, "B000222", "testbout", 10, "A/1/B", 0.5),
    a(3, "C000333", "testlamp", 0, "", 100),
    a(4, "D000444", "testpomp", 1, "B/2/C", 250),
    a(5, "E000555", "werkuur", 0, "", 0, { track_stock: 0 }),
    a(6, "F000666", "inactief", 3, "A/1/A", 5, { active: 0 }),
  ]));
  // Reservaties: enkel open orders van het type werkorder/leveringsbon/bestelbon/ticket tellen mee.
  const o = (id, nr, type, status, lijnen) => ({ id, order_number_full: nr, order_type: type, invoiced: status, order_content: lijnen.map(([sku, n]) => ({ product_id: sku, amount: n })) });
  fs.writeFileSync(ORDERS, JSON.stringify([
    o(1, "26-0001", 1, 2, [["C000333", 1], ["WU", 0.5]]),    // open werkorder → testlamp 1 gereserveerd
    o(2, "26-0002", 1, 1, [["B000222", 4]]),                 // gefactureerd → telt niet
    o(3, "26-0003", 4, 2, [["B000222", 2]]),                 // offerte → telt niet
    o(1, "26-0001", 1, 2, [["C000333", 1]]),                 // zelfde order dubbel (overlappende maanden) → 1 keer
  ]));
}

let failures = 0;
async function t(name, fn) { try { await fn(); console.log("  ok  " + name); } catch (e) { failures++; console.log("  FOUT " + name + "\n       " + (e.stack || e.message).split("\n").slice(0, 3).join("\n       ")); } }
const H = { "X-Inventaris": "1", "Content-Type": "application/json" };

function client() {
  let cookie = "";
  return async function call(p, body, method) {
    const res = await fetch(`${BASE}/inventaris/api/${p}`, { method: method || (body ? "POST" : "GET"), headers: { ...H, Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    const ct = res.headers.get("content-type") || "";
    return { status: res.status, data: ct.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
}

(async () => {
  const srv = spawn(process.execPath, [path.join(ROOT, "server", "http.js")], {
    env: { ...process.env, PUBLIC_URL: "https://test.example", ADMIN_PASSWORD: "x".repeat(16), INVENTARIS_PIN: PIN, INVENTARIS_ADMIN_PIN: ADMIN,
      INVENTARIS_FIXTURE: FIXTURE, INVENTARIS_ORDERS_FIXTURE: ORDERS, INVENTARIS_EXPORT_DIR: EXPORT, DATA_DIR: DATA, PORT: String(PORT), BBT_API_KEY: "", STOCK_PASSWORD: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = ""; srv.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/"); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }
  console.log("Inventaris-test");

  const jan = client(), piet = client(), baas = client();
  let artikels = [];

  await t("zonder login: 401, foute pin: 401", async () => {
    assert.equal((await jan("tellingen")).status, 401);
    assert.equal((await jan("login", { naam: "Jan", pin: "0000" })).status, 401);
    assert.equal((await jan("tel", { artikel_id: 1, aantal: 1 })).status, 401);
  });
  await t("aanmelden teller en beheer", async () => {
    assert.equal((await jan("login", { naam: "Jan", pin: PIN })).data.beheer, false);
    assert.equal((await piet("login", { naam: "Piet", pin: PIN })).status, 200);
    assert.equal((await baas("login", { naam: "Nico", pin: ADMIN })).data.beheer, true);
  });
  await t("artikellijst: enkel actief + track_stock, ook stock 0", async () => {
    const r = await jan("artikels");
    artikels = r.data.artikels;
    const ids = artikels.map((x) => x[0]).sort();
    if (!process.env.INVENTARIS_FIXTURE) {
      assert.deepEqual(ids, [1, 2, 3, 4]);
      const lamp = artikels.find((x) => x[0] === 3), bout = artikels.find((x) => x[0] === 2);
      assert.equal(lamp[6], 1, "testlamp: 1 gereserveerd"); assert.equal(lamp[7], "26-0001");
      assert.equal(bout[6], 0, "gefactureerd/offerte telt niet");
    }
    assert.ok(artikels.length > 0);
  });
  await t("eerste telling + BBT-stock bij telling bewaard", async () => {
    const r = await jan("tel", { artikel_id: 1, aantal: 3, locatie: "A/1" });
    assert.equal(r.status, 201); assert.equal(r.data.telling.geteld, 3); assert.deepEqual(r.data.telling.tellers, ["Jan"]);
  });
  await t("al geteld zonder keuze → 409 met naam en aantal", async () => {
    const r = await piet("tel", { artikel_id: 1, aantal: 2 });
    assert.equal(r.status, 409); assert.deepEqual(r.data.tellers, ["Jan"]); assert.equal(r.data.geteld, 3);
  });
  await t("bijtellen telt op (twee plaatsen)", async () => {
    const r = await piet("tel", { artikel_id: 1, aantal: 2, locatie: "magazijn", modus: "bijtellen" });
    assert.equal(r.data.telling.geteld, 5); assert.deepEqual(r.data.telling.tellers, ["Jan", "Piet"]);
  });
  await t("vervangen vervangt alle vorige lijnen", async () => {
    const r = await jan("tel", { artikel_id: 1, aantal: 4, modus: "vervangen" });
    assert.equal(r.data.telling.geteld, 4); assert.deepEqual(r.data.telling.tellers, ["Jan"]);
  });
  await t("ongedaan maken herstelt de vervangen lijnen", async () => {
    const l = (await jan("laatste")).data.laatste;
    assert.equal(l.aantal, 4);
    assert.equal((await jan("ongedaan", { id: l.id })).status, 200);
    const tel = (await jan("tellingen")).data.tellingen["1"];
    assert.equal(tel.geteld, 5);
  });
  await t("twee tellers tegelijk op hetzelfde artikel: één ok, één waarschuwing", async () => {
    const [a, b] = await Promise.all([jan("tel", { artikel_id: 2, aantal: 10 }), piet("tel", { artikel_id: 2, aantal: 9 })]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const tel = (await jan("tellingen")).data.tellingen["2"];
    assert.equal(tel.lijnen.length, 1);
  });
  await t("artikel met BBT-stock 0 kan geteld worden", async () => {
    assert.equal((await piet("tel", { artikel_id: 3, aantal: 1 })).status, 201);
  });
  await t("niet gevonden in lijst → nieuw/onbekend", async () => {
    assert.equal((await piet("onbekend", { sku: "X999", naam: "onbekende kabel", aantal: 2, locatie: "C/3" })).status, 201);
    assert.equal((await piet("onbekend", { sku: "", naam: "", aantal: 2 })).status, 400);
  });
  await t("ongeldige invoer geweigerd", async () => {
    assert.equal((await jan("tel", { artikel_id: 4, aantal: -1 })).status, 400);
    assert.equal((await jan("tel", { artikel_id: 4, aantal: "abc" })).status, 400);
    assert.equal((await jan("tel", { artikel_id: 99999, aantal: 1 })).status, 404);
  });
  await t("live updates (SSE) sturen een telling door", async () => {
    const ctrl = new AbortController();
    const login = await fetch(`${BASE}/inventaris/api/login`, { method: "POST", headers: H, body: JSON.stringify({ naam: "Kijker", pin: PIN }) });
    const c = login.headers.get("set-cookie").split(";")[0];
    const res = await fetch(`${BASE}/inventaris/api/live`, { headers: { Cookie: c }, signal: ctrl.signal });
    const reader = res.body.getReader(); let buf = "";
    setTimeout(() => jan("tel", { artikel_id: 4, aantal: 1 }), 100);
    const deadline = Date.now() + 3000;
    while (!/event: telling[\s\S]*"id":4/.test(buf) && Date.now() < deadline) { const { value, done } = await reader.read(); if (done) break; buf += Buffer.from(value).toString(); }
    ctrl.abort();
    assert.match(buf, /event: telling/);
  });
  await t("beheer: enkel met beheerderspincode", async () => {
    assert.equal((await jan("beheer/overzicht")).status, 403);
    assert.equal((await jan("beheer/reset", { bevestig: "RESET" })).status, 403);
  });
  await t("beheer: overzicht klopt", async () => {
    if (process.env.INVENTARIS_FIXTURE) return;
    const o = (await baas("beheer/overzicht")).data;
    assert.equal(o.met_stock, 4);           // artikels 1, 2, 4 + 3 (enkel gereserveerd)
    assert.equal(o.met_reservatie, 1);
    assert.equal(o.geteld_met_stock, 4);
    assert.equal(o.nog_te_tellen, 0);
    assert.equal(o.onbekend, 1);
    // verschillen: art1 5−4=+1×10, art2 (10 of 9)−10, art3 1−(0 vrij + 1 gereserveerd)=0, art4 1−1=0
    const tel2 = (await jan("tellingen")).data.tellingen["2"].geteld;
    assert.equal(o.waarde_netto, 10 + (tel2 - 10) * 0.5);
    assert.deepEqual(o.tellers.map((x) => x.naam).sort(), ["Jan", "Piet"]);
  });
  await t("Excel exporteren + downloaden", async () => {
    const r = await baas("beheer/export", {});
    assert.equal(r.status, 200); assert.ok(fs.existsSync(r.data.pad), r.data.pad);
    assert.match(path.basename(r.data.pad), /^inventaris_\d{4}-\d{2}-\d{2}\.xlsx$/);
    const d = await baas("beheer/excel");
    assert.equal(d.status, 200); assert.equal(d.data.slice(0, 2).toString(), "PK");
  });
  await t("afsluiten blokkeert wijzigen, heropenen geeft weer vrij", async () => {
    await baas("beheer/afsluiten", {});
    assert.equal((await jan("tel", { artikel_id: 4, aantal: 2, modus: "bijtellen" })).status, 423);
    assert.equal((await jan("onbekend", { sku: "Y", aantal: 1 })).status, 423);
    await baas("beheer/heropenen", {});
    assert.equal((await jan("tel", { artikel_id: 4, aantal: 2, modus: "vervangen" })).status, 201);
  });
  await t("reset: eerst kopie, dan alles leeg", async () => {
    assert.equal((await baas("beheer/reset", { bevestig: "ja" })).status, 400);
    const r = await baas("beheer/reset", { bevestig: "RESET" });
    assert.equal(r.status, 200); assert.ok(r.data.gewist > 0); assert.ok(fs.existsSync(r.data.kopie));
    assert.deepEqual((await jan("tellingen")).data.tellingen, {});
    assert.equal((await jan("laatste")).data.laatste, null);
  });
  await t("rekken per letter", async () => {
    const { rekVan } = require(path.join(ROOT, "server", "inventaris.js"))._internals;
    assert.equal(rekVan("A/78/H"), "A"); assert.equal(rekVan("a / 10 / b"), "A"); assert.equal(rekVan("Z91A"), "Z");
    assert.equal(rekVan("B-12"), "B"); assert.equal(rekVan("magazijn boven wc"), "OVERIGE"); assert.equal(rekVan("Klant"), "OVERIGE"); assert.equal(rekVan(""), "");
  });
  await t("barcodelezer voor iPhone wordt geserveerd", async () => {
    const r = await fetch(`${BASE}/inventaris/zxing.min.js`);
    assert.equal(r.status, 200); assert.match(await r.text(), /MultiFormatReader/);
  });
  await t("Stockviewer blijft onaangeroerd (/stock antwoordt nog)", async () => {
    assert.equal((await fetch(`${BASE}/stock/`)).status, 200);
  });

  srv.kill();
  if (failures) { console.log(`\n${failures} test(s) mislukt.\n--- serverlog ---\n${log}`); process.exit(1); }
  console.log(`\nAlles ok. (Excel en data in ${DATA})`);
})();
