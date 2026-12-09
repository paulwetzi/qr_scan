// Offline-Betrieb: hält die App und alle Bibliotheken auf dem Handy vor, damit sie auch ohne
// Netz startet. Scans werden ohnehin auf dem Handy gespeichert und später nachgesendet.
//  - Seite (index.html): erst aus dem Netz (damit Updates sofort ankommen), offline aus dem Speicher
//  - alles andere (Dateien mit ?v=…, Bibliotheken): aus dem Speicher, sonst aus dem Netz und merken
// Bei einer neuen App-Version VERSION hochzählen (gleiche Zahl wie ?v= in index.html).

const VERSION = "15";
const KERN = "qr-scan-kern-" + VERSION;
const LIB = "qr-scan-lib-1";   // große Bibliotheken, bleiben über App-Versionen hinweg

const KERN_DATEIEN = [
    "./",
    "index.html",
    "manifest.webmanifest",
    "icon-192.png",
    "style.css?v=" + VERSION,
    "lib/tesseract/tesseract.min.js?v=" + VERSION,
    "fin-ocr.js?v=" + VERSION,
    "config.js?v=" + VERSION,
    "script.js?v=" + VERSION,
    "scan-worker.js?v=9"
];

const LIB_DATEIEN = [
    "lib/zxing-reader.js?v=7",
    "lib/zxing_reader.wasm?v=7",
    "lib/tesseract/worker.min.js",
    "lib/tesseract/tesseract-core-simd-lstm.wasm.js",
    "lib/tesseract/tesseract-core-lstm.wasm.js",
    "lib/tesseract/lang/eng.traineddata.gz",
    "lib/paddle/paddle-ocr.min.js?v=1",
    "lib/paddle/paddle-worker.js?v=1",
    "lib/paddle/ort-wasm-simd-threaded.mjs",
    "lib/paddle/ort-wasm-simd-threaded.wasm",
    "lib/paddle/modelle/PP-OCRv5_mobile_det_infer.ort",
    "lib/paddle/modelle/PP-OCRv5_mobile_rec_infer.onnx",
    "lib/paddle/modelle/ppocrv5_dict.txt"
];

// Installieren: nur die kleine App selbst (schnell, damit der Offline-Start sofort klappt).
// Jede Datei einzeln – fehlt eine auf dem Server, geht der Rest trotzdem.
self.addEventListener("install", (event) => {
    event.waitUntil((async () => {
        const kern = await caches.open(KERN);
        await Promise.all(KERN_DATEIEN.map(async (datei) => {
            try {
                const res = await fetch(datei, { cache: "reload" });
                if (res.ok) await kern.put(datei, res);
            } catch (e) { /* beim nächsten Mal */ }
        }));
        await self.skipWaiting();
    })());
});

// Große Bibliotheken (Texterkennung, ~50 MB) danach im Hintergrund; die Seite stößt das an
// und fragt den Stand ab ("status").
async function vorladen() {
    const lib = await caches.open(LIB);
    for (const datei of LIB_DATEIEN) {
        try {
            if (await lib.match(datei)) continue;
            const res = await fetch(datei);
            if (res.ok) await lib.put(datei, res);
        } catch (e) { /* später */ }
    }
}

async function status() {
    const kern = await caches.open(KERN), lib = await caches.open(LIB);
    let k = 0, l = 0;
    for (const d of KERN_DATEIEN) if (await kern.match(d)) k++;
    for (const d of LIB_DATEIEN) if (await lib.match(d)) l++;
    return { version: VERSION, kern: k, kernGesamt: KERN_DATEIEN.length, lib: l, libGesamt: LIB_DATEIEN.length };
}

self.addEventListener("message", (event) => {
    const m = event.data || {};
    if (m.typ === "vorladen") event.waitUntil(vorladen());
    if (m.typ === "status" && event.ports && event.ports[0]) {
        event.waitUntil(status().then((s) => event.ports[0].postMessage(s)));
    }
});

self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
        const namen = await caches.keys();
        await Promise.all(namen
            .filter((n) => n.startsWith("qr-scan-kern-") && n !== KERN)
            .map((n) => caches.delete(n)));
        await self.clients.claim();
    })());
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;   // Google Sheet usw. nie zwischenspeichern
    if (url.pathname.endsWith("/sw.js")) return;

    if (req.mode === "navigate") {
        event.respondWith((async () => {
            try {
                const res = await fetch(req);
                if (res.ok && /\/(index\.html)?$/.test(url.pathname)) {
                    const kern = await caches.open(KERN);
                    await kern.put("./", res.clone());
                }
                return res;
            } catch (e) {
                return (await caches.match(req, { ignoreSearch: true })) ||
                       (await caches.match("./")) ||
                       (await caches.match("index.html")) ||
                       new Response("Offline – bitte einmal mit Internet öffnen.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
            }
        })());
        return;
    }

    event.respondWith((async () => {
        const gemerkt = await caches.match(req);
        if (gemerkt) return gemerkt;
        const res = await fetch(req);
        if (res.ok && res.type === "basic") {
            const ziel = await caches.open(url.pathname.indexOf("/lib/") >= 0 ? LIB : KERN);
            ziel.put(req, res.clone());
        }
        return res;
    })());
});
