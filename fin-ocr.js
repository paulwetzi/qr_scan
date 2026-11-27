// FIN-Erkennung per Texterkennung: liest die Fahrgestellnummer, die hinter der
// Windschutzscheibe steht. Läuft komplett im Handy (Tesseract.js, liegt in lib/tesseract),
// kein Server nötig. Nach dem ersten Laden (~7 MB) bleibt alles im Browser-Speicher.
//
// Ablauf: Bildausschnitt im Rahmen -> Kontrast verstärken -> Text lesen ->
// 17-stellige FIN-Kandidaten suchen -> erst übernehmen, wenn dieselbe FIN
// mehrfach gelesen wurde (schützt vor Lesefehlern).

(function () {
    "use strict";

    const VIN_ZEICHEN = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";
    const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

    // Rahmen in der Bildmitte (Anteile vom Kamerabild), muss zu #fin-rahmen in style.css passen
    const RAHMEN = { breite: 0.86, hoehe: 0.2 };
    const OPT = Object.assign({ zielBreite: 1600, psm: "6", binaer: true, winkel: [0, 4, -4] }, window.FIN_OCR_OPTS || {});
    const ZIEL_BREITE = OPT.zielBreite;   // Ausschnitt wird auf diese Breite skaliert
    const FENSTER_MS = 8000;       // so lange zählen Lesungen für die Bestätigung

    // ---------- Prüfungen ----------

    const GEWICHTE = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
    const WERTE = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5,
        P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };

    // Prüfziffer an Stelle 9 (Pflicht in Nordamerika, bei vielen europäischen Herstellern auch gesetzt)
    function pruefzifferOk(vin) {
        let summe = 0;
        for (let i = 0; i < 17; i++) {
            const c = vin[i];
            summe += (c >= "0" && c <= "9" ? +c : WERTE[c]) * GEWICHTE[i];
        }
        const r = summe % 11;
        return vin[8] === (r === 10 ? "X" : String(r));
    }

    // Alle 17-stelligen FIN-Kandidaten aus dem gelesenen Text
    function kandidaten(text) {
        const gefunden = new Set();
        String(text || "").toUpperCase().split(/\n+/).forEach((zeile) => {
            // I/O/Q kommen in einer FIN nicht vor: typische Verwechslungen korrigieren
            const s = zeile.replace(/O/g, "0").replace(/Q/g, "0").replace(/I/g, "1").replace(/[^A-Z0-9]/g, "");
            if (s.length < 17 || s.length > 26) return;   // viel länger = eher Bildrauschen
            for (let i = 0; i + 17 <= s.length; i++) {
                const c = s.substr(i, 17);
                if (VIN_RE.test(c)) gefunden.add(c);
            }
        });
        return [...gefunden];
    }

    // ---------- Bildvorbereitung ----------

    const leinwand = document.createElement("canvas");
    const lctx = leinwand.getContext("2d", { willReadFrequently: true });

    function ausschnitt(video, invertieren, winkel) {
        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh) return null;
        const sw = Math.round(vw * RAHMEN.breite), sh = Math.round(vh * RAHMEN.hoehe);
        const sx = Math.round((vw - sw) / 2), sy = Math.round((vh - sh) / 2);
        const f = Math.min(3, ZIEL_BREITE / sw);
        const w = Math.round(sw * f), h = Math.round(sh * f);
        leinwand.width = w;
        leinwand.height = h;
        lctx.imageSmoothingQuality = "high";
        lctx.fillStyle = "#808080";
        lctx.fillRect(0, 0, w, h);
        if (winkel) {
            // leicht gedreht lesen: schräg gehaltenes Handy / schräges Schild ausgleichen
            lctx.save();
            lctx.translate(w / 2, h / 2);
            lctx.rotate(winkel * Math.PI / 180);
            lctx.drawImage(video, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
            lctx.restore();
        } else {
            lctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
        }

        // Graustufen + Kontrast auf 2 %/98 %-Werte strecken (Grauschleier der Scheibe weg)
        const bild = lctx.getImageData(0, 0, w, h);
        const d = bild.data;
        const grau = new Uint8ClampedArray(w * h);
        const hist = new Uint32Array(256);
        for (let i = 0, j = 0; i < d.length; i += 4, j++) {
            const g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
            grau[j] = g;
            hist[g]++;
        }
        const n = w * h;
        let lo = 0, hi = 255, acc = 0;
        for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
        acc = 0;
        for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
        const span = Math.max(hi - lo, 24);
        for (let i = 0, j = 0; i < d.length; i += 4, j++) {
            let v = (grau[j] - lo) * 255 / span;
            if (OPT.binaer) v = v > 127 ? 255 : 0;
            if (invertieren) v = 255 - v;
            d[i] = d[i + 1] = d[i + 2] = v;
        }
        lctx.putImageData(bild, 0, 0);
        return leinwand;
    }

    // ---------- Abgleich mit dem Fahrzeugbestand aus dem IMS ----------
    // Tesseract macht manche Fehler immer wieder gleich (8/B, V/U, 0/4). Deshalb wird jede
    // gelesene FIN der ähnlichsten echten FIN aus dem Bestand zugeordnet. Kleine Lesefehler
    // werden so korrigiert, und die Auto-ID ist gleich mit bekannt.

    let bestandFins = [];
    let bestandIds = [];

    function setBestand(liste) {
        const fins = [], ids = [];
        (liste || []).forEach((e) => {
            const fin = String(e[0] || "").toUpperCase().trim();
            if (VIN_RE.test(fin)) { fins.push(fin); ids.push(e[1] == null ? null : String(e[1])); }
        });
        bestandFins = fins;
        bestandIds = ids;
    }

    function hatBestand() {
        return bestandFins.length > 0;
    }

    // Ähnlichste FIN im Bestand (Anzahl abweichender Stellen) und Abstand zur zweitbesten
    function naechste(kandidat) {
        let best = -1, d1 = 99, d2 = 99;
        for (let n = 0; n < bestandFins.length; n++) {
            const f = bestandFins[n];
            let d = 0;
            for (let i = 0; i < 17 && d < d2; i++) if (f.charCodeAt(i) !== kandidat.charCodeAt(i)) d++;
            if (d < d1) { d2 = d1; d1 = d; best = n; }
            else if (d < d2) d2 = d;
        }
        return best < 0 ? null : { fin: bestandFins[best], autoId: bestandIds[best], abstand: d1, abstand2: d2 };
    }

    // Kandidaten einer Lesung -> Treffer im Bestand
    //  sicher: genau gelesen und keine andere Bestands-FIN liegt in der Nähe -> sofort übernehmen
    //  sonst:  bis zu 3 Stellen falsch, eindeutig zuzuordnen -> zählt als Stimme, 2 Stimmen nötig
    function abgleichen(kandidatenListe) {
        let treffer = null;
        kandidatenListe.forEach((k) => {
            const m = naechste(k);
            // zu weit weg, oder zwei Bestands-FINs passen gleich gut -> keine Aussage
            if (!m || m.abstand > 3 || m.abstand2 <= m.abstand) return;
            m.sicher = m.abstand === 0 && m.abstand2 >= 3;
            if (!treffer || m.abstand < treffer.abstand) treffer = m;
        });
        return treffer;
    }

    // ---------- Bestätigung über mehrere Lesungen ----------

    let lesungen = [];   // { zeit, kandidaten: [...] }

    function bestaetigt() {
        const jetzt = Date.now();
        lesungen = lesungen.filter((l) => jetzt - l.zeit < FENSTER_MS);

        // 1) Dieselbe FIN in drei Lesungen (ohne Bestand strenger, weil Fehler sich wiederholen)
        const zaehler = new Map();
        lesungen.forEach((l) => l.kandidaten.forEach((k) => zaehler.set(k, (zaehler.get(k) || 0) + 1)));
        let beste = null, besteZahl = 0;
        zaehler.forEach((zahl, k) => {
            const punkte = zahl + (pruefzifferOk(k) ? 0.5 : 0);
            if (zahl >= 3 && punkte > besteZahl) { beste = k; besteZahl = punkte; }
        });
        return beste;
    }

    // ---------- Tesseract ----------

    let worker = null;
    let laden = null;
    let runde = 0;

    function init() {
        if (laden) return laden;
        laden = (async () => {
            if (!window.Tesseract) throw new Error("Texterkennung nicht geladen");
            const basis = new URL("lib/tesseract/", document.baseURI).href;
            worker = await Tesseract.createWorker("eng", 1, {
                workerPath: basis + "worker.min.js",
                corePath: basis,
                langPath: basis + "lang",
                gzip: true,
                logger: () => {}
            });
            await worker.setParameters({
                tessedit_char_whitelist: VIN_ZEICHEN + " ",
                tessedit_pageseg_mode: OPT.psm,   // 6 = ein Textblock, 7 = eine Zeile
                user_defined_dpi: "300"
            });
            return true;
        })();
        laden.catch(() => { laden = null; worker = null; });
        return laden;
    }

    // Liest einmal. Ergebnis: { fin: bestätigte FIN oder null, vorschau: zuletzt gelesener Kandidat }
    async function lesen(video) {
        if (!worker) await init();
        runde++;
        // abwechselnd normal/invertiert und gerade/leicht gedreht
        const winkel = OPT.winkel[Math.floor(runde / 2) % OPT.winkel.length];
        const bild = ausschnitt(video, runde % 2 === 0, winkel);
        if (!bild) return { fin: null, vorschau: null };
        const { data } = await worker.recognize(bild);
        const k = kandidaten(data && data.text);

        if (hatBestand()) {
            // Mit Bestand: nur FINs übernehmen, die es im IMS wirklich gibt
            const m = k.length ? abgleichen(k) : null;
            if (!m) return { fin: null, vorschau: k[0] || null };
            if (m.sicher) {
                stimmen = [];
                return { fin: m.fin, autoId: m.autoId, geprueft: true, vorschau: m.fin };
            }
            const jetzt = Date.now();
            stimmen = stimmen.filter((s) => jetzt - s.zeit < FENSTER_MS);
            stimmen.push({ zeit: jetzt, fin: m.fin, autoId: m.autoId });
            const zahl = (fin) => stimmen.filter((s) => s.fin === fin).length;
            const eigene = zahl(m.fin);
            let ok;
            if (m.abstand2 >= 3) {
                // keine ähnliche FIN im Bestand: 2 übereinstimmende Lesungen reichen
                ok = eigene >= 2;
            } else {
                // Bestand hat eine fast gleiche FIN (z. B. fortlaufende Nummer): 3 Lesungen und
                // doppelt so viele wie jede ähnliche FIN, damit ein Lesefehler nicht das Nachbarauto trifft
                let konkurrenz = 0;
                stimmen.forEach((s) => {
                    if (s.fin === m.fin) return;
                    let d = 0;
                    for (let i = 0; i < 17; i++) if (s.fin[i] !== m.fin[i]) d++;
                    if (d <= 2) konkurrenz = Math.max(konkurrenz, zahl(s.fin));
                });
                ok = eigene >= 3 && eigene >= 2 * konkurrenz;
            }
            if (ok) {
                stimmen = [];
                return { fin: m.fin, autoId: m.autoId, geprueft: true, vorschau: m.fin };
            }
            return { fin: null, vorschau: m.fin };
        }

        // Ohne Bestand (noch nicht geladen): nur mehrfach gleich gelesene FINs, als "ungeprüft"
        if (k.length) lesungen.push({ zeit: Date.now(), kandidaten: k });
        const fin = bestaetigt();
        if (fin) lesungen = [];
        return { fin: fin, autoId: null, geprueft: false, vorschau: k[0] || null };
    }

    let stimmen = [];

    function zuruecksetzen() {
        lesungen = [];
        stimmen = [];
    }

    window.FinOcr = { init, lesen, zuruecksetzen, setBestand, hatBestand, kandidaten, pruefzifferOk, naechste, RAHMEN };
})();
