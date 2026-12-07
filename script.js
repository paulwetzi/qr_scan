// Fahrzeug-Scanner
// Ablauf: Handy hinhalten -> QR-Code oder FIN (Windschutzscheibe) erkannt -> grünes Blinken -> nächstes Auto.
// Keine Eingaben nötig (FIN kann aber auch von Hand eingegeben werden). GPS läuft im Hintergrund mit,
// gespeichert wird ins Google Sheet. Funktioniert auch offline (sw.js): Scans bleiben auf dem Handy
// und werden gesendet, sobald wieder Netz da ist.

const CONFIG = window.QR_SCAN_CONFIG || {};
const GERAET = window.qrScanGeraet;
const STORAGE_KEY = "qr_scan_scans";
const COOLDOWN_MS = (CONFIG.cooldownSeconds || 20) * 1000;
const FIX_MAX_AGE_MS = 30000;

const $ = (id) => document.getElementById(id);

// ---------- Lokale Ablage (Verlauf + Warteschlange) ----------

function loadScans() {
    try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
    } catch (e) {
        return [];
    }
}

function storeScans() {
    // Gesendete nur die letzten 50 behalten, offene immer
    const pending = scans.filter((s) => !s.sent);
    const sent = scans.filter((s) => s.sent).slice(0, 50);
    scans = [...pending, ...sent].sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(scans));
    } catch (e) {
        // kein lokaler Speicher verfügbar
    }
}

let scans = loadScans();

// ---------- FIN aus dem QR-Inhalt ----------
// QR-Aufkleber enthalten den IMS-Link mit Base64-kodierter FIN (fgstnr) und Auto-ID (autoid).
// Zusätzlich werden Links wie .../fahrzeuge/VIN_<FIN>_detail und reine FINs erkannt.
// Eine FIN hat 17 Zeichen, ohne I, O und Q.

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/i;

function decodeBase64(value) {
    try {
        let s = String(value).trim().replace(/-/g, "+").replace(/_/g, "/").replace(/ /g, "+");
        while (s.length % 4) s += "=";
        return atob(s).trim();
    } catch (e) {
        return null;
    }
}

// IMS-Aufkleber: .../qr-analyze.php?autoid=<base64>&fgstnr=<base64>
function readImsParams(text) {
    let url;
    try {
        url = new URL(text);
    } catch (e) {
        return null;
    }
    const fg = url.searchParams.get("fgstnr");
    if (!fg) return null;
    let vin = decodeBase64(fg);
    if (!vin || !VIN_RE.test(vin)) vin = VIN_RE.test(fg.trim()) ? fg.trim() : null;
    if (!vin) return null;
    return vin.toUpperCase();
}

// Auto-ID aus dem IMS-Aufkleber (autoid=<base64>), eindeutiger als die FIN:
// dieselbe FIN kann im IMS unter mehreren Auto-IDs angelegt sein.
function extractAutoId(text) {
    let url;
    try {
        url = new URL(text);
    } catch (e) {
        return null;
    }
    const raw = url.searchParams.get("autoid");
    if (!raw) return null;
    const id = decodeBase64(raw);
    if (id && /^\d{1,10}$/.test(id)) return id;
    return /^\d{1,10}$/.test(raw.trim()) ? raw.trim() : null;
}

function extractVin(text) {
    const ims = readImsParams(text);
    if (ims) return ims;
    const fromUrl = text.match(/VIN_([A-HJ-NPR-Z0-9]{17})(?![A-Z0-9])/i);
    if (fromUrl) return fromUrl[1].toUpperCase();
    const plain = text.match(/(?:^|[^A-Z0-9])([A-HJ-NPR-Z0-9]{17})(?![A-Z0-9])/i);
    return plain ? plain[1].toUpperCase() : null;
}

// ---------- GPS im Hintergrund ----------

let lastFix = null;

