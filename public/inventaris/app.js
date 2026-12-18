// Inventaris-app VAG N.V. – telscherm + beheer. Geen externe bibliotheken.
"use strict";
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const schoon = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const getal = (n) => Number(n || 0).toLocaleString("nl-BE", { maximumFractionDigits: 2 });
  const euro = (n) => Number(n || 0).toLocaleString("nl-BE", { style: "currency", currency: "EUR" });
  const invoer = (n) => String(Math.max(0, Math.round((Number(n) || 0) * 100) / 100)).replace(".", ",");
  const parseAantal = (v) => { const s = String(v ?? "").trim().replace(",", "."); if (s === "" || !/^\d*\.?\d*$/.test(s)) return NaN; return Math.round(parseFloat(s) * 100) / 100; };
  function tijd(iso) {
    if (!iso) return "";
    const d = new Date(iso); const vandaag = new Date().toDateString() === d.toDateString();
    const u = d.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" });
    return vandaag ? u : d.toLocaleDateString("nl-BE", { day: "2-digit", month: "2-digit" }) + " " + u;
  }
  // Rek = de letter(s) vooraan: "A/78/H" → "A", "Z91A" → "Z". Vrije tekst → "OVERIGE", geen locatie → "-".
  function rekVan(loc) {
    const t = String(loc || "").trim().toUpperCase();
    if (!t) return "-";
    const m = t.match(/^([A-Z]{1,3})(?=\s*[/\-.]?\s*\d|\s*\/)/);
    return m ? m[1] : "OVERIGE";
  }
  const rekNaam = (r) => (r === "-" ? "Zonder locatie" : r === "OVERIGE" ? "Overige locaties" : "Rek " + r);
  const opslag = {
    get: (k, d) => { try { const v = localStorage.getItem("inv_" + k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
    set: (k, v) => { try { localStorage.setItem("inv_" + k, JSON.stringify(v)); } catch (_) {} },
  };

  // ------------------------------------------------ toestand
  const st = {
    naam: "", beheer: false, app: "", afgesloten: false, catalogus: 0,
    artikels: [], byId: new Map(), tellingen: new Map(),
    filter: "te-tellen", rek: "", zoek: "", limiet: 60,
    open: null, modus: "", es: null,
  };

  // ------------------------------------------------ API
  async function api(pad, opts = {}) {
    const init = { credentials: "same-origin", headers: { "X-Inventaris": "1" }, ...opts };
    if (opts.body !== undefined) { init.method = init.method || "POST"; init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
    let res;
    try { res = await fetch("api/" + pad, init); } catch (_) { throw Object.assign(new Error("Geen verbinding met de server."), { status: 0 }); }
    let data = {}; try { data = await res.json(); } catch (_) {}
    if (res.status === 401 && pad !== "login") { toonLogin(); throw Object.assign(new Error("Opnieuw aanmelden."), { status: 401 }); }
    if (!res.ok) throw Object.assign(new Error(data.fout || "Fout " + res.status), { status: res.status, data });
    return data;
  }
  let toastTimer;
  function toast(tekst, soort = "") {
    const t = $("#toast"); t.textContent = tekst; t.className = "toast " + soort; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), soort === "fout" ? 5000 : 2500);
  }
  function scherm(id) { for (const s of $$(".scherm")) s.hidden = s.id !== id; window.scrollTo(0, 0); }

  // ------------------------------------------------ aanmelden
  function toonLogin() {
    sluitLive(); scherm("scherm-login");
    const namen = opslag.get("namen", []);
    $("#login-namen").innerHTML = namen.map((n) => `<button type="button" class="chip">${esc(n)}</button>`).join("");
    if (!$("#login-naam").value) $("#login-naam").value = opslag.get("naam", "");
  }
  $("#login-namen").addEventListener("click", (e) => { const b = e.target.closest(".chip"); if (b) { $("#login-naam").value = b.textContent; $("#login-pin").focus(); } });
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault(); $("#login-fout").textContent = "";
    const naam = $("#login-naam").value.trim(), pin = $("#login-pin").value.trim();
    try {
      const r = await api("login", { body: { naam, pin } });
      opslag.set("naam", r.naam);
      opslag.set("namen", [r.naam, ...opslag.get("namen", []).filter((n) => n !== r.naam)].slice(0, 8));
      $("#login-pin").value = "";
      st.naam = r.naam; st.beheer = r.beheer;
      start();
    } catch (err) { $("#login-fout").textContent = err.message; }
  });
  $("#knop-afmelden").addEventListener("click", async () => {
    if (!confirm("Afmelden op dit toestel?")) return;
    try { await api("logout", { body: {} }); } catch (_) {}
    toonLogin();
  });

  // ------------------------------------------------ data laden
  async function laadArtikels() {
    const d = await api("artikels");
    st.catalogus = d.versie;
    st.artikels = d.artikels.map(([id, sku, naam, loc, stock, bc, res, ord]) => {
      const lc = String(loc || "");
      const vrij = Number(stock) || 0, gres = Number(res) || 0;
      // tot = wat er verwacht wordt: vrije BBT-stock + gereserveerd op open orders
      return { id, sku, naam, loc: lc, vrij, res: gres, ord: ord || "", tot: Math.round((vrij + gres) * 100) / 100, skuC: schoon(sku), bc: bc || "", rek: rekVan(lc), z: (sku + " " + naam + " " + lc).toLowerCase() };
    });
    st.byId = new Map(st.artikels.map((a) => [a.id, a]));
    vulRekken();
  }
  async function laadTellingen() {
    const d = await api("tellingen");
    st.tellingen = new Map(Object.entries(d.tellingen).map(([k, v]) => [Number(k), v]));
    zetAfgesloten(d.afgesloten);
    if (d.catalogus !== st.catalogus) await laadArtikels();
  }
  function vulRekken() {
    const tel = new Map();
    for (const a of st.artikels) if (a.rek && (a.tot > 0 || st.tellingen.has(a.id))) tel.set(a.rek, (tel.get(a.rek) || 0) + 1);
    const achteraan = (r) => (r === "OVERIGE" ? 1 : r === "-" ? 2 : 0);   // "Overige" en "Zonder locatie" onderaan
    const opts = [...tel.keys()].sort((x, y) => achteraan(x) - achteraan(y) || x.localeCompare(y, "nl", { numeric: true }));
    const huidig = st.rek;
    $("#rek").innerHTML = `<option value="">Alle rekken</option>` + opts.map((r) => `<option value="${esc(r)}">${esc(rekNaam(r))} (${tel.get(r)})</option>`).join("");
    $("#rek").value = opts.includes(huidig) ? huidig : "";
    st.rek = $("#rek").value;
  }
  function zetAfgesloten(v) {
    st.afgesloten = !!v;
    $("#afgesloten-banner").hidden = !st.afgesloten;
    $("#knop-onbekend").disabled = st.afgesloten;
    $("#knop-ongedaan").disabled = st.afgesloten;
  }

  // ------------------------------------------------ live (SSE)
  let offlineTimer;
  function sluitLive() { if (st.es) { st.es.close(); st.es = null; } }
  function live() {
    sluitLive();
    const es = new EventSource("api/live"); st.es = es;
    es.addEventListener("open", () => { clearTimeout(offlineTimer); $("#offline-banner").hidden = true; });
    es.addEventListener("error", () => {
      clearTimeout(offlineTimer);
      offlineTimer = setTimeout(() => { if (st.es === es && es.readyState !== 1) $("#offline-banner").hidden = false; }, 4000);
      if (es.readyState === 2) setTimeout(async () => { if (st.es !== es) return; try { await api("info"); live(); } catch (_) {} }, 5000);
    });
    es.addEventListener("hallo", async (e) => {
      const d = JSON.parse(e.data);
      if (st.app && d.app !== st.app) return location.reload();   // nieuwe versie van de app
      try { if (d.catalogus !== st.catalogus) await laadArtikels(); await laadTellingen(); teken(); } catch (_) {}
    });
    es.addEventListener("telling", (e) => {
      const d = JSON.parse(e.data);
      if (d.id !== null) { if (d.telling) st.tellingen.set(d.id, d.telling); else st.tellingen.delete(d.id); }
      tekenStraks(); if (!$("#scherm-beheer").hidden) beheerStraks();
      if (st.open && st.open.id === d.id) toonWaarschuwing();
    });
    es.addEventListener("status", (e) => { zetAfgesloten(JSON.parse(e.data).afgesloten); if (!$("#scherm-beheer").hidden) beheerStraks(); });
    es.addEventListener("catalogus", async () => { try { await laadArtikels(); teken(); toast("BBT-stock is vernieuwd"); } catch (_) {} });
    es.addEventListener("reset", async () => { try { await laadTellingen(); teken(); toast("De telling werd gereset"); } catch (_) {} });
  }

  // ------------------------------------------------ zoeken + lijst
  function resultaten() {
    const q = st.zoek.trim().toLowerCase(); const qc = schoon(q); const woorden = q.split(/\s+/).filter(Boolean);
    const uit = [];
    for (const a of st.artikels) {
      const t = st.tellingen.get(a.id);
      if (st.filter === "geteld" && !t) continue;
      if (st.filter === "te-tellen" && (t || (!q && a.tot <= 0))) continue;
      if (st.filter === "alles" && !q && !st.rek && a.tot <= 0 && !t) continue; // lege zoekopdracht: enkel artikels met stock
      if (st.rek && a.rek !== st.rek) continue;
      let score = 0;
      if (q) {
        if (qc.length >= 2 && (a.skuC === qc || a.bc === qc)) score = 0;
        else if (qc.length >= 2 && a.skuC.startsWith(qc)) score = 1;
        else if (qc.length >= 3 && (a.skuC.includes(qc) || (a.bc && a.bc.includes(qc)))) score = 2;
        else if (woorden.every((w) => a.z.includes(w))) score = 3;
        else continue;
        if (a.tot <= 0) score += 0.5;
      }
      uit.push([score, a]);
    }
    if (q) uit.sort((x, y) => x[0] - y[0] || x[1].skuC.localeCompare(y[1].skuC));
    return uit.map((x) => x[1]);
  }
  // Gereserveerd op open orders: zit al niet meer in de vrije BBT-stock, maar ligt (meestal) nog in het magazijn.
  function resHtml(a, lang) {
    if (!(a.res > 0)) return "";
    return `<span class="res">waarvan <b>${getal(a.res)}</b> gereserveerd (vrij ${getal(a.vrij)})${lang && a.ord ? "<br>Orders: " + esc(a.ord) : ""}</span>`;
  }
  function kaartHtml(a) {
    const t = st.tellingen.get(a.id);
    let vink = "";
    if (t) {
      const versch = t.geteld !== a.tot;
      vink = `<div class="vink${versch ? " verschil" : ""}">✓ Geteld: ${getal(t.geteld)} – ${esc(t.tellers.join(", "))} ${esc(tijd(t.tijd))}</div>`;
    }
    return `<button class="kaart${t ? " geteld" : ""}" data-id="${a.id}">
      <div class="sku">${esc(a.sku)}</div><div class="naam">${esc(a.naam) || "<i>(geen omschrijving)</i>"}</div>
      <div class="meta"><span>📍 <b>${esc(a.loc) || "–"}</b></span><span>Stock: <b>${getal(a.tot)}</b></span>${resHtml(a)}</div>${vink}</button>`;
  }
  function teken() {
    if ($("#scherm-tellen").hidden) return;
    const r = resultaten();
    const lijst = $("#lijst");
    lijst.innerHTML = r.length ? r.slice(0, st.limiet).map(kaartHtml).join("")
      : `<div class="leeg">${st.zoek ? "Niets gevonden voor “" + esc(st.zoek) + "”.<br>Gebruik de oranje knop hieronder om het artikel toe te voegen." : st.filter === "te-tellen" ? "Alles in deze selectie is geteld 🎉" : "Geen artikels in deze selectie."}</div>`;
    $("#knop-meer").hidden = r.length <= st.limiet;
    $("#knop-meer").textContent = `Meer tonen (${r.length - st.limiet} extra)`;
    let metStock = 0, gedaan = 0, mijn = 0;
    for (const a of st.artikels) {
      const t = st.tellingen.get(a.id);
      if (a.tot > 0 && (!st.rek || a.rek === st.rek)) { metStock++; if (t) gedaan++; }
      if (t && t.tellers.includes(st.naam)) mijn++;
    }
    $("#teller-info").textContent = `${r.length} ${r.length === 1 ? "artikel" : "artikels"} · ${st.rek ? rekNaam(st.rek) + ": " : ""}${gedaan} van ${metStock} met stock geteld`;
    $("#voortgang").textContent = `Jij: ${mijn} ${mijn === 1 ? "artikel" : "artikels"} geteld`;
  }
  let tekenTimer; function tekenStraks() { clearTimeout(tekenTimer); tekenTimer = setTimeout(teken, 150); }

  let zoekTimer;
  $("#zoek").addEventListener("input", () => { clearTimeout(zoekTimer); zoekTimer = setTimeout(() => { st.zoek = $("#zoek").value; st.limiet = 60; teken(); }, 120); });
  $("#zoek").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault(); st.zoek = $("#zoek").value; teken();
    const r = resultaten(); if (r.length === 1) openTel(r[0]);           // bv. barcodescanner als toetsenbord
  });
  for (const b of $$(".filter")) b.addEventListener("click", () => { st.filter = b.dataset.filter; opslag.set("filter", st.filter); st.limiet = 60; zetFilterKnoppen(); teken(); });
  function zetFilterKnoppen() { for (const b of $$(".filter")) b.classList.toggle("aan", b.dataset.filter === st.filter); }
  $("#rek").addEventListener("change", () => { st.rek = $("#rek").value; st.limiet = 60; teken(); window.scrollTo(0, 0); });
  $("#knop-meer").addEventListener("click", () => { st.limiet += 100; teken(); });
  $("#lijst").addEventListener("click", (e) => { const k = e.target.closest(".kaart"); if (k) openTel(st.byId.get(Number(k.dataset.id))); });

  // ------------------------------------------------ telvenster
  function openTel(a) {
    if (!a) return;
    st.open = a; st.modus = "";
    $("#v-sku").textContent = a.sku; $("#v-naam").textContent = a.naam || "";
    $("#v-info").innerHTML = `<span>📍 Locatie BBT: <b>${esc(a.loc) || "–"}</b></span><span>Stock: <b>${getal(a.tot)}</b></span>${resHtml(a, true)}`;
    $("#v-aantal").value = st.tellingen.get(a.id) ? "0" : invoer(a.tot);   // standaard de verwachte stock (vrij + gereserveerd): klopt het, dan meteen Opslaan
    $("#v-locatie").value = opslag.get("locatie", "") || a.loc || "";
    $("#v-fout").textContent = "";
    toonWaarschuwing();
    for (const b of $$("#venster button, #venster input")) b.disabled = st.afgesloten && b.id !== "v-sluit";
    $("#venster").hidden = false;
  }
  function toonWaarschuwing() {
    const a = st.open; if (!a) return;
    const t = st.tellingen.get(a.id);
    $("#v-waarschuwing").hidden = !t;
    if (!t) { st.modus = ""; return; }
    const wie = (t.lijnen || []).map(([n, x, l]) => `${n} (aantal ${getal(x)}${l ? ", " + l : ""})`);
    $("#v-waarschuwing-tekst").textContent = `Al geteld door ${wie.join(" en ")}${wie.length > 1 ? " – samen " + getal(t.geteld) : ""}. Bijtellen of vervangen?`;
    for (const b of $$(".keuze-knop")) b.classList.toggle("aan", b.dataset.modus === st.modus);
  }
  function sluitTel() { $("#venster").hidden = true; st.open = null; }
  $("#v-sluit").addEventListener("click", sluitTel);
  $("#venster").addEventListener("click", (e) => { if (e.target.id === "venster") sluitTel(); });
  for (const b of $$(".keuze-knop")) b.addEventListener("click", () => {
    st.modus = b.dataset.modus; toonWaarschuwing(); $("#v-fout").textContent = "";
    if (st.open) $("#v-aantal").value = st.modus === "vervangen" ? invoer(st.open.tot) : "0";   // bijtellen: enkel wat hier extra ligt
  });
  for (const b of $$(".stap")) b.addEventListener("click", () => {
    const v = parseAantal($("#v-aantal").value); const n = (Number.isFinite(v) ? v : 0) + Number(b.dataset.stap);
    $("#v-aantal").value = String(Math.max(0, Math.round(n * 100) / 100)).replace(".", ",");
  });
  $("#v-aantal").addEventListener("focus", () => setTimeout(() => $("#v-aantal").select(), 0));
  $("#v-opslaan").addEventListener("click", async () => {
    const a = st.open; if (!a) return;
    const aantal = parseAantal($("#v-aantal").value);
    if (!Number.isFinite(aantal) || aantal < 0) { $("#v-fout").textContent = "Geef een geldig aantal."; return; }
    if (st.tellingen.get(a.id) && !st.modus) { $("#v-fout").textContent = "Kies eerst: bijtellen of vervangen."; return; }
    const locatie = $("#v-locatie").value.trim();
    $("#v-opslaan").disabled = true;
    try {
      const r = await api("tel", { body: { artikel_id: a.id, aantal, locatie, modus: st.modus || undefined } });
      st.tellingen.set(a.id, r.telling);
      opslag.set("locatie", locatie);
      sluitTel();
      toast(`Opgeslagen: ${a.sku} = ${getal(r.telling.geteld)}`, "ok");
      if (st.zoek) { $("#zoek").value = ""; st.zoek = ""; }
      teken();
    } catch (err) {
      if (err.status === 409 && err.data && err.data.fout === "al_geteld") {
        st.tellingen.set(a.id, { geteld: err.data.geteld, tellers: err.data.tellers, lijnen: err.data.lijnen, tijd: new Date().toISOString() });
        st.modus = ""; toonWaarschuwing();
        $("#v-fout").textContent = "Iemand telde dit artikel net. Kies bijtellen of vervangen.";
      } else $("#v-fout").textContent = err.message;
    } finally { $("#v-opslaan").disabled = st.afgesloten; }
  });

  // ------------------------------------------------ onbekend artikel
  $("#knop-onbekend").addEventListener("click", () => {
    $("#o-sku").value = /\d/.test(st.zoek) ? st.zoek.trim().toUpperCase() : "";
    $("#o-naam").value = /\d/.test(st.zoek) ? "" : st.zoek.trim();
    $("#o-aantal").value = "1"; $("#o-locatie").value = opslag.get("locatie", ""); $("#o-fout").textContent = "";
    $("#venster-onbekend").hidden = false;
  });
  $("#o-sluit").addEventListener("click", () => ($("#venster-onbekend").hidden = true));
  $("#onbekend-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const aantal = parseAantal($("#o-aantal").value);
    if (!Number.isFinite(aantal) || aantal <= 0) { $("#o-fout").textContent = "Geef een geldig aantal."; return; }
    try {
      await api("onbekend", { body: { sku: $("#o-sku").value, naam: $("#o-naam").value, aantal, locatie: $("#o-locatie").value } });
      opslag.set("locatie", $("#o-locatie").value.trim());
      $("#venster-onbekend").hidden = true; toast("Nieuw artikel opgeslagen", "ok");
      $("#zoek").value = ""; st.zoek = ""; teken();
    } catch (err) { $("#o-fout").textContent = err.message; }
  });

  // ------------------------------------------------ ongedaan maken
  $("#knop-ongedaan").addEventListener("click", async () => {
    try {
      const { laatste: l } = await api("laatste");
      if (!l) return toast("Je hebt nog niets geteld.");
      if (!confirm(`Je laatste telling ongedaan maken?\n\n${l.sku} – ${l.naam || ""}\nAantal: ${getal(l.aantal)}${l.locatie ? " (" + l.locatie + ")" : ""}\nOm ${tijd(l.tijd)}`)) return;
      const r = await api("ongedaan", { body: { id: l.id } });
      if (r.artikel_id !== null) await laadTellingen();
      teken(); toast("Ongedaan gemaakt", "ok");
    } catch (err) { toast(err.message, "fout"); }
  });

  // ------------------------------------------------ barcode (enkel als de browser het kan)
  // Android/Chrome: ingebouwde BarcodeDetector. iPhone/Safari: ZXing-lezer (zxing.min.js, pas geladen bij de eerste scan).
  let scanStream = null, scanLoop = null;
  const FORMATS = ["code_128", "code_39", "code_93", "ean_13", "ean_8", "upc_a", "itf", "codabar", "qr_code", "data_matrix"];
  function laadZxing() {
    if (window.ZXing) return Promise.resolve();
    return new Promise((ok, nok) => { const sc = document.createElement("script"); sc.src = "zxing.min.js"; sc.onload = ok; sc.onerror = () => nok(new Error("Barcodelezer laden mislukt.")); document.head.appendChild(sc); });
  }
  async function maakLezer() {
    if ("BarcodeDetector" in window) {
      try {
        const formats = (await BarcodeDetector.getSupportedFormats()).filter((f) => FORMATS.includes(f));
        if (formats.length) { const det = new BarcodeDetector({ formats }); return async (v) => { const c = await det.detect(v); return c.length ? c[0].rawValue : null; }; }
      } catch (_) {}
    }
    await laadZxing();
    const Z = window.ZXing, B = Z.BarcodeFormat;
    const hints = new Map();
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [B.CODE_128, B.CODE_39, B.CODE_93, B.EAN_13, B.EAN_8, B.UPC_A, B.ITF, B.CODABAR, B.QR_CODE, B.DATA_MATRIX]);
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    const reader = new Z.MultiFormatReader(); reader.setHints(hints);
    const cv = document.createElement("canvas"); const ctx = cv.getContext("2d", { willReadFrequently: true });
    return async (v) => {
      const w = v.videoWidth, h = v.videoHeight; if (!w || !h) return null;
      const sc = Math.min(1, 1280 / w); cv.width = Math.round(w * sc); cv.height = Math.round(h * sc);
      ctx.drawImage(v, 0, 0, cv.width, cv.height);
      try { return reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(cv)))).getText(); }
      catch (_) { return null; } finally { reader.reset(); }
    };
  }
  async function vraagCamera() {
    try { return await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }); }
    catch (e) {
      if (e && e.name === "NotAllowedError") throw e;
      return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });   // terugval: gelijk welke camera
    }
  }
  async function startScan() {
    $("#knop-scan").disabled = true;
    let stap = "camera";
    try {
      scanStream = await vraagCamera();                       // eerst de camera (dicht bij de tik van de gebruiker)
      const v = $("#scan-video");
      v.muted = true; v.setAttribute("playsinline", ""); v.srcObject = scanStream;
      $("#venster-scan").hidden = false;
      stap = "video";
      try { await v.play(); } catch (e) { if (e && e.name !== "AbortError") throw e; }
      stap = "lezer";
      const lees = await maakLezer();
      let bezig = false;
      scanLoop = setInterval(async () => {
        if (bezig || !scanStream) return; bezig = true;
        try { const raw = await lees(v); if (raw && scanStream) { stopScan(); if (navigator.vibrate) navigator.vibrate(80); vondCode(raw); } }
        catch (_) {} finally { bezig = false; }
      }, 250);
    } catch (e) {
      stopScan();
      const detail = e ? `${e.name || "Fout"} bij ${stap}${e.message ? ": " + e.message : ""}` : stap;
      toast(e && e.name === "NotAllowedError" && stap === "camera"
        ? "Geen toegang tot de camera. iPhone/iPad: Instellingen > Chrome > Camera aanzetten, en in de app 'Sta toe' kiezen."
        : `Camera niet beschikbaar – zoek met het artikelnummer. (${detail})`, "fout");
    } finally { $("#knop-scan").disabled = false; }
  }
  function stopScan() {
    clearInterval(scanLoop); scanLoop = null;
    if (scanStream) for (const t of scanStream.getTracks()) t.stop();
    scanStream = null; $("#scan-video").srcObject = null; $("#venster-scan").hidden = true;
  }
  function vondCode(raw) {
    const c = schoon(raw);
    const hits = st.artikels.filter((a) => a.skuC === c || a.bc === c);
    if (hits.length === 1) return openTel(hits[0]);
    $("#zoek").value = raw.trim(); st.zoek = raw.trim(); st.filter = "alles"; zetFilterKnoppen(); teken();
    if (!hits.length) toast("Barcode niet gevonden in de lijst.", "fout");
  }
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) $("#knop-scan").hidden = false;
  $("#knop-scan").addEventListener("click", startScan);
  $("#scan-sluit").addEventListener("click", stopScan);

  // ------------------------------------------------ beheer
  $("#knop-beheer").addEventListener("click", () => { scherm("scherm-beheer"); laadBeheer(); });
  $("#knop-terug").addEventListener("click", () => { scherm("scherm-tellen"); teken(); });
  let beheerTimer; function beheerStraks() { clearTimeout(beheerTimer); beheerTimer = setTimeout(laadBeheer, 1500); }
  async function laadBeheer() {
    try {
      const o = await api("beheer/overzicht");
      $("#b-met-stock").textContent = getal(o.met_stock);
      $("#b-geteld").textContent = getal(o.geteld_met_stock);
      $("#b-nog").textContent = getal(o.nog_te_tellen);
      $("#b-netto").textContent = euro(o.waarde_netto);
      $("#b-balk").style.width = (o.met_stock ? Math.round(o.geteld_met_stock / o.met_stock * 100) : 0) + "%";
      $("#b-res").textContent = o.reservatie_fout ? "⚠ " + o.reservatie_fout + " – de vorige reservaties blijven gebruikt."
        : `${getal(o.met_reservatie)} artikels met een reservatie op een open order (orders van de laatste ${o.reservatie_maanden} maanden, opgehaald ${tijd(o.reservatie_tijd)}). Die tellen mee in "met stock" en in het verwachte aantal.`;
      $("#b-detail").textContent = `${o.geteld_totaal} artikels geteld in totaal (ook zonder BBT-stock) · ${o.lijnen_verschil} met verschil (+${euro(o.waarde_plus)} / ${euro(o.waarde_min)}) · ${o.onbekend} nieuw/onbekend · gestart ${o.gestart} · BBT-stock opgehaald ${tijd(o.catalogus_tijd)} · ${o.live} toestel(len) verbonden`;
      $("#b-excel").textContent = o.excel.fout ? "⚠ " + o.excel.fout : `Excel: ${o.excel.map}\\${o.excel.bestand}${o.excel.laatst ? " – laatst bijgewerkt " + tijd(o.excel.laatst) : ""}`;
      $("#b-tellers").innerHTML = o.tellers.length ? o.tellers.map((t) => `<tr><td>${esc(t.naam)}</td><td>${t.artikels}</td><td>${t.lijnen}</td><td>${t.onbekend}</td><td>${esc(tijd(t.laatst))}</td></tr>`).join("") : `<tr><td colspan="5">Nog niemand geteld.</td></tr>`;
      $("#b-afsluiten").hidden = o.afgesloten; $("#b-heropenen").hidden = !o.afgesloten;
      const bs = $("#beheer-status"); bs.hidden = !o.afgesloten; bs.className = "banner rood"; bs.textContent = "De telling is afgesloten. Niemand kan nog wijzigen.";
      zetAfgesloten(o.afgesloten);
    } catch (err) { toast(err.message, "fout"); }
  }
  async function actie(knop, pad, body, ok) {
    knop.disabled = true;
    try { const r = await api(pad, { body: body || {} }); toast(ok(r), "ok"); await laadBeheer(); }
    catch (err) { toast(err.message, "fout"); }
    finally { knop.disabled = false; }
  }
  $("#b-vernieuwen").addEventListener("click", (e) => actie(e.currentTarget, "beheer/vernieuwen", {}, (r) => `BBT-stock vernieuwd (${getal(r.artikels)} artikels)`));
  $("#b-export").addEventListener("click", (e) => actie(e.currentTarget, "beheer/export", {}, () => "Excel weggeschreven op de pc"));
  $("#b-download").addEventListener("click", () => { location.href = "api/beheer/excel"; });
  $("#b-afsluiten").addEventListener("click", (e) => { if (confirm("Telling afsluiten? Daarna kan niemand nog tellen of wijzigen.")) actie(e.currentTarget, "beheer/afsluiten", {}, () => "Telling afgesloten"); });
  $("#b-heropenen").addEventListener("click", (e) => { if (confirm("Telling heropenen? Tellers kunnen dan opnieuw wijzigen.")) actie(e.currentTarget, "beheer/heropenen", {}, () => "Telling heropend"); });
  $("#b-reset").addEventListener("click", (e) => {
    const v = prompt("ALLE tellingen wissen? Er wordt eerst een reservekopie van de Excel gemaakt.\n\nTyp RESET om te bevestigen:");
    if (v === null) return;
    if (v.trim() !== "RESET") return toast("Niet gereset: je moet RESET typen.", "fout");
    actie(e.currentTarget, "beheer/reset", { bevestig: "RESET" }, (r) => `Gereset: ${r.gewist} tellijnen gewist`);
  });

  // ------------------------------------------------ start
  async function start() {
    scherm("scherm-tellen");
    $("#wie").textContent = "· " + st.naam;
    $("#knop-beheer").hidden = !st.beheer;
    st.filter = opslag.get("filter", "te-tellen"); zetFilterKnoppen();
    $("#lijst").innerHTML = `<div class="leeg">Artikels laden…</div>`;
    try { await laadArtikels(); await laadTellingen(); vulRekken(); teken(); live(); }
    catch (err) { if (err.status !== 401) $("#lijst").innerHTML = `<div class="leeg">Laden mislukt: ${esc(err.message)}<br><a class="knop" href="">Opnieuw</a></div>`; }
  }
  (async () => {
    try {
      const i = await api("info");
      st.app = i.app;
      if (!i.ingelogd) return toonLogin();
      st.naam = i.naam; st.beheer = i.beheer;
      start();
    } catch (err) { document.body.innerHTML = `<div class="leeg">Server niet bereikbaar: ${esc(err.message)}</div>`; }
  })();
})();
