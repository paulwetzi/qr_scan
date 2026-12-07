<?php
/*
 * GPS-Sync: Standorte aus dem Google Sheet (Fahrzeug-Scanner) in ims.autos_gpsdaten übernehmen.
 *
 * Ablage:  api/gps-sync.php  (neben update-geolocation.php)
 * Aufruf:  per Cronjob, z. B. alle 5 Minuten:
 *              php /pfad/zum/ims/api/gps-sync.php
 *          oder im Browser als eingeloggter IMS-Benutzer: .../api/gps-sync.php
 *
 * Das Skript ist mehrfach ausführbar: Ein Scan wird nur eingetragen, wenn für diese
 * Auto-ID mit genau diesem Zeitpunkt noch keine Zeile existiert.
 *
 * Außerdem schickt es den Fahrzeugbestand (FIN -> Auto-ID aus ims.autos) ans Sheet, wenn er
 * sich geändert hat. Damit gleicht die App gelesene FINs (Windschutzscheibe) ab, und Scans
 * ohne QR-Code bekommen ihre Auto-ID.
 * Läuft auf PHP 5 (mysql_*), wie das restliche IMS.
 */

include dirname(__FILE__) . "/../functions.php";   // stellt die DB-Verbindung her (wie update-geolocation.php)

// ---------- Einstellungen ----------

define('SHEET_URL',   'https://script.google.com/macros/s/AKfycbwWOFG_skftCNEmb-8sf8p37yRHdUvK8Co0Y8nq1sFfEk5A3eDYXupWuUC2jngg2gQL/exec');
define('SHEET_TOKEN', 'HIER-EIN-GEHEIMES-WORT-EINTRAGEN');   // wie TOKEN im Apps Script

// Benutzer-ID, unter der die Scans in autos_gpsdaten.userid eingetragen werden
define('SCANNER_USERID', 0);

// Spalte für den Namen, wer gescannt hat (Name aus dem Blatt "Geräte"). Anlegen mit:
//   ALTER TABLE `ims`.`autos_gpsdaten` ADD COLUMN `gescanntvon` VARCHAR(60) NULL DEFAULT NULL AFTER `userid`;
// Solange es die Spalte nicht gibt, wird der Name einfach weggelassen.
define('SCANNER_SPALTE', 'gescanntvon');

// true = wie update-geolocation.php nur Positionen auf dem Grundstück übernehmen
define('NUR_GRUNDSTUECK', true);

// Fahrzeugbestand für das FIN-Lesen der App
define('AUTOS_TABELLE',     '`ims`.`autos`');
define('AUTOS_ID_SPALTE',   'auto_id');
define('AUTOS_FIN_SPALTE',  'fgstnr');   // Spalte mit der Fahrgestellnummer – bitte prüfen
// Nur Fahrzeuge, die in den letzten 2 Jahren eingegangen sind (Eingangsdatum ist DATE).
// Leer = alle mit FIN. Gibt es dieselbe FIN mehrfach, gilt die höchste (neueste) Auto-ID.
define('BESTAND_BEDINGUNG', "`eingangsdatum` >= DATE_SUB(CURDATE(), INTERVAL 2 YEAR)");
// Optional: kurze Beschreibung, die die App bei der manuellen FIN-Eingabe neben den Vorschlägen
// anzeigt (SQL-Ausdruck auf AUTOS_TABELLE), z. B. "CONCAT_WS(' ', `marke`, `modell`, `farbe`)".
// Leer = nur FIN und Auto-ID.
define('AUTOS_INFO_SQL', "CONCAT_WS(' ', `hersteller`, `modell`)");

// Grenzen des Grundstücks = Bereich der Luftbild-Karte (aus gps-functions.php)
require_once dirname(__FILE__) . '/gps-functions.php';

// ---------- Zugriff ----------

$ist_cli = (php_sapi_name() == 'cli');
if (!$ist_cli && !isset($_SESSION['id'])) {
    header('HTTP/1.1 403 Forbidden');
    die('Zugriff verweigert');
}
$nl = $ist_cli ? "\n" : "<br>\n";

// ---------- Hilfsfunktionen ----------

// Auto-ID aus dem QR-Link lesen: ...qr-analyze.php?autoid=<base64>&fgstnr=<base64>
function gps_sync_autoid_aus_link($link) {
    if (!$link) return null;
    $query = parse_url($link, PHP_URL_QUERY);
    if (!$query) return null;
    parse_str($query, $q);
    if (empty($q['autoid'])) return null;
    // parse_str macht aus "+" ein Leerzeichen -> zurückwandeln
    $id = base64_decode(strtr(str_replace(' ', '+', $q['autoid']), '-_', '+/'), true);
    if ($id === false) return null;
    $id = trim($id);
    return ctype_digit($id) ? $id : null;
}

function gps_sync_auf_grundstueck($lat, $lng) {
    return wt_gps_im_plan(wt_gps_zu_plan($lat, $lng));
}