function startGps() {
    if (!navigator.geolocation) return;
    navigator.geolocation.watchPosition(
        (pos) => { lastFix = pos; },
        () => { /* kein Fix – beim Scan wird erneut versucht */ },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
    );
}

function freshFix() {
    return lastFix && Date.now() - lastFix.timestamp < FIX_MAX_AGE_MS ? lastFix : null;
}

function getFix() {
    const fix = freshFix();
    if (fix) return Promise.resolve(fix);
    return new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        navigator.geolocation.getCurrentPosition(
            (pos) => { lastFix = pos; resolve(pos); },
            () => resolve(null),
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
        );
    });
}

// ---------- Rückmeldung ----------

let toastTimer = null;

function feedback(text) {
    const flash = $("flash");
    flash.classList.remove("on");
    void flash.offsetWidth; // Animation neu starten
    flash.classList.add("on");

    const toast = $("toast");
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 1500);

    if (navigator.vibrate) navigator.vibrate(120);
}

// ---------- Scannen ----------

const recent = new Map(); // "ID <auto-id>" bzw. "FIN <fin>" -> Zeitpunkt des letzten Scans
let lastQrAt = 0;

function kuerzlich(keys, now) {
    return keys.some((k) => recent.has(k) && now - recent.get(k) < COOLDOWN_MS);
}

// QR-Code erkannt
function onScan(decodedText) {
    const raw = String(decodedText || "").trim();
    if (!raw) return;
    lastQrAt = Date.now();

    // Auto-ID und FIN aus dem Link; ohne beides dient der QR-Inhalt als Kennung
    const autoid = extractAutoId(raw);
    const vin = extractVin(raw) || raw;
    speichereScan({ vin: vin, autoid: autoid, link: raw, quelle: "qr", geprueft: true });
}

// FIN hinter der Windschutzscheibe gelesen (fin-ocr.js)
function onFinGelesen(r) {
    speichereScan({ vin: r.fin, autoid: r.autoId || null, link: "", quelle: "fin", geprueft: !!r.geprueft });
}

async function speichereScan(e) {
    // Dasselbe Auto (per Auto-ID oder FIN) zählt innerhalb der Sperrzeit nur einmal,
    // egal ob über QR-Code oder FIN erkannt
    const keys = [];
    if (e.autoid) keys.push("ID " + e.autoid);
    if (e.vin) keys.push("FIN " + e.vin);
    const now = Date.now();
    if (kuerzlich(keys, now)) return;
    keys.forEach((k) => recent.set(k, now));
    if (window.FinOcr) FinOcr.zuruecksetzen();

    const vin = e.vin;
    const autoid = e.autoid;
    const label = (vin.length > 40 ? vin.slice(0, 40) + "…" : vin) + (autoid ? "\nID " + autoid : "") +
        (e.quelle !== "qr" && !e.geprueft ? "\n(nicht im Bestand)" : "") +
        (navigator.onLine ? "" : "\n(offline – wird später gesendet)");
    feedback("✓ " + label);

    const scan = {
        id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(now) + "-" + Math.random().toString(36).slice(2),
        vin: vin,
        autoid: autoid,
        link: e.link,
        quelle: e.quelle,
        geprueft: e.geprueft,
        scannedAt: new Date().toISOString(),
        latitude: null,
        longitude: null,
        accuracy: null,
        sent: false
    };
    scans.unshift(scan);
    storeScans();
    render();

    const fix = await getFix();
    if (fix) {
        scan.latitude = fix.coords.latitude;
        scan.longitude = fix.coords.longitude;
        scan.accuracy = Math.round(fix.coords.accuracy);
    }
    storeScans();
    render();
    flush();
}

// ---------- Senden ans Google Sheet ----------

let flushing = false;
let sendError = "";

