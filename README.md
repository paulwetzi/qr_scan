# qr_scan – Fahrzeug-Scanner

Web-App zum Erfassen, wo Verkaufsfahrzeuge stehen.

**Ablauf:** Handy an den QR-Code oder an die FIN hinter der Windschutzscheibe halten → Bildschirm blinkt grün → nächstes Auto. Keine Eingaben, kein Tippen.

Die QR-Aufkleber enthalten einen IMS-Link (`.../api/qr-analyze.php?autoid=…&fgstnr=…`) mit Base64-kodierter Auto-ID und FIN. Die App liest daraus die FIN, nimmt den aktuellen GPS-Standort dazu und speichert alles in ein Google Sheet. Der komplette Link wird mitgespeichert, `php/fahrzeuge.php` liest daraus die Auto-ID. QR-Codes ohne FIN werden mit ihrem Inhalt gespeichert. Dasselbe Auto wird innerhalb von 20 Sekunden nur einmal gespeichert. Ohne Netz bleiben die Scans auf dem Handy und werden automatisch nachgesendet.

## GPS-Genauigkeit

Im Kamerabild unten links steht die aktuelle Genauigkeit: **grün** (±12 m oder besser), **orange** (bis ±25 m), **rot** (gröber). Beim Scan nimmt die App den genauesten Standort aus den Sekunden kurz vor bis kurz nach dem Scan und wartet bei grobem Signal bis zu 10 s auf einen besseren (höchstens bis zum nächsten Scan). Bleibt er gröber als ±25 m, kommt ein oranger Hinweis „Standort ungenau – nochmal scannen“; dasselbe Auto kann dann sofort nochmal gescannt werden, der neuere Scan gilt. Im Verlauf steht bei solchen Scans „±… m“ in Rot. Grobe Werte kommen vor allem direkt nach dem Öffnen der App (das GPS braucht ein paar Sekunden) und zwischen hohen Gebäuden.

## Offline

Die App funktioniert komplett ohne Netz, sobald sie einmal mit Internet geöffnet wurde und unten „Offline-Start bereit ✓“ steht (dauert nach dem ersten Öffnen nur Sekunden; danach wird noch die Texterkennung im Hintergrund gespeichert, Fortschritt steht dabei). Am besten über das Browser-Menü „Zum Startbildschirm hinzufügen“ bzw. „App installieren“ als App ablegen, dann startet sie wie eine normale App und der Browser löscht die gespeicherten Dateien nicht so leicht. `sw.js` (Service Worker) legt die App, die Texterkennung (Tesseract, PaddleOCR, ca. 50 MB) und den QR-Leser auf dem Handy ab. Ohne Netz startet sie aus diesem Speicher, scannt per QR, FIN und Eingabe weiter (Fahrzeugbestand liegt ebenfalls auf dem Handy), GPS geht auch ohne Internet. Unten steht dann „… noch nicht gesendet (offline – wird automatisch nachgesendet)“; kommt wieder Netz, gehen die Scans von selbst raus. Neue Versionen kommen beim nächsten Öffnen mit Netz. Voraussetzung: Aufruf über **https** (bei GitHub Pages automatisch).

## FIN eingeben

Unter dem Kamerabild: **„FIN eingeben“**. Es reichen die letzten Stellen (z. B. die letzten 5 Ziffern); passende Fahrzeuge aus dem Bestand werden vorgeschlagen (erst die, deren FIN so endet, dann die, die es irgendwo enthalten), antippen speichert mit Auto-ID. Mit „ABC“ gibt es Buchstaben statt Zahlentastatur. Eine ganze FIN, die nicht im Bestand ist, kann trotzdem gespeichert werden (dann ohne Auto-ID). Im Verlauf steht als Quelle „FIN eingegeben“. Optional zeigt die Liste eine Beschreibung (z. B. Marke/Modell), wenn in `gps-sync.php` `AUTOS_INFO_SQL` gesetzt ist.

## Aufbau