// ISO-Zeit (UTC) aus dem Sheet -> lokale Zeit wie im IMS
function gps_sync_zeit($iso) {
    try {
        $d = new DateTime($iso);
        $d->setTimezone(new DateTimeZone('Europe/Berlin'));
        return $d->format('Y-m-d H:i:s');
    } catch (Exception $e) {
        return null;
    }
}

// Zahl ohne Komma-Probleme (setlocale) für SQL formatieren
function gps_sync_zahl($wert) {
    return number_format((float)$wert, 7, '.', '');
}

function gps_sync_fin($wert) {
    $fin = strtoupper(preg_replace('/[\s\-]+/', '', (string)$wert));
    return preg_match('/^[A-HJ-NPR-Z0-9]{17}$/', $fin) ? $fin : null;
}

// Anfrage ans Apps Script (GET, oder POST mit JSON). Liefert array($antwort, $fehler).
function gps_sync_anfrage($url, $post = null) {
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_FOLLOWLOCATION, true);   // Google leitet die Antwort um
    curl_setopt($ch, CURLOPT_TIMEOUT, 60);
    // Aktuelle Zertifikatsliste mitliefern: Die des Servers ist zu alt für Google
    // ("SSL certificate problem ... certificate verify failed"). cacert.pem liegt neben diesem Skript.
    $ca = dirname(__FILE__) . '/cacert.pem';
    if (is_file($ca)) {
        curl_setopt($ch, CURLOPT_CAINFO, $ca);
    }
    curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, true);
    curl_setopt($ch, CURLOPT_SSL_VERIFYHOST, 2);
    if ($post !== null) {
        curl_setopt($ch, CURLOPT_POST, true);
        curl_setopt($ch, CURLOPT_POSTFIELDS, $post);
        curl_setopt($ch, CURLOPT_HTTPHEADER, array('Content-Type: text/plain;charset=utf-8'));
    }
    $antwort = curl_exec($ch);
    $fehler  = curl_error($ch);
    curl_close($ch);
    return array($antwort, $fehler);
}

// ---------- Fahrzeugbestand aus dem IMS (FIN -> neueste Auto-ID) ----------

$bestand = array();
$bestand_info = array();
$sql = "SELECT `" . AUTOS_ID_SPALTE . "` AS id, `" . AUTOS_FIN_SPALTE . "` AS fin" .
       (AUTOS_INFO_SQL != '' ? ", (" . AUTOS_INFO_SQL . ") AS info" : '') . " FROM " . AUTOS_TABELLE .
       " WHERE `" . AUTOS_FIN_SPALTE . "` <> ''" . (BESTAND_BEDINGUNG != '' ? " AND (" . BESTAND_BEDINGUNG . ")" : '') .
       " ORDER BY `" . AUTOS_ID_SPALTE . "`";
$res = mysql_query($sql);
if ($res) {
    while ($r = mysql_fetch_assoc($res)) {
        $fin = gps_sync_fin($r['fin']);
        if ($fin !== null && ctype_digit((string)$r['id'])) {
            $bestand[$fin] = (string)$r['id'];   // spätere (höhere) Auto-ID überschreibt
            if (isset($r['info'])) {
                // IMS speichert ISO-8859-1, das Sheet will UTF-8
                $bestand_info[$fin] = substr(trim(utf8_encode((string)$r['info'])), 0, 80);
            }
        }
    }
} else {
    echo 'Bestand nicht lesbar (Spaltennamen in gps-sync.php prüfen): ' . mysql_error() . $nl;
}

// Nur senden, wenn er sich geändert hat (oder einmal am Tag)
if (count($bestand)) {
    $liste = array();
    foreach ($bestand as $fin => $id) {
        $liste[] = isset($bestand_info[$fin]) && $bestand_info[$fin] !== '' ? array($fin, $id, $bestand_info[$fin]) : array($fin, $id);
    }
    $hash = md5(json_encode($liste));
    $merker = rtrim(sys_get_temp_dir(), '/\\') . '/gps-sync-bestand.md5';
    $alt = is_file($merker) ? trim((string)@file_get_contents($merker)) : '';
    if ($alt !== $hash || filemtime($merker) < time() - 86400) {
        list($antwort, $fehler) = gps_sync_anfrage(SHEET_URL, json_encode(array(
            'aktion' => 'bestand', 'token' => SHEET_TOKEN, 'stand' => $hash, 'fahrzeuge' => $liste
        )));
        $r = $antwort === false ? null : json_decode($antwort, true);
        if (is_array($r) && !empty($r['ok'])) {
            @file_put_contents($merker, $hash);
            echo 'Bestand ans Sheet geschickt: ' . (int)$r['anzahl'] . ' Fahrzeuge' . $nl;
        } else {
            echo 'Bestand konnte nicht gesendet werden: ' . ($antwort === false ? $fehler : (isset($r['error']) ? $r['error'] : 'unbekannte Antwort')) . $nl;
        }
    }
}