async function flush() {
    if (flushing || !appUnlocked || !CONFIG.sheetUrl || !navigator.onLine) return;
    // Nur Scans senden, deren GPS-Abfrage abgeschlossen ist (oder die älter als 15 s sind)
    const pending = scans.filter((s) => !s.sent &&
        (s.latitude != null || Date.now() - Date.parse(s.scannedAt) > 15000));
    if (!pending.length) return;

    flushing = true;
    try {
        const res = await fetch(CONFIG.sheetUrl, {
            method: "POST",
            // text/plain vermeidet die CORS-Vorabfrage, die Apps Script nicht beantwortet
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                geraet: GERAET.id,
                scans: pending.map((s) => ({
                    id: s.id,
                    autoId: s.autoid || extractAutoId(s.link) || null,
                    fin: s.vin,
                    link: s.link,
                    quelle: s.quelle || "qr",
                    latitude: s.latitude,
                    longitude: s.longitude,
                    genauigkeit: s.accuracy,
                    gescanntAm: s.scannedAt
                }))
            })
        });
        const data = await res.json();
        if (data.ok) {
            const saved = new Set(data.saved || pending.map((s) => s.id));
            scans.forEach((s) => { if (saved.has(s.id)) s.sent = true; });
            storeScans();
            sendError = "";
        } else if (data.gesperrt) {
            // Freigabe wurde entzogen: Scanner sperren, Scans bleiben auf dem Gerät
            GERAET.freigegeben = false;
            GERAET.save();
            lockApp();
        } else {
            sendError = data.error || "Sheet hat abgelehnt";
        }
    } catch (e) {
        // offline oder Sheet nicht erreichbar – später erneut
        sendError = navigator.onLine ? "Sheet nicht erreichbar" : "";
    } finally {
        flushing = false;
        render();
    }
}

// ---------- Anzeige ----------

function render() {
    const list = $("history");
    list.textContent = "";

    scans.slice(0, 15).forEach((s) => {
        const li = document.createElement("li");

        const vin = document.createElement("strong");
        vin.textContent = s.vin;
        const aid = s.autoid || extractAutoId(s.link || "");
        if (aid) {
            const idEl = document.createElement("small");
            idEl.className = "autoid";
            idEl.textContent = " ID " + aid;
            vin.appendChild(idEl);
        }
        if (s.quelle === "manuell") {
            const q = document.createElement("small");
            q.className = "quelle" + (s.geprueft ? "" : " ungeprueft");
            q.textContent = s.geprueft ? " eingegeben" : " eingegeben, nicht im Bestand";
            vin.appendChild(q);
        }
        if (s.quelle === "fin") {
            const q = document.createElement("small");
            q.className = "quelle" + (s.geprueft ? "" : " ungeprueft");
            q.textContent = s.geprueft ? " FIN" : " FIN ungeprüft";
            q.title = s.geprueft ? "von der Scheibe gelesen, im Bestand gefunden" : "von der Scheibe gelesen, nicht mit dem Bestand abgeglichen";
            vin.appendChild(q);
        }

        const time = document.createElement("span");
        time.className = "time";
        time.textContent = new Date(s.scannedAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });

        const state = document.createElement("span");
        state.className = "dot " + (s.sent ? "ok" : "pending");
        state.title = s.sent ? "im Sheet" : "wird gesendet";

        li.append(state, vin, time);
        list.appendChild(li);
    });

    const today = new Date().toDateString();
    const countToday = scans.filter((s) => new Date(s.scannedAt).toDateString() === today).length;
    const pending = scans.filter((s) => !s.sent).length;

    let text = countToday + (countToday === 1 ? " Auto" : " Autos") + " heute";
    if (!CONFIG.sheetUrl) text += " · nur lokal (kein Sheet eingetragen)";
    else if (pending) text += " · " + pending + " noch nicht gesendet";
    if (pending && !navigator.onLine) text += " (offline – wird automatisch nachgesendet)";
    else if (sendError && pending) text += " (" + sendError + ")";
    $("info").textContent = text;
}