| Teil | Datei | Aufgabe |
|---|---|---|
| Handy-App | `index.html`, `script.js`, `style.css`, `config.js` | Scannen, GPS, senden |
| Google Sheet | `apps-script/Code.gs` | Scans annehmen, Liste als JSON ausgeben |
| IMS-Anbindung | `ims/gps-sync.php` | Standorte aus dem Sheet in `ims.autos_gpsdaten` eintragen |
| IMS-Anzeige | `ims/gps-functions.php`, `ims/gps-luftbild-laden.php`, `ims/ansicht-ausschnitt.php` | Luftbild mit blinkendem Punkt und „Letzter Scan“ |
| Übersicht | `php/fahrzeuge.php` | Liste aus dem Sheet holen und als Tabelle anzeigen |

## FIN lesen (Windschutzscheibe)

Neben dem QR-Code liest die App auch die Fahrgestellnummer, die hinter der Windschutzscheibe steht. Die FIN muss dazu in den gestrichelten Rahmen in der Bildmitte; oben im Bild zeigt die App, was sie gerade liest.

- Zwei Texterkennungen, beide komplett im Handy, die sich abwechseln:
  - **PaddleOCR** (KI-Texterkennung PP-OCRv5 mobile, Apache 2.0, über [ppu-paddle-ocr](https://github.com/PT-Perkasa-Pilar-Utama/ppu-paddle-ocr) und onnxruntime-web, beide MIT), Dateien in `lib/paddle/` (ca. 37 MB). Liest direkt das Farbbild und kommt mit Spiegelungen, Tropfen und flauen Bildern viel besser zurecht. Wird im Hintergrund nachgeladen und läuft in einem eigenen Thread, die Kamera ruckelt dadurch nicht. Herkunft/Bauanleitung: `lib/paddle/HERKUNFT.txt`.
  - **Tesseract.js** (Apache 2.0), Dateien in `lib/tesseract/` (ca. 7 MB), mit eigener Schwarz-Weiß-Aufbereitung (siehe unten). Läuft sofort, auch solange PaddleOCR noch lädt oder falls es auf einem alten Handy nicht geht.
  - Beim ersten Öffnen wird alles geladen, danach bleibt es im Browser-Speicher.
- **Abgleich mit dem Bestand:** Texterkennung verwechselt manche Zeichen immer wieder gleich (8/B, V/U, 0/4). Deshalb wird jede gelesene FIN der ähnlichsten FIN aus dem IMS-Bestand zugeordnet (bis zu 3 abweichende Stellen). Genau gelesen und eindeutig → sofort übernommen; sonst sind 2 übereinstimmende Lesungen aus zwei verschiedenen Verfahren nötig, bei Autos mit fast gleicher FIN im Bestand 3. Die Auto-ID kommt dabei gleich aus dem Bestand.
- Den Bestand (FIN → Auto-ID) schickt `ims/gps-sync.php` ans Sheet (Blatt **Bestand**), wenn er sich geändert hat. Die App lädt ihn beim Start und alle 6 Stunden.
- Ohne Bestand übernimmt die App keine FIN (die Fehler wiederholen sich, mehrfach gleich gelesen ist kein Beweis). Oben im Kamerabild steht dann „FIN-Lesen wartet auf den Fahrzeugbestand“; QR-Codes gehen trotzdem.
- PaddleOCR bekommt den Rahmen etwas höher ausgeschnitten, gerade gedreht und bei flauen Bildern kontrastverstärkt.
- Bildaufbereitung für Tesseract: örtliche Schwelle (Sauvola) statt einer Schwelle fürs ganze Bild, damit Spiegelungen die Schrift nicht überstrahlen. Danach werden Flecken, Ränder und Krümel herausgefiltert. Die App misst die Schräglage der Schrift und dreht ab 3° gerade. Reihum werden 8 Rezepte probiert (dunkle/helle Schrift, kleines/großes Fenster, gefiltert/roh, Punktschrift); liefert eines einen Treffer, bleibt die App zur Bestätigung dabei.
- Abgleich: Editierabstand zur Bestands-FIN, Zeichen vor/nach der FIN in der Zeile zählen nicht. Typisch verwechselte Zeichen (8/B, 5/S, 2/Z, 0/D, U/V, 1/7 …) und fehlende Zeichen kosten 1, andere Zeichen 2; höchstens 3. Fehlt das erste oder letzte Zeichen, obwohl die Zeile weitergeht, kostet das 2. Steht eine vollständige andere FIN in der Zeile (z. B. Nachbar mit fortlaufender Nummer, Auto nicht im Bestand), werden alle ähnlichen Bestands-FINs für 8 Sekunden gesperrt.
- Getestet mit echten Fotos (VW, Seat, Škoda: alle erkannt, meist schon in der ersten Lesung) und Abwandlungen davon (verkleinert, unscharf, gedreht, flau: 10 von 12; die 2 übrigen sind auch für Menschen kaum lesbar); in keinem Test eine falsche Zuordnung, auch nicht, wenn das Auto nicht im Bestand ist und nur Nachbar-FINs drin sind.
- **Webserver:** `lib/paddle/` komplett mit hochladen. `.mjs` muss als JavaScript ausgeliefert werden; dafür liegen `.htaccess` (Apache) und `web.config` (IIS) im Ordner.
- **Testansicht:** `index.html?debug=1` zeigt unter der Kamera das zuletzt gelesene Bild, den gelesenen Text, wie viele FINs im Bestand sind und ob PaddleOCR geladen ist.
- Im Verlauf steht in der Spalte **Quelle**, ob ein Scan per QR-Code oder FIN erfasst wurde.

## Zugriffsschutz (Gerätefreigabe)

Nur freigegebene Geräte können scannen oder die Karte sehen.

1. Neues Handy öffnet die App → Name eingeben → **Freischaltung anfragen**.
2. Im Sheet erscheint im Blatt **Geräte** eine neue Zeile mit dem Namen.
3. Admin setzt in der Spalte **Freigegeben** das Häkchen → die App schaltet sich nach wenigen Sekunden frei.

Häkchen entfernen sperrt das Gerät wieder. Zeile löschen = Gerät muss neu anfragen. Die Geräte-ID wird im Browser des Handys gespeichert. Werden die Browserdaten gelöscht, muss das Handy neu angefragt werden.

Der IMS-Server greift mit `TOKEN` zu (steht nur im Apps Script und in `gps-sync.php`, nicht in der App). Solange dort noch der Platzhalter `HIER-EIN-GEHEIMES-WORT-EINTRAGEN` steht, ist der Abruf per Token gesperrt, weil der Platzhalter öffentlich im Repo steht.

## IMS-Anzeige (Luftbild)

- `ims/gps-functions.php` ersetzt `api/gps-functions.php`: echtes Luftbild statt Zeichnung, gerade gestellt wie der bisherige Plan (um ca. 36° gedreht, gleiche Umrechnung wie `ims/gelaende.php`), blinkender Punkt, darunter „Letzter Scan“. Bestehende Aufrufe funktionieren unverändert. Das Bild kommt genordet vom Landesamt und wird im Browser per CSS gedreht.
- Luftbild: Digitales Orthophoto 20 cm der Bayerischen Vermessungsverwaltung (Open Data, kostenlos, CC BY 4.0 – die Quellenangabe unter dem Bild muss stehen bleiben).
- `ims/gps-luftbild-laden.php` einmal ausführen → speichert das Bild als `api/img/gps-luftbild.jpg` auf dem IMS-Server. Ohne diese Datei lädt der Browser das Bild direkt vom Landesamt.
- `ims/ansicht-ausschnitt.php`: neuer Block für die Fahrzeugansicht (übergibt `autos_gpsdaten.datetime` als „Letzter Scan“ und `autos_gpsdaten.gescanntvon` als „von …“).
- **Wer gescannt hat:** neue Spalte in `ims.autos_gpsdaten` (einmal ausführen):
  ```sql
  ALTER TABLE `ims`.`autos_gpsdaten` ADD COLUMN `gescanntvon` VARCHAR(60) NULL DEFAULT NULL AFTER `userid`;
  ```
  `gps-sync.php` trägt dort den Namen aus dem Blatt „Geräte“ ein (auch für schon übernommene Scans nachträglich), die Anzeige wird zu „Letzter Scan: 07.12.2026, 08:15 Uhr (heute) von Max Mustermann“. Ohne die Spalte läuft alles wie bisher, nur ohne Namen. Im Sheet steht der Name im Blatt „Standorte“ in der Spalte „Gescannt von“.

## IMS-Anbindung

`ims/gps-sync.php` nach `api/gps-sync.php` im IMS kopieren (neben `update-geolocation.php`), oben `SHEET_TOKEN` und `SCANNER_USERID` eintragen, für das FIN-Lesen `AUTOS_FIN_SPALTE` (Spalte mit der FIN in `ims.autos`, Standard `fgstnr`) und `BESTAND_BEDINGUNG` prüfen (Standard: nur Fahrzeuge mit `eingangsdatum` in den letzten 2 Jahren), und per Cronjob regelmäßig ausführen:

```
*/5 * * * * php /pfad/zum/ims/api/gps-sync.php >> /var/log/gps-sync.log 2>&1
```

Das Skript holt die Liste aus dem Sheet, liest die Auto-ID aus dem QR-Link und schreibt neue Standorte in `autos_gpsdaten`, genau wie `update-geolocation.php`. Die bestehende Fahrzeugansicht zeigt sie damit automatisch auf der Grundstückskarte. Mehrfaches Ausführen ist unproblematisch, schon eingetragene Scans werden übersprungen. Wie in `update-geolocation.php` werden nur Positionen auf dem Grundstück übernommen (`NUR_GRUNDSTUECK`). Läuft auf PHP 5 mit `mysql_*`.

Im Sheet entstehen zwei Tabellenblätter:
- **Standorte** – eine Zeile pro Fahrzeug mit dem letzten Standort (das ist die Liste „wo steht welches Auto“)
- **Verlauf** – jeder einzelne Scan

## Einrichtung

1. **Google Sheet anlegen** (leer reicht).
2. Im Sheet **Erweiterungen → Apps Script**, Inhalt von `apps-script/Code.gs` einfügen und bei `TOKEN` ein eigenes geheimes Wort eintragen.
3. **Bereitstellen → Neue Bereitstellung → Typ „Web-App“**
   - Ausführen als: **Ich**
   - Zugriff: **Jeder**
   - Die angezeigte URL (endet auf `/exec`) kopieren.
4. In `config.js` die URL bei `sheetUrl` eintragen.
5. In `ims/gps-sync.php` und `php/fahrzeuge.php` dieselbe URL und das geheime Wort eintragen (nur auf dem Server, nicht ins Repo).
6. App über **HTTPS** bereitstellen, z. B. GitHub Pages (Kamera und GPS funktionieren nicht über `file://`).

Nach Änderungen am Apps Script: **Bereitstellungen verwalten → Bearbeiten → Neue Version**, sonst läuft die alte Version weiter.

## Schnittstelle

**Abruf:** `GET <sheetUrl>?token=<token>` (IMS-Server) oder `GET <sheetUrl>?geraet=<geräte-id>` (freigegebenes Gerät, z. B. `karte.html`)

```json
{
  "ok": true,
  "anzahl": 1,
  "fahrzeuge": [
    {
      "fin": "VF7VFEHZ8M7835240",
      "latitude": 48.4171,
      "longitude": 13.3412,
      "genauigkeit": 8,
      "zuletztGescannt": "2026-10-28T13:45:00.000Z",
      "karte": "https://www.google.com/maps?q=48.4171,13.3412",
      "link": "https://www.schuster-gruppe.de/fahrzeuge/VIN_VF7VFEHZ8M7835240_detail"
    }
  ]
}
```

PHP muss Weiterleitungen folgen (`CURLOPT_FOLLOWLOCATION`), weil Google die Antwort umleitet. Siehe `php/fahrzeuge.php`.

## Hinweise

- Die Seite selbst ist über GitHub Pages weiterhin öffentlich aufrufbar, ohne Freigabe kann man damit aber weder scannen noch Standorte sehen.
- Google Sheets reicht locker für einige tausend Scans. Bei sehr vielen Zeilen im Verlauf kann man ältere Zeilen archivieren.

## Geländeplan und Karte

- `ims/gelaende.svg`: vereinfachter Plan des Geländes Rotthofer Straße 10, Ruhstorf, nachgezeichnet aus dem Satellitenbild (952 × 956 px, **nicht genordet**, um ca. −36° gedreht).
- `ims/gelaende.js` und `ims/gelaende.php`: Umrechnung GPS ↔ Pixel im Plan (`gpsZuPixel` / `gelaende_gps_zu_pixel`). Drehung, Maßstab (ca. 5,2 px/m) und Verschiebung wurden aus den Gebäudeecken in OpenStreetMap berechnet, die mittlere Abweichung liegt bei etwa 2 m.
- `karte.html`: zeigt alle Fahrzeuge aus dem Sheet als Punkte im Plan, mit FIN-Suche.