// ---------- Daten aus dem Sheet holen ----------

list($antwort, $fehler) = gps_sync_anfrage(SHEET_URL . '?token=' . urlencode(SHEET_TOKEN));

if ($antwort === false) {
    die('Sheet nicht erreichbar: ' . $fehler . $nl);
}
$daten = json_decode($antwort, true);
if (!is_array($daten) || empty($daten['ok'])) {
    die('Fehler vom Sheet: ' . (isset($daten['error']) ? $daten['error'] : 'unbekannte Antwort') . $nl);
}

// ---------- In autos_gpsdaten eintragen ----------

// Gibt es die Spalte für "gescannt von" schon?
$mit_scanner = false;
if (SCANNER_SPALTE != '') {
    $res = mysql_query("SHOW COLUMNS FROM `ims`.`autos_gpsdaten` LIKE '" . mysql_real_escape_string(SCANNER_SPALTE) . "'");
    $mit_scanner = ($res && mysql_num_rows($res) > 0);
}

$neu = 0;
$schon_da = 0;
$ausserhalb = 0;
$ohne_autoid = 0;
$ohne_gps = 0;

foreach ($daten['fahrzeuge'] as $f) {
    // Auto-ID kommt direkt vom Sheet (eine Zeile pro Auto-ID), sonst aus dem QR-Link
    $autoid = (isset($f['autoId']) && ctype_digit((string)$f['autoId'])) ? (string)$f['autoId'] : null;
    if ($autoid === null) {
        $autoid = gps_sync_autoid_aus_link(isset($f['link']) ? $f['link'] : '');
    }
    if ($autoid === null) {
        // FIN von der Windschutzscheibe gelesen: Auto-ID über den Bestand
        $fin = gps_sync_fin(isset($f['fin']) ? $f['fin'] : '');
        if ($fin !== null && isset($bestand[$fin])) $autoid = $bestand[$fin];
    }
    if ($autoid === null) { $ohne_autoid++; continue; }

    if (!isset($f['latitude']) || !isset($f['longitude']) || $f['latitude'] === '' || $f['longitude'] === '') {
        $ohne_gps++;
        continue;
    }
    $lat = (float)$f['latitude'];
    $lng = (float)$f['longitude'];

    if (NUR_GRUNDSTUECK && !gps_sync_auf_grundstueck($lat, $lng)) {
        $ausserhalb++;
        continue;
    }

    $zeit = gps_sync_zeit(isset($f['zuletztGescannt']) ? $f['zuletztGescannt'] : '');
    if ($zeit === null) continue;

    // Name aus dem Sheet (UTF-8) -> IMS (ISO-8859-1)
    $von = isset($f['gescanntVon']) ? substr(trim(utf8_decode((string)$f['gescanntVon'])), 0, 60) : '';

    $sql = "SELECT 1 FROM `ims`.`autos_gpsdaten` WHERE autoid = " . (int)$autoid .
           " AND `datetime` = '" . mysql_real_escape_string($zeit) . "' LIMIT 1;";
    $res = mysql_query($sql);
    if ($res && mysql_fetch_array($res)) {
        // schon übernommen; fehlt noch der Name (Spalte erst später angelegt), nachtragen
        if ($mit_scanner && $von !== '') {
            mysql_query("UPDATE `ims`.`autos_gpsdaten` SET `" . SCANNER_SPALTE . "` = '" . mysql_real_escape_string($von) . "'" .
                        " WHERE autoid = " . (int)$autoid . " AND `datetime` = '" . mysql_real_escape_string($zeit) . "'" .
                        " AND (`" . SCANNER_SPALTE . "` IS NULL OR `" . SCANNER_SPALTE . "` = '')");
        }
        $schon_da++;
        continue;
    }

    $la = gps_sync_zahl($lat);
    $lo = gps_sync_zahl($lng);
    $sql = "INSERT INTO `ims`.`autos_gpsdaten` (`autoid`, `datetime`, `userid`, " .
           ($mit_scanner ? "`" . SCANNER_SPALTE . "`, " : '') . "`latitude_raw`, `longitude_raw`, `coordinates`) " .
           "VALUES ('" . (int)$autoid . "', '" . mysql_real_escape_string($zeit) . "', '" . (int)SCANNER_USERID . "', " .
           ($mit_scanner ? ($von !== '' ? "'" . mysql_real_escape_string($von) . "'" : "NULL") . ", " : '') .
           "'" . $la . "', '" . $lo . "', POINT(" . $la . ", " . $lo . "));";
    if (mysql_query($sql)) {
        $neu++;
    } else {
        echo 'Fehler bei Auto ' . (int)$autoid . ': ' . mysql_error() . $nl;
    }
}

echo date('Y-m-d H:i:s') . " GPS-Sync: $neu neu, $schon_da schon vorhanden, " .
     "$ausserhalb außerhalb des Grundstücks, $ohne_gps ohne GPS, $ohne_autoid ohne Auto-ID" . $nl;
?>