// ---------- Kamera + Erkennung ----------
// Eigene Kamerasteuerung statt Bibliothek: hohe Auflösung, Dauerfokus,
// Erkennung mit zxing-cpp im Hintergrund-Thread, auf Android zusätzlich
// der eingebaute Scanner des Handys (BarcodeDetector).

const MAX_SIDE = 1920;          // größere Kamerabilder werden verkleinert
const TICK_MS = 60;             // Pause zwischen zwei Bildern

let stream = null;
let video = null;
let canvas = null;
let ctx = null;
let worker = null;
let workerBusy = false;
let workerFailed = false;
let frameNo = 0;
let nativeDetector = null;
let nativeBusy = false;
let loopTimer = null;
let zoomLevels = null;
let zoomIndex = 0;

function setupWorker() {
    try {
        worker = new Worker("scan-worker.js?v=9");
        worker.onmessage = (e) => {
            workerBusy = false;
            if (e.data.text) onScan(e.data.text);
        };
        worker.onerror = () => { workerBusy = false; workerFailed = true; };
    } catch (e) {
        workerFailed = true;
    }
}

async function setupNativeDetector() {
    if (!("BarcodeDetector" in window)) return;
    try {
        const formats = await BarcodeDetector.getSupportedFormats();
        if (formats.includes("qr_code")) nativeDetector = new BarcodeDetector({ formats: ["qr_code"] });
    } catch (e) {
        nativeDetector = null;
    }
}

function grabFrame() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const scale = Math.min(1, MAX_SIDE / Math.max(vw, vh));
    const w = Math.round(vw * scale), h = Math.round(vh * scale);
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
    ctx.drawImage(video, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
}

function scanTick() {
    loopTimer = null;
    if (!stream || document.hidden) return;

    if (video.readyState >= 2) {
        // 1) Eingebauter Scanner (Android/Chrome), sehr schnell
        if (nativeDetector && !nativeBusy) {
            nativeBusy = true;
            nativeDetector.detect(video)
                .then((codes) => { if (codes.length && codes[0].rawValue) onScan(codes[0].rawValue); })
                .catch(() => {})
                .finally(() => { nativeBusy = false; });
        }

        // 2) zxing-cpp im Worker: abwechselnd ganzes Bild und kontrastverstärkte Bildmitte
        if (worker && !workerBusy && !workerFailed) {
            const img = grabFrame();
            if (img) {
                workerBusy = true;
                frameNo++;
                worker.postMessage(
                    { id: frameNo, width: img.width, height: img.height, buffer: img.data.buffer, mode: frameNo % 2 ? "full" : "center" },
                    [img.data.buffer]
                );
            }
        }
    }
    loopTimer = setTimeout(scanTick, TICK_MS);
}

async function tuneTrack(track) {
    let caps = {};
    try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { /* egal */ }

    // Dauerfokus, damit der Code hinter der Scheibe scharf wird
    if (caps.focusMode && caps.focusMode.includes("continuous")) {
        try { await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch (e) { /* egal */ }
    }

    // Zoom-Knopf nur, wenn das Handy Zoom anbietet
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        const min = caps.zoom.min || 1;
        zoomLevels = [min, Math.min(caps.zoom.max, min * 2)];
        if (caps.zoom.max >= min * 3) zoomLevels.push(Math.min(caps.zoom.max, min * 3));
        zoomIndex = 0;
        updateZoomButton();
        $("btn-zoom").hidden = false;
    }
}

function updateZoomButton() {
    if (!zoomLevels) return;
    const base = zoomLevels[0];
    $("btn-zoom").textContent = (zoomLevels[zoomIndex] / base).toFixed(0) + "×";
}

async function toggleZoom() {
    if (!stream || !zoomLevels) return;
    zoomIndex = (zoomIndex + 1) % zoomLevels.length;
    try {
        await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: zoomLevels[zoomIndex] }] });
    } catch (e) { /* egal */ }
    updateZoomButton();
}

function stopCamera() {
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
}

