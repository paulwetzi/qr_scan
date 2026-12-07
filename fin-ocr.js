// FIN-Erkennung per Texterkennung: liest die Fahrgestellnummer, die hinter der
// Windschutzscheibe steht. Läuft komplett im Handy, kein Server nötig:
//  - PaddleOCR (KI-Texterkennung PP-OCRv5, liegt in lib/paddle, ~35 MB, wird im Hintergrund
//    nachgeladen) liest direkt das Farbbild, auch bei Spiegelungen und Tropfen
//  - Tesseract.js (lib/tesseract, ~7 MB) liest abwechselnd dazu aufbereitete Schwarz-Weiß-Bilder
// Nach dem ersten Laden bleibt alles im Browser-Speicher.
//
// Ablauf: Bildausschnitt im Rahmen -> Schräglage messen und gerade drehen -> abwechselnd
// PaddleOCR und Tesseract-Rezepte -> Text -> nur übernehmen, wenn die FIN im Fahrzeugbestand
// aus dem IMS gefunden wird (schützt vor Lesefehlern).

(function () {
    "use strict";

    const VIN_ZEICHEN = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";
    const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

    // Rahmen in der Bildmitte (Anteile vom Kamerabild), muss zu #fin-rahmen in style.css passen
    const RAHMEN = { breite: 0.86, hoehe: 0.2 };
    // Verfahren: "dunkel" = dunkle Schrift auf hellem Grund, "hell" = helle Schrift auf dunklem Grund
    // (beide mit örtlicher Schwelle, unempfindlich gegen Spiegelungen); "-weich" = stärker weichgezeichnet
    // für Punktschrift; "global"/"global-inv" = alte Variante (eine Schwelle für das ganze Bild)
    const OPT = Object.assign({ zielBreite: 1600, psm: "6", geradestellen: true,
        filter: true,
        paddle: true,          // PaddleOCR zusätzlich verwenden (falls lib/paddle vorhanden)
        paddleHoehe: 1.75,     // PaddleOCR bekommt einen etwas höheren Ausschnitt als der Rahmen
        paddleBreite: 1280,
        paddleKontrast: true,  // flaue Bilder vorher kräftiger machen    // ... auf diese Breite verkleinert (schneller, reicht für die Schrift)
        // Rezepte, die reihum probiert werden: Schriftart, Fenstergröße der örtlichen Schwelle,
        // Empfindlichkeit, gefiltert oder roh. Getestet an echten Fotos hinter der Scheibe.
        rezepte: [
            { v: "dunkel", f: 0.2, k: 0.35 },
            { v: "hell", f: 0.2, k: 0.35 },
            { v: "dunkel", f: 0.5, k: 0.25, roh: true },
            { v: "hell", f: 0.5, k: 0.25, roh: true },
            { v: "dunkel-weich", f: 0.2, k: 0.35 },
            { v: "hell-weich", f: 0.2, k: 0.35 },
            { v: "dunkel", f: 0.5, k: 0.25 },
            { v: "hell", f: 0.5, k: 0.25 }
        ] }, window.FIN_OCR_OPTS || {});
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

    // Kastenweichzeichner (getrennt waagrecht/senkrecht, Radius r)
    function boxWeich(quelle, w, h, r) {
        const tmp = new Float32Array(w * h), aus = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
            let s = 0;
            const o = y * w;
            for (let x = -r; x <= r; x++) s += quelle[o + Math.min(w - 1, Math.max(0, x))];
            for (let x = 0; x < w; x++) {
                tmp[o + x] = s / (2 * r + 1);
                s += quelle[o + Math.min(w - 1, x + r + 1)] - quelle[o + Math.max(0, x - r)];
            }
        }
        for (let x = 0; x < w; x++) {
            let s = 0;
            for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
            for (let y = 0; y < h; y++) {
                aus[y * w + x] = s / (2 * r + 1);
                s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
            }
        }
        return aus;
    }

    // Ausschnitt im Rahmen -> Schwarz-Weiß-Bild mit schwarzer Schrift auf weißem Grund
    function ausschnitt(video, rezept, winkel, hoeheFaktor) {
        const verfahren = rezept.v, ungefiltert = !!rezept.roh;
        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh) return null;
        const sw = Math.round(vw * RAHMEN.breite);
        const sh = Math.min(vh, Math.round(vh * RAHMEN.hoehe * (hoeheFaktor || 1)));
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

        const bild = lctx.getImageData(0, 0, w, h);
        const d = bild.data;
        const n = w * h;
        const grau = new Float32Array(n);
        for (let i = 0, j = 0; i < d.length; i += 4, j++) {
            grau[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) / 256;
        }

        if (verfahren === "global" || verfahren === "global-inv") {
            // alte Variante: Kontrast strecken, eine Schwelle für das ganze Bild
            const hist = new Uint32Array(256);
            for (let j = 0; j < n; j++) hist[grau[j] | 0]++;
            let lo = 0, hi = 255, acc = 0;
            for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
            acc = 0;
            for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
            const mitte = (lo + hi) / 2;
            for (let i = 0, j = 0; i < d.length; i += 4, j++) {
                let schwarz = grau[j] < mitte;
                if (verfahren === "global-inv") schwarz = !schwarz;
                d[i] = d[i + 1] = d[i + 2] = schwarz ? 0 : 255;
            }
            lctx.putImageData(bild, 0, 0);
            return { bild: leinwand, zeichen: [], h: h };
        }

        // Helle Schrift: Bild umkehren, dann wie dunkle Schrift behandeln
        if (verfahren.indexOf("hell") === 0) for (let j = 0; j < n; j++) grau[j] = 255 - grau[j];

        // Weichzeichnen: leicht gegen Rauschen; bei "-weich" stärker, damit Punktschrift zu Strichen wird
        const br = /-weich$/.test(verfahren) ? Math.max(2, Math.round(h * 0.022)) : 1;
        const weich = boxWeich(grau, w, h, br);

        // Örtliche Schwelle (Sauvola): jeder Punkt wird mit Mittelwert und Streuung seiner
        // Umgebung verglichen. Spiegelungen machen nur ganze Bereiche heller/dunkler und
        // verschieben damit die Schwelle mit, statt die Schrift zu überstrahlen.
        const W1 = w + 1;
        const summe = new Float64Array(W1 * (h + 1));
        const quad = new Float64Array(W1 * (h + 1));
        for (let y = 0; y < h; y++) {
            let zs = 0, zq = 0;
            for (let x = 0; x < w; x++) {
                const v = weich[y * w + x];
                zs += v; zq += v * v;
                summe[(y + 1) * W1 + x + 1] = summe[y * W1 + x + 1] + zs;
                quad[(y + 1) * W1 + x + 1] = quad[y * W1 + x + 1] + zq;
            }
        }
        // Bezugshöhe = Höhe des normalen Rahmens (beim gedrehten Lesen ist der Ausschnitt höher)
        const hRef = h / (hoeheFaktor || 1);
        const r = Math.max(8, Math.round(hRef * rezept.f / 2));
        const k = rezept.k, R = 128;
        for (let y = 0; y < h; y++) {
            const ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
            for (let x = 0; x < w; x++) {
                const xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
                const z = (yb - ya) * (xb - xa);
                const s = summe[yb * W1 + xb] - summe[ya * W1 + xb] - summe[yb * W1 + xa] + summe[ya * W1 + xa];
                const q = quad[yb * W1 + xb] - quad[ya * W1 + xb] - quad[yb * W1 + xa] + quad[ya * W1 + xa];
                const m = s / z;
                const sd = Math.sqrt(Math.max(0, q / z - m * m));
                const schwelle = m * (1 + k * (sd / R - 1));
                // ohne Kontrast in der Umgebung (glatte Fläche, Spiegelfleck) -> Hintergrund
                const schwarz = sd > 6 && weich[y * w + x] < schwelle;
                const i = (y * w + x) * 4;
                d[i] = d[i + 1] = d[i + 2] = schwarz ? 0 : 255;
            }
        }
        let zeichen = [];
        if (OPT.filter) {
            if (ungefiltert) {
                // Zeichen nur zum Messen der Schräglage suchen, Bild selbst ungefiltert lassen
                const kopie = new Uint8ClampedArray(d);
                zeichen = nurZeichen(kopie, w, h, hRef);
            } else {
                zeichen = nurZeichen(d, w, h, hRef);
            }
        }
        lctx.putImageData(bild, 0, 0);
        return { bild: leinwand, zeichen: zeichen, h: hRef };
    }

    // Schwarze Flächen einsammeln (4er-Nachbarschaft). Liefert für jede Fläche Punkte und Rahmen.
    function flaechen(d, w, h, fn) {
        const n = w * h;
        const marke = new Uint8Array(n);
        const stapel = new Int32Array(n);
        const pixel = new Int32Array(n);
        for (let start = 0; start < n; start++) {
            if (marke[start] || d[start * 4] !== 0) continue;
            let oben = 0, anzahl = 0;
            stapel[oben++] = start;
            marke[start] = 1;
            let x0 = w, x1 = 0, y0 = h, y1 = 0;
            while (oben) {
                const p = stapel[--oben];
                pixel[anzahl++] = p;
                const x = p % w, y = (p - x) / w;
                if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
                if (x > 0 && !marke[p - 1] && d[(p - 1) * 4] === 0) { marke[p - 1] = 1; stapel[oben++] = p - 1; }
                if (x < w - 1 && !marke[p + 1] && d[(p + 1) * 4] === 0) { marke[p + 1] = 1; stapel[oben++] = p + 1; }
                if (y > 0 && !marke[p - w] && d[(p - w) * 4] === 0) { marke[p - w] = 1; stapel[oben++] = p - w; }
                if (y < h - 1 && !marke[p + w] && d[(p + w) * 4] === 0) { marke[p + w] = 1; stapel[oben++] = p + w; }
            }
            fn(pixel, anzahl, x0, y0, x1, y1);
        }
    }

    function setze(d, p, wert) {
        const q = p * 4;
        d[q] = d[q + 1] = d[q + 2] = wert;
    }

    // Alles entfernen, was nicht wie ein Schriftzeichen aussieht (Spiegelungen, Rand des Schilds,
    // Krümel). Große schwarze Flächen werden dabei umgedreht statt gelöscht: weiße Schrift in einer
    // dunklen Fläche (helle Schrift auf dunklem Schild) wird so zu schwarzer Schrift.
    function nurZeichen(d, w, h, hRef) {
        const H = hRef || h;   // Größengrenzen beziehen sich auf die normale Rahmenhöhe
        const gross = [];
        flaechen(d, w, h, (pixel, anzahl, x0, y0, x1, y1) => {
            const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
            if (bh > H * 0.6 || bw > H * 0.9) gross.push({ pixel: pixel.slice(0, anzahl), x0, y0, x1, y1 });
        });
        gross.forEach((g) => {
            // Löcher der Fläche finden: weiße Punkte im Rahmen, die nicht vom Rahmenrand erreichbar sind
            const bw = g.x1 - g.x0 + 1, bh = g.y1 - g.y0 + 1;
            const innen = new Uint8Array(bw * bh);          // 1 = gehört zur Fläche
            g.pixel.forEach((p) => { const x = p % w, y = (p - x) / w; innen[(y - g.y0) * bw + (x - g.x0)] = 1; });
            const aussen = new Uint8Array(bw * bh);
            const st = [];
            for (let x = 0; x < bw; x++) { st.push(x, (bh - 1) * bw + x); }
            for (let y = 0; y < bh; y++) { st.push(y * bw, y * bw + bw - 1); }
            while (st.length) {
                const q = st.pop();
                if (aussen[q] || innen[q]) continue;
                aussen[q] = 1;
                const x = q % bw, y = (q - x) / bw;
                if (x > 0) st.push(q - 1);
                if (x < bw - 1) st.push(q + 1);
                if (y > 0) st.push(q - bw);
                if (y < bh - 1) st.push(q + bw);
            }
            for (let q = 0; q < bw * bh; q++) {
                const x = q % bw, y = (q - x) / bw;
                const p = (y + g.y0) * w + (x + g.x0);
                if (innen[q]) setze(d, p, 255);                 // Fläche weg
                else if (!aussen[q] && d[p * 4] === 255) setze(d, p, 0);   // Loch = Schrift
            }
        });

        const behalten = [];
        flaechen(d, w, h, (pixel, anzahl, x0, y0, x1, y1) => {
            const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
            const fuellung = anzahl / (bw * bh);
            const weg =
                bh > H * 0.6 || bw > H * 0.9 ||                         // viel größer als ein Zeichen
                bh < H * 0.05 ||                                         // Krümel
                x0 === 0 || y0 === 0 || x1 === w - 1 || y1 === h - 1 ||  // hängt am Rand (Spiegelung, Schildkante)
                (fuellung > 0.85 && bw * bh > H * H * 0.04) ||           // volle Fläche
                bw > bh * 2.5;                                            // flacher Balken
            if (weg) for (let i = 0; i < anzahl; i++) setze(d, pixel[i], 255);
            else behalten.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, b: bw, h: bh });
        });
        return behalten;
    }

    // Schräglage der Schriftzeile aus den Zeichenmitten (Theil-Sen: Median aller Steigungen,
    // unempfindlich gegen einzelne Ausreißer). Ergebnis in Grad, null wenn zu wenig Zeichen.
    function schraeglage(zeichen, h) {
        const z = zeichen.filter((c) => c.h > h * 0.08 && c.b < c.h * 1.5);
        if (z.length < 5) return null;
        const steigungen = [];
        for (let i = 0; i < z.length; i++) {
            for (let j = i + 1; j < z.length; j++) {
                const dx = z[j].x - z[i].x;
                if (Math.abs(dx) > z[i].h) steigungen.push((z[j].y - z[i].y) / dx);
            }
        }
        if (steigungen.length < 4) return null;
        steigungen.sort((a, b) => a - b);
        const grad = Math.atan(steigungen[steigungen.length >> 1]) * 180 / Math.PI;
        return Math.abs(grad) <= 30 ? grad : null;
    }

    // ---------- Abgleich mit dem Fahrzeugbestand aus dem IMS ----------
    // Tesseract macht manche Fehler immer wieder gleich (8/B, V/U, 0/4). Deshalb wird jede
    // gelesene FIN der ähnlichsten echten FIN aus dem Bestand zugeordnet. Kleine Lesefehler
    // werden so korrigiert, und die Auto-ID ist gleich mit bekannt.

    let bestandFins = [];
    let bestandIds = [];

    let bestandInfos = [];
    function setBestand(liste) {
        const fins = [], ids = [], infos = [];
        (liste || []).forEach((e) => {
            const fin = String(e[0] || "").toUpperCase().trim();
            if (VIN_RE.test(fin)) {
                fins.push(fin);
                ids.push(e[1] == null ? null : String(e[1]));
                infos.push(e[2] ? String(e[2]) : "");
            }
        });
        bestandFins = fins;
        bestandIds = ids;
        bestandInfos = infos;
    }

    // Für die manuelle Eingabe: Fahrzeuge, deren FIN auf den eingegebenen Text endet
    // (z. B. die letzten 5 Ziffern), danach solche, die ihn irgendwo enthalten.
    // O/I/Q gibt es in FINs nicht -> als 0/1/0 lesen.
    function suche(text, max) {
        const s = String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "")
            .replace(/O/g, "0").replace(/Q/g, "0").replace(/I/g, "1");
        if (s.length < 3) return [];
        const ende = [], drin = [];
        for (let n = 0; n < bestandFins.length; n++) {
            const f = bestandFins[n];
            if (f.endsWith(s)) ende.push(n);
            else if (f.indexOf(s) >= 0) drin.push(n);
        }
        return ende.concat(drin).slice(0, max || 8).map((n) => ({
            fin: bestandFins[n], autoId: bestandIds[n], info: bestandInfos[n] || "",
            ende: bestandFins[n].endsWith(s), treffer: s
        }));
    }

    function hatBestand() {
        return bestandFins.length > 0;
    }

    function anzahlBestand() {
        return bestandFins.length;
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

    // Typische Verwechslungen der Texterkennung (ähnlich aussehende Zeichen). Nur solche
    // Abweichungen gelten als Lesefehler. Andere (z. B. 0 statt 1) bedeuten ein anderes Auto –
    // sonst würde ein Auto, das nicht im Bestand ist, dem Nachbarauto mit fortlaufender Nummer
    // zugeordnet.
    const VERWECHSLUNGEN = "0D 0Q 0U 08 0C 17 1J 1L 1T 1Y 2Z 27 38 3B 39 4A 4H 56 5S 6G 6B 68 7T 7Y 7Z " +
        "8B 8S 89 8E 9P AR BE BR CG CE DU EF FP GC HN HM HK KX KR MN MW NW PR SZ UV VY VW XY WM";
    const AEHNLICH = new Uint8Array(128 * 128);           // 1 = gleich oder typisch verwechselt
    const KOSTEN = new Uint8Array(128 * 128).fill(OPT.fremdKosten || 2);   // nicht ähnlich: doppelt so teuer
    for (let c = 0; c < 128; c++) { KOSTEN[c * 128 + c] = 0; AEHNLICH[c * 128 + c] = 1; }
    VERWECHSLUNGEN.split(" ").forEach((p) => {
        const a = p.charCodeAt(0), b = p.charCodeAt(1);
        KOSTEN[a * 128 + b] = KOSTEN[b * 128 + a] = 1;
        AEHNLICH[a * 128 + b] = AEHNLICH[b * 128 + a] = 1;
    });

    // Gelesene Zeile gegen alle Bestands-FINs: kleinster Editierabstand (verwechselbares,
    // fehlendes oder zusätzliches Zeichen je 1; anderes Zeichen 4). Zeichen vor/nach der FIN in
    // der Zeile kosten nichts.
    const dpA = new Int32Array(64), dpB = new Int32Array(64);
    function abstandZeile(s, fin, grenze) {
        const L = s.length;
        let vor = dpA, akt = dpB;
        for (let j = 0; j <= L; j++) vor[j] = 0;                    // FIN darf überall in der Zeile beginnen
        for (let i = 1; i <= 17; i++) {
            akt[0] = i;
            let zeilenMin = akt[0];
            const c = fin.charCodeAt(i - 1);
            for (let j = 1; j <= L; j++) {
                const v = vor[j - 1] + KOSTEN[(s.charCodeAt(j - 1) & 127) * 128 + c];
                // Fehlt das erste/letzte FIN-Zeichen, obwohl die Zeile dort weitergeht, zählt das wie ein
                // klar anderes Zeichen (sonst wäre "...7331" fast gleich nah an "...7332" wie an sich selbst)
                const x = vor[j] + ((i === 1 || (i === 17 && j < L)) ? 2 : 1), y = akt[j - 1] + 1;
                const m = v < x ? (v < y ? v : y) : (x < y ? x : y);
                akt[j] = m;
                if (m < zeilenMin) zeilenMin = m;
            }
            if (zeilenMin > grenze) return 99;                        // kann nicht mehr besser werden
            const t2 = vor; vor = akt; akt = t2;
        }
        let best = 99;
        for (let j = 0; j <= L; j++) if (vor[j] < best) best = vor[j];  // FIN darf überall enden
        return best;
    }

    // Steht in der Zeile eine vollständige FIN, die sich von der Bestands-FIN nur an wenigen
    // Stellen unterscheidet, und ist eine davon nicht verwechselbar (z. B. 0 statt 1), dann ist
    // das ein anderes Auto (z. B. Nachbar mit fortlaufender Nummer), kein Lesefehler.
    function anderesAuto(s, fin) {
        for (let o = 0; o + 17 <= s.length; o++) {
            let anders = 0, fremd = false;
            for (let i = 0; i < 17 && anders <= 2; i++) {
                const a = s.charCodeAt(o + i), b = fin.charCodeAt(i);
                if (a !== b) { anders++; if (!AEHNLICH[(a & 127) * 128 + b]) fremd = true; }
            }
            if (anders >= 1 && anders <= 2 && fremd) return true;
        }
        return false;
    }

    let sperren = [];   // { zeit, fin }: Bestands-FINs, bei denen ein anderes Auto gelesen wurde
    function gesperrt(fin) {
        const jetzt = Date.now();
        sperren = sperren.filter((s) => jetzt - s.zeit < FENSTER_MS);
        return sperren.some((s) => s.fin === fin);
    }

    function naechsteZeile(s) {
        let best = -1, d1 = 99, d2 = 99;
        const nah = [];
        for (let n = 0; n < bestandFins.length; n++) {
            const d = abstandZeile(s, bestandFins[n], 3);
            if (d > 3) continue;
            nah.push(n);
            if (d < d1) { d2 = d1; d1 = d; best = n; }
            else if (d < d2) d2 = d;
        }
        if (best < 0) return null;
        // Steht in der Zeile sichtbar eine andere FIN (1-2 klar andere Zeichen), sind alle
        // ähnlichen Bestandsautos für eine Weile gesperrt: auch Teil-Lesungen dürfen sie dann
        // nicht treffen (z. B. Nachbar-FIN mit fortlaufender Nummer)
        let bestGesperrt = false;
        nah.forEach((n) => {
            if (bestandFins[n] === s || s.indexOf(bestandFins[n]) >= 0) return;
            if (anderesAuto(s, bestandFins[n])) {
                sperren.push({ zeit: Date.now(), fin: bestandFins[n] });
                if (n === best) bestGesperrt = true;
            }
        });
        if (bestGesperrt) return null;
        return { fin: bestandFins[best], autoId: bestandIds[best], abstand: d1, abstand2: d2 };
    }

    // Bereinigte Textzeilen (I/O/Q korrigiert, nur FIN-Zeichen), die lang genug für eine FIN sind
    function zeilen(text) {
        const out = [];
        String(text || "").toUpperCase().split(/\n+/).forEach((zeile) => {
            const s = zeile.replace(/O/g, "0").replace(/Q/g, "0").replace(/I/g, "1").replace(/[^A-HJ-NPR-Z0-9]/g, "");
            if (s.length >= 14) out.push(s.slice(0, 60));
        });
        return out;
    }

    // Kandidaten einer Lesung -> Treffer im Bestand
    //  sicher: genau gelesen und keine andere Bestands-FIN liegt in der Nähe -> sofort übernehmen
    //  sonst:  bis zu 3 Stellen falsch, eindeutig zuzuordnen -> zählt als Stimme, 2 Stimmen nötig
    function abgleichen(zeilenListe) {
        let treffer = null;
        zeilenListe.forEach((k) => {
            const m = naechsteZeile(k);
            // zu weit weg, oder zwei Bestands-FINs passen gleich gut -> keine Aussage
            if (!m || m.abstand > 3 || m.abstand2 <= m.abstand) return;
            m.sicher = m.abstand === 0 && m.abstand2 >= 3;
            if (!treffer || m.abstand < treffer.abstand) treffer = m;
        });
        return treffer;
    }

    // ---------- PaddleOCR ----------

    let paddle = null;
    let paddleLaden = null;
    const pleinwand = document.createElement("canvas");
    const pctx = pleinwand.getContext("2d", { willReadFrequently: true });

    function skriptLaden(src) {
        return new Promise((ok, fehler) => {
            const s = document.createElement("script");
            s.src = src;
            s.onload = ok;
            s.onerror = () => fehler(new Error("Laden fehlgeschlagen: " + src));
            document.head.appendChild(s);
        });
    }

    // PaddleOCR läuft in einem eigenen Thread (lib/paddle/paddle-worker.js); geht das nicht,
    // direkt auf der Seite. Klappt beides nicht (alte Handys, Datei fehlt), läuft nur Tesseract.
    let pWorker = null, pNr = 0;
    const pWarten = new Map();
    function workerAuftrag(nachricht, transfer) {
        return new Promise((ok, fehler) => {
            const id = ++pNr;
            pWarten.set(id, { ok, fehler });
            nachricht.id = id;
            pWorker.postMessage(nachricht, transfer || []);
        });
    }
    async function paddleImWorker(basis) {
        pWorker = new Worker(basis + "paddle-worker.js?v=1");
        pWorker.onmessage = (e) => {
            const w = pWarten.get(e.data.id);
            if (!w) return;
            pWarten.delete(e.data.id);
            if (e.data.ok) w.ok(e.data); else w.fehler(new Error(e.data.fehler));
        };
        pWorker.onerror = (e) => { pWarten.forEach((w) => w.fehler(new Error("Worker: " + (e.message || "Fehler")))); pWarten.clear(); };
        await workerAuftrag({ typ: "init", basis: basis });
        return {
            recognize: async (canvas) => {
                const bild = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
                return workerAuftrag({ typ: "lesen", bild: bild }, [bild.data.buffer]);
            }
        };
    }
    async function paddleAufSeite(basis) {
        if (!window.PaddleOcrLib) await skriptLaden(basis + "paddle-ocr.min.js?v=1");
        const { ort, PaddleOcrService } = window.PaddleOcrLib;
        ort.env.wasm.wasmPaths = basis;
        ort.env.wasm.numThreads = 1;
        const holen = async (name) => {
            const r = await fetch(basis + "modelle/" + name);
            if (!r.ok) throw new Error(name + ": HTTP " + r.status);
            return r.arrayBuffer();
        };
        const [det, rec, dict] = await Promise.all([
            holen("PP-OCRv5_mobile_det_infer.ort"),
            holen("PP-OCRv5_mobile_rec_infer.onnx"),
            holen("ppocrv5_dict.txt")
        ]);
        const dienst = new PaddleOcrService({
            model: { detection: det, recognition: rec, charactersDictionary: dict },
            processing: { engine: "canvas-native" },
            session: { executionProviders: ["wasm"] }
        });
        await dienst.initialize();
        return dienst;
    }
    let paddleArt = "";
    function paddleInit() {
        if (paddleLaden) return paddleLaden;
        if (!OPT.paddle) return Promise.resolve(false);
        paddleLaden = (async () => {
            const basis = new URL("lib/paddle/", document.baseURI).href;
            if (OPT.paddleWorker !== false && window.Worker && window.OffscreenCanvas) {
                try {
                    paddle = await paddleImWorker(basis);
                    paddleArt = "worker";
                    return true;
                } catch (e) {
                    console.warn("PaddleOCR im Worker nicht möglich, lade auf der Seite:", e);
                    if (pWorker) pWorker.terminate();
                    pWorker = null;
                }
            }
            paddle = await paddleAufSeite(basis);
            paddleArt = "seite";
            return true;
        })();
        paddleLaden.catch((e) => { console.warn("PaddleOCR nicht verfügbar:", e); paddle = null; });
        return paddleLaden;
    }

    // Farbiger Ausschnitt (etwas höher als der Rahmen), gerade gedreht
    function farbAusschnitt(video, winkel) {
        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh) return null;
        const sw = Math.round(vw * RAHMEN.breite);
        const sh = Math.min(vh, Math.round(vh * RAHMEN.hoehe * OPT.paddleHoehe));
        const sx = Math.round((vw - sw) / 2), sy = Math.round((vh - sh) / 2);
        const f = Math.min(1.5, OPT.paddleBreite / sw);
        const w = Math.round(sw * f), h = Math.round(sh * f);
        pleinwand.width = w;
        pleinwand.height = h;
        pctx.imageSmoothingQuality = "high";
        pctx.fillStyle = "#808080";
        pctx.fillRect(0, 0, w, h);
        if (winkel) {
            pctx.save();
            pctx.translate(w / 2, h / 2);
            pctx.rotate(winkel * Math.PI / 180);
            pctx.drawImage(video, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
            pctx.restore();
        } else {
            pctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
        }
        if (OPT.paddleKontrast) kontrastStrecken(pctx, w, h);
        return pleinwand;
    }

    // Flaue Bilder (Gegenlicht, Spiegelung über der ganzen Scheibe): Helligkeit auf den vollen
    // Bereich strecken. Grenzen aus dem mittleren Streifen, wo die Schrift steht.
    function kontrastStrecken(ctx, w, h) {
        const bild = ctx.getImageData(0, 0, w, h), d = bild.data;
        const hist = new Uint32Array(256);
        const y0 = Math.round(h * 0.25), y1 = Math.round(h * 0.75);
        for (let y = y0; y < y1; y++) for (let x = 0, i = y * w * 4; x < w; x++, i += 4) hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
        const n = (y1 - y0) * w;
        let lo = 0, hi = 255, acc = 0;
        for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.01) { lo = v; break; } }
        acc = 0;
        for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.01) { hi = v; break; } }
        if (hi - lo < 20 || hi - lo > 200) return;   // zu wenig Inhalt oder schon kräftig genug
        const f = 255 / (hi - lo);
        for (let i = 0; i < d.length; i += 4) {
            d[i] = (d[i] - lo) * f; d[i + 1] = (d[i + 1] - lo) * f; d[i + 2] = (d[i + 2] - lo) * f;
        }
        ctx.putImageData(bild, 0, 0);
    }

    // Schräglage für PaddleOCR messen: aus der zuletzt von Tesseract gemessenen (wenn frisch),
    // sonst schnell aus beiden Schwarz-Weiß-Varianten
    let winkelZeit = 0;
    function winkelFuerPaddle(video) {
        if (Date.now() - winkelZeit < 1500 && letzterWinkel !== null) return letzterWinkel;
        let best = null, anzahl = 0;
        [OPT.rezepte[0], OPT.rezepte[1]].forEach((r) => {
            const a = ausschnitt(video, r, 0, 1);
            if (!a || a.zeichen.length < 5) return;
            const g = schraeglage(a.zeichen, a.h);
            if (g !== null && a.zeichen.length > anzahl) { best = g; anzahl = a.zeichen.length; }
        });
        letzterWinkel = best;
        winkelZeit = Date.now();
        return best;
    }

    async function paddleLesen(video) {
        const grad = OPT.geradestellen ? winkelFuerPaddle(video) : null;
        const winkel = grad !== null && Math.abs(grad) > (OPT.minWinkel || 3) ? -grad : 0;
        const bild = farbAusschnitt(video, winkel);
        if (!bild) return null;
        letztesBild = bild;
        try {
            const r = await paddle.recognize(bild);
            return (r && r.text) || "";
        } catch (e) {
            console.warn("PaddleOCR-Fehler:", e);
            return "";
        }
    }

    // ---------- Tesseract ----------

    let worker = null;
    let letztesBild = null;   // für die Testansicht (?debug=1)
    let letzterWinkel = null;
    let rezeptNr = -1;
    let bleiben = false;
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
        paddleInit();   // im Hintergrund, Tesseract läuft schon vorher
        return laden;
    }

    // Liest einmal. Ergebnis: { fin: bestätigte FIN oder null, vorschau: zuletzt gelesener Kandidat }
    let letzteMaschine = "";
    async function lesen(video) {
        if (!worker) await init();
        runde++;
        // PaddleOCR und Tesseract wechseln sich ab. Hat der letzte Durchgang etwas im Bestand
        // gefunden, bleibt es bei derselben Maschine bzw. demselben Rezept (Bestätigung kommt schneller).
        const mitPaddle = !!paddle && (bleiben ? letzteMaschine === "paddle" : letzteMaschine !== "paddle");
        let text, quelle;
        if (mitPaddle) {
            bleiben = false;
            letzteMaschine = "paddle";
            text = await paddleLesen(video);
            if (text === null) return { fin: null, vorschau: null };
            quelle = "paddle";
        } else {
            // Rezepte reihum: dunkle/helle Schrift, kleines/großes Fenster, gefiltert/roh
            // (gefiltert hilft bei Spiegelflecken, roh bei heller Schrift in dunklen Flächen)
            if (!bleiben || letzteMaschine !== "tesseract") rezeptNr = (rezeptNr + 1) % OPT.rezepte.length;
            bleiben = false;
            letzteMaschine = "tesseract";
            const rezept = OPT.rezepte[rezeptNr];
            let a = ausschnitt(video, rezept, 0, 1);
            if (!a) return { fin: null, vorschau: null };
            // Schräg gehaltenes Handy: Schräglage aus den Zeichen messen und gerade gedreht neu aufbereiten
            if (OPT.geradestellen && a.zeichen.length) {
                const grad = schraeglage(a.zeichen, a.h);
                if (grad !== null) { letzterWinkel = grad; winkelZeit = Date.now(); }
                if (grad !== null && Math.abs(grad) > (OPT.minWinkel || 3)) a = ausschnitt(video, rezept, -grad, 1.6);
            }
            const bild = a.bild;
            letztesBild = bild;
            if (!bild) return { fin: null, vorschau: null };
            const { data } = await worker.recognize(bild);
            text = (data && data.text) || "";
            quelle = rezeptNr;
        }
        const data = { text: text };
        const k = kandidaten(text);

        if (hatBestand()) {
            // Mit Bestand: nur FINs übernehmen, die es im IMS wirklich gibt
            let m = abgleichen(zeilen(data && data.text));
            if (m && gesperrt(m.fin)) m = null;
            if (m) bleiben = true;
            if (!m) return { fin: null, vorschau: k[0] || null, text: data && data.text };
            if (m.sicher) {
                stimmen = [];
                return { fin: m.fin, autoId: m.autoId, geprueft: true, vorschau: m.fin, text: data && data.text };
            }
            const jetzt = Date.now();
            stimmen = stimmen.filter((s) => jetzt - s.zeit < FENSTER_MS);
            stimmen.push({ zeit: jetzt, fin: m.fin, autoId: m.autoId, rezept: quelle });
            const zahl = (fin) => stimmen.filter((s) => s.fin === fin).length;
            const eigene = zahl(m.fin);
            let ok;
            const rezepteFuerFin = new Set(stimmen.filter((s) => s.fin === m.fin).map((s) => s.rezept));
            if (m.abstand2 >= 3) {
                // keine ähnliche FIN im Bestand: 2 übereinstimmende Lesungen reichen, aber aus zwei
                // verschiedenen Rezepten (dasselbe Rezept macht auf demselben Bild denselben Fehler)
                ok = eigene >= 2 && rezepteFuerFin.size >= 2;
                if (!ok && eigene >= 2) bleiben = false;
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
                // ... und zwei verschiedene Rezepte müssen sie gelesen haben (ein Lesefehler, der
                // in einem Rezept immer gleich auftritt, reicht nicht)
                ok = eigene >= 3 && eigene >= 2 * konkurrenz && rezepteFuerFin.size >= 2;
                if (!ok) bleiben = false;   // zur Bestätigung ein anderes Rezept probieren
            }
            if (ok) {
                stimmen = [];
                return { fin: m.fin, autoId: m.autoId, geprueft: true, vorschau: m.fin, text: data && data.text };
            }
            return { fin: null, vorschau: m.fin, text: data && data.text };
        }

        // Ohne Bestand keine FIN übernehmen: Lesefehler wiederholen sich (8/B, V/U), mehrfach
        // gleich gelesen ist deshalb kein Beweis. Nur die Vorschau anzeigen.
        return { fin: null, vorschau: k[0] || null, ohneBestand: true, text: data && data.text };
    }

    let stimmen = [];

    function zuruecksetzen() {
        stimmen = [];
        sperren = [];
    }

    window.FinOcr = { init, lesen, suche, paddleBereit: () => !!paddle, paddleArt: () => paddleArt, zuruecksetzen, setBestand, hatBestand, anzahlBestand, kandidaten, pruefzifferOk, naechste, RAHMEN,
        letztesBild: () => letztesBild, letzterWinkel: () => letzterWinkel };
})();
