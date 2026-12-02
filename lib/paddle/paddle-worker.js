// PaddleOCR im Hintergrund-Thread: die Texterkennung blockiert so nicht die Kamera-Anzeige.
importScripts("paddle-ocr.min.js?v=1");
let dienst = null;
self.onmessage = async (e) => {
    const m = e.data;
    try {
        if (m.typ === "init") {
            const { ort, PaddleOcrService } = self.PaddleOcrLib;
            ort.env.wasm.wasmPaths = m.basis;
            ort.env.wasm.numThreads = 1;
            const holen = async (name) => {
                const r = await fetch(m.basis + "modelle/" + name);
                if (!r.ok) throw new Error(name + ": HTTP " + r.status);
                return r.arrayBuffer();
            };
            const [det, rec, dict] = await Promise.all([
                holen("PP-OCRv5_mobile_det_infer.ort"),
                holen("PP-OCRv5_mobile_rec_infer.onnx"),
                holen("ppocrv5_dict.txt")
            ]);
            dienst = new PaddleOcrService({
                model: { detection: det, recognition: rec, charactersDictionary: dict },
                processing: { engine: "canvas-native" },
                session: { executionProviders: ["wasm"] }
            });
            await dienst.initialize();
            self.postMessage({ id: m.id, ok: true });
        } else if (m.typ === "lesen") {
            const c = new OffscreenCanvas(m.bild.width, m.bild.height);
            c.getContext("2d").putImageData(m.bild, 0, 0);
            const r = await dienst.recognize(c);
            self.postMessage({ id: m.id, ok: true, text: (r && r.text) || "" });
        }
    } catch (err) {
        self.postMessage({ id: m.id, ok: false, fehler: String((err && err.message) || err) });
    }
};