async function startCamera() {
    $("btn-start").hidden = true;
    stopCamera();
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
                facingMode: { ideal: "environment" },
                width: { ideal: 1920 },
                height: { ideal: 1080 }
            }
        });
        video.srcObject = stream;
        await video.play();
        await tuneTrack(stream.getVideoTracks()[0]);
        scanTick();
    } catch (e) {
        stopCamera();
        $("btn-start").hidden = false;
    }
}

// ---------- FIN lesen (Windschutzscheibe) ----------
// Läuft neben der QR-Erkennung: liest den Text im Rahmen in der Bildmitte und gleicht ihn
// mit dem Fahrzeugbestand aus dem IMS ab (fin-ocr.js).

const BESTAND_KEY = "qr_scan_bestand";
const OCR_PAUSE_MS = 250;
let ocrStatus = "aus";       // aus | laedt | bereit | fehler
let ocrBusy = false;
let ocrTimer = null;

function finHinweis(text, aktiv) {
    const el = $("fin-hinweis");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("aktiv", !!aktiv);
}

function zeigeOcrStatus() {
    if (ocrStatus === "laedt") finHinweis("FIN-Erkennung wird geladen …");
    else if (ocrStatus === "fehler") finHinweis("FIN-Erkennung nicht verfügbar – QR-Code geht");
    else if (ocrStatus === "bereit") finHinweis(FinOcr.hatBestand()
        ? "QR-Code oder FIN in den Rahmen"
        : "FIN-Lesen wartet auf den Fahrzeugbestand – QR-Code geht");
}

async function starteOcr() {
    if (!window.FinOcr || ocrStatus === "laedt" || ocrStatus === "bereit") return;
    ocrStatus = "laedt";
    zeigeOcrStatus();
    try {
        await FinOcr.init();
        ocrStatus = "bereit";
    } catch (e) {
        ocrStatus = "fehler";
    }
    zeigeOcrStatus();
    ocrTick();
}

async function ocrTick() {
    ocrTimer = null;
    if (ocrStatus !== "bereit" || !appUnlocked) return;
    if (!stream || document.hidden || ocrBusy || video.readyState < 2) {
        ocrTimer = setTimeout(ocrTick, 500);
        return;
    }
    // Kurz nach einem QR-Treffer nicht lesen (das Auto ist schon erfasst)
    if (Date.now() - lastQrAt < 2000) {
        ocrTimer = setTimeout(ocrTick, 500);
        return;
    }
    ocrBusy = true;
    try {
        const r = await FinOcr.lesen(video);
        if (DEBUG) zeigeDebug(r);
        if (r.fin) {
            onFinGelesen(r);
            zeigeOcrStatus();
        } else if (r.vorschau) {
            finHinweis("FIN: " + r.vorschau + " …", true);
        } else {
            zeigeOcrStatus();
        }
    } catch (e) {
        /* einzelne Lesung fehlgeschlagen – weiter */
    } finally {
        ocrBusy = false;
    }
    ocrTimer = setTimeout(ocrTick, OCR_PAUSE_MS);
}

// Testansicht (Adresse mit ?debug=1): zeigt, was die Texterkennung sieht und liest
const DEBUG = /[?&]debug=1/.test(location.search);
let debugLesungen = 0;

function zeigeDebug(r) {
    let box = $("fin-debug");
    if (!box) {
        box = document.createElement("section");
        box.id = "fin-debug";
        box.innerHTML = '<canvas></canvas><pre></pre>';
        document.querySelector(".history").before(box);
    }
    debugLesungen++;
    const bild = FinOcr.letztesBild();
    if (bild) {
        const c = box.querySelector("canvas");
        c.width = bild.width;
        c.height = bild.height;
        c.getContext("2d").drawImage(bild, 0, 0);
    }
    box.querySelector("pre").textContent =
        "Lesung " + debugLesungen + " · Bestand: " + (FinOcr.anzahlBestand ? FinOcr.anzahlBestand() : "?") + " FINs" +
        " · PaddleOCR: " + (FinOcr.paddleBereit && FinOcr.paddleBereit() ? FinOcr.paddleArt() : "lädt/aus") + "\n" +
        "Text:  " + String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 80) + "\n" +
        "FIN?:  " + (r.vorschau || "–") + (r.fin ? "  ✓ übernommen" : "");
}

// Fahrzeugbestand (FIN -> Auto-ID) vom Sheet holen; bleibt auf dem Handy gespeichert
async function ladeBestand() {
    let lokal = null;
    try { lokal = JSON.parse(localStorage.getItem(BESTAND_KEY)); } catch (e) { lokal = null; }
    if (lokal && lokal.fahrzeuge && window.FinOcr) FinOcr.setBestand(lokal.fahrzeuge);
    if (!CONFIG.sheetUrl || !navigator.onLine) { zeigeOcrStatus(); return; }
    try {
        const url = CONFIG.sheetUrl + "?geraet=" + encodeURIComponent(GERAET.id) + "&bestand=1" +
            (lokal && lokal.stand ? "&stand=" + encodeURIComponent(lokal.stand) : "");
        const r = await fetch(url).then((res) => res.json());
        if (r.ok && !r.unveraendert && Array.isArray(r.fahrzeuge)) {
            if (window.FinOcr) FinOcr.setBestand(r.fahrzeuge);
            try { localStorage.setItem(BESTAND_KEY, JSON.stringify({ stand: r.stand, fahrzeuge: r.fahrzeuge })); } catch (e) { /* zu groß – nur im Speicher */ }
        }
    } catch (e) { /* offline – gespeicherter Bestand bleibt */ }
    zeigeOcrStatus();
}

// ---------- Gerätefreigabe ----------
// Nur Geräte, die im Sheet (Blatt "Geräte") freigegeben sind, dürfen scannen.

let appUnlocked = false;
let scannerReady = false;
let statusTimer = null;

async function fragGeraetAn(name) {
    const res = await fetch(CONFIG.sheetUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ aktion: "anmelden", geraet: GERAET.id, name: name || GERAET.name })
    });
    return res.json();
}

function showGate(text, showForm) {
    $("app").hidden = true;
    $("gate").hidden = false;
    $("gate-text").textContent = text;
    $("gate-form").hidden = !showForm;
    $("gate-id").textContent = GERAET.id.slice(0, 8);
}

function waitForApproval() {
    showGate("Anfrage gesendet. Warte auf Freigabe …", false);
    clearInterval(statusTimer);
    statusTimer = setInterval(checkStatus, 10000);
}

async function checkStatus() {
    if (!CONFIG.sheetUrl || !navigator.onLine) return;
    try {
        const r = await fragGeraetAn();
        if (r.ok && r.freigegeben) {
            clearInterval(statusTimer);
            GERAET.freigegeben = true;
            if (r.name) GERAET.name = r.name;
            GERAET.save();
            unlockApp();
        } else if (r.ok === false && !GERAET.freigegeben && GERAET.name && /Namen/.test(r.error || "")) {
            // Gerät wurde im Sheet gelöscht -> neu anmelden lassen
            clearInterval(statusTimer);
            GERAET.name = "";
            GERAET.save();
            showGate("Dieses Gerät ist noch nicht freigegeben.", true);
        }
    } catch (e) { /* offline – später erneut */ }
}

async function requestAccess() {
    const name = $("gate-name").value.trim();
    if (!name) { $("gate-name").focus(); return; }
    $("gate-btn").disabled = true;
    try {
        const r = await fragGeraetAn(name);
        if (!r.ok) throw new Error(r.error || "Anfrage fehlgeschlagen");
        GERAET.name = r.name || name;
        GERAET.freigegeben = !!r.freigegeben;
        GERAET.save();
        if (GERAET.freigegeben) unlockApp();
        else waitForApproval();
    } catch (e) {
        $("gate-text").textContent = e.message === "Failed to fetch"
            ? "Keine Verbindung. Bitte mit Internet erneut versuchen."
            : e.message;
    } finally {
        $("gate-btn").disabled = false;
    }
}

function lockApp() {
    appUnlocked = false;
    stopCamera();
    showGate("Dieses Gerät ist nicht (mehr) freigegeben.", false);
    clearInterval(statusTimer);
    statusTimer = setInterval(checkStatus, 30000);
}

async function unlockApp() {
    appUnlocked = true;
    $("gate").hidden = true;
    $("app").hidden = false;

    if (!scannerReady) {
        scannerReady = true;
        render();
        startGps();
        setupWorker();
        await setupNativeDetector();
        window.addEventListener("online", () => { render(); flush(); ladeBestand(); });
        window.addEventListener("offline", render);
        setInterval(flush, 20000);
        ladeBestand();
        setInterval(ladeBestand, 6 * 3600 * 1000);
    }
    startCamera();
    starteOcr();
    flush();
}

document.addEventListener("DOMContentLoaded", () => {
    video = document.createElement("video");
    video.setAttribute("playsinline", "");
    video.muted = true;
    video.autoplay = true;
    $("reader").appendChild(video);
    canvas = document.createElement("canvas");
    ctx = canvas.getContext("2d", { willReadFrequently: true });

    $("btn-start").addEventListener("click", startCamera);
    $("btn-zoom").addEventListener("click", toggleZoom);
    $("gate-btn").addEventListener("click", requestAccess);
    $("gate-name").addEventListener("keydown", (e) => { if (e.key === "Enter") requestAccess(); });
    setupManuell();

    // Handy gesperrt / App gewechselt: Kamera aus, beim Zurückkommen wieder an
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) stopCamera();
        else if (appUnlocked) { startCamera(); if (ocrStatus === "bereit" && !ocrTimer && !ocrBusy) ocrTick(); }
    });

    if (GERAET.freigegeben) {
        // Schon freigegeben: sofort scannen (auch offline), Status im Hintergrund prüfen
        unlockApp();
        checkStatusRevoked();
    } else if (GERAET.name) {
        waitForApproval();
        checkStatus();
    } else {
        showGate("Dieses Gerät ist noch nicht freigegeben. Gib deinen Namen ein und frag die Freischaltung an.", true);
    }
});

// Prüft beim Start, ob die Freigabe inzwischen entzogen wurde
async function checkStatusRevoked() {
    if (!CONFIG.sheetUrl || !navigator.onLine) return;
    try {
        const r = await fragGeraetAn();
        if (r.ok && !r.freigegeben) {
            GERAET.freigegeben = false;
            GERAET.save();
            lockApp();
        } else if (!r.ok && /Namen/.test(r.error || "")) {
            // Gerät wurde im Sheet gelöscht
            GERAET.freigegeben = false;
            GERAET.name = "";
            GERAET.save();
            appUnlocked = false;
            stopCamera();
            showGate("Dieses Gerät ist nicht mehr freigegeben. Bitte neu anfragen.", true);
        }
    } catch (e) { /* offline – weiter scannen, Scans werden später gesendet */ }
}

// ---------- FIN von Hand eingeben ----------
// Es reichen die letzten Stellen (z. B. 5 Ziffern): passende Fahrzeuge aus dem Bestand werden
// vorgeschlagen, antippen speichert. Eine volle FIN, die nicht im Bestand ist, kann trotzdem
// gespeichert werden (dann ohne Auto-ID, Hinweis "nicht im Bestand").

const FIN_VOLL = /^[A-HJ-NPR-Z0-9]{17}$/;

function setupManuell() {
    const feld = $("manuell-fin");
    $("btn-manuell").addEventListener("click", () => {
        $("manuell").hidden = false;
        $("btn-manuell").hidden = true;
        feld.value = "";
        zeigeVorschlaege();
        feld.focus();
    });
    $("manuell-zu").addEventListener("click", schliesseManuell);
    $("manuell-abc").addEventListener("click", () => {
        const zahlen = feld.getAttribute("inputmode") !== "numeric";
        feld.setAttribute("inputmode", zahlen ? "numeric" : "text");
        $("manuell-abc").textContent = zahlen ? "ABC" : "123";
        feld.blur();
        setTimeout(() => feld.focus(), 50);
    });
    feld.addEventListener("input", zeigeVorschlaege);
    feld.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            const erster = $("manuell-liste").querySelector("button");
            if (erster && $("manuell-liste").children.length === 1) erster.click();
        } else if (e.key === "Escape") schliesseManuell();
    });
}

function schliesseManuell() {
    $("manuell").hidden = true;
    $("btn-manuell").hidden = false;
    $("manuell-fin").value = "";
    $("manuell-fin").blur();
}

function eingabeText() {
    return $("manuell-fin").value.toUpperCase().replace(/[^A-Z0-9]/g, "")
        .replace(/O/g, "0").replace(/Q/g, "0").replace(/I/g, "1");
}

function zeigeVorschlaege() {
    const s = eingabeText();
    const liste = $("manuell-liste");
    const hinweis = $("manuell-hinweis");
    liste.textContent = "";
    const mitBestand = window.FinOcr && FinOcr.hatBestand();

    if (!mitBestand) {
        hinweis.textContent = "Fahrzeugbestand noch nicht geladen – bitte die ganze FIN (17 Zeichen) eingeben.";
    } else if (s.length < 3) {
        hinweis.textContent = "Letzte Stellen der FIN eingeben (mind. 3, besser 5).";
    } else {
        hinweis.textContent = "";
    }

    const treffer = mitBestand ? FinOcr.suche(s, 8) : [];
    treffer.forEach((t) => {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        const fin = document.createElement("span");
        fin.className = "fin";
        const pos = t.ende ? t.fin.length - t.treffer.length : t.fin.indexOf(t.treffer);
        fin.append(t.fin.slice(0, pos));
        const m = document.createElement("mark");
        m.textContent = t.fin.slice(pos, pos + t.treffer.length);
        fin.append(m, t.fin.slice(pos + t.treffer.length));
        const zusatz = document.createElement("small");
        zusatz.textContent = (t.autoId ? "ID " + t.autoId : "") + (t.info ? " · " + t.info : "");
        b.append(fin, zusatz);
        b.addEventListener("click", () => {
            speichereScan({ vin: t.fin, autoid: t.autoId || null, link: "", quelle: "manuell", geprueft: true });
            schliesseManuell();
        });
        li.appendChild(b);
        liste.appendChild(li);
    });

    if (mitBestand && s.length >= 3 && !treffer.length) {
        hinweis.textContent = "Kein passendes Fahrzeug im Bestand.";
    }
    // Volle FIN, die nicht im Bestand steht: trotzdem speichern können
    if (FIN_VOLL.test(s) && !treffer.some((t) => t.fin === s)) {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ohne-bestand";
        const fin = document.createElement("span");
        fin.className = "fin";
        fin.textContent = s;
        const zusatz = document.createElement("small");
        zusatz.textContent = mitBestand ? "nicht im Bestand – trotzdem speichern" : "speichern";
        b.append(fin, zusatz);
        b.addEventListener("click", () => {
            speichereScan({ vin: s, autoid: null, link: "", quelle: "manuell", geprueft: false });
            schliesseManuell();
        });
        li.appendChild(b);
        liste.appendChild(li);
    }
}

// Offline-Betrieb (sw.js) – nur über https bzw. localhost möglich
if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("sw.js").catch((e) => console.warn("Offline-Speicher nicht verfügbar:", e));
        // Bitten, dass der Browser die Dateien nicht bei Platzmangel löscht
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    });
}
