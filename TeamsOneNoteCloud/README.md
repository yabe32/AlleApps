# SchulSync

Verbindet ein Microsoft-Schulkonto mit Google Drive. Neue Dateien in ausgewaehlten Teams-Standardkanaelen werden erkannt, bei Bedarf lokal mit LibreOffice in PDF umgewandelt und in den Drive-Ordner `Teams PDFs` geladen. Der Abgleich laeuft etwa einmal pro Minute.

Beim Hinzufuegen eines Kanals setzt SchulSync einen Graph-Delta-Startmarker. Vorhandene Dateien werden deshalb nicht importiert. Teams-Dateien werden nicht veraendert oder geloescht. Private und freigegebene Kanaele werden ausgelassen, damit ein vom Graph-Endpunkt zurueckgegebenes Team-Laufwerk nicht versehentlich weitere Kanaele erfasst.

OneNote wird ueber dasselbe Microsoft-Konto verbunden. Die App kann die Notizbuchnamen anzeigen; OneNote-Seiten werden nicht synchronisiert.

## OAuth einrichten

### Microsoft Entra

- App-Typ: Konten in Organisationsverzeichnissen, Webplattform.
- Redirect URI: `https://webgbt.duckdns.org/schulsync/oauth/microsoft/callback`
- Delegierte Microsoft Graph Berechtigungen: `User.Read`, `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Files.Read.All`, `Notes.Read`.
- Benutzerzustimmung ist von der Entra-Konfiguration der Schule abhaengig. Es gibt hier keinen Weg, eine Admin-Sperre zu umgehen.

`Files.Read.All` ermoeglicht technisch den Lesezugriff auf Dateien, die das angemeldete Schulkonto lesen kann. SchulSync ruft in seiner Sync-Logik nur Dateien aus den ausgewaehlten Kanaelen ab.

### Google Cloud

- Google Drive API aktivieren.
- OAuth-Client vom Typ Webanwendung erstellen.
- Redirect URI: `https://webgbt.duckdns.org/schulsync/oauth/google/callback`
- Beantragter Drive-Scope: `drive.file`.

## Serverkonfiguration

Auf dem Server OAuth-Client-IDs und -Schluessel eintragen:

```bash
sudo install -d -m 700 /root/schulsync
sudo nano /root/schulsync/.env
sudo chmod 600 /root/schulsync/.env
```

Dateiinhalt:

```dotenv
APP_PASSWORD=ein-langes-einmaliges-passwort-mit-mindestens-14-zeichen
TOKEN_ENCRYPTION_KEY=64_hex_zeichen_aus_openssl_rand_hex_32
MICROSOFT_TENANT=organizations
MICROSOFT_CLIENT_ID=
MICROSOFT_CLIENT_SECRET=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

`TOKEN_ENCRYPTION_KEY` einmal mit `openssl rand -hex 32` erzeugen. Nicht nach dem ersten Start aendern. `.env` und das Docker-Volume `schule_schulsync_data` gehoeren gemeinsam in ein geschuetztes Backup. Das Volume enthaelt den OAuth-/Sync-Zustand; die Tokens liegen AES-GCM-verschluesselt darin.

Nach dem Push:

```bash
cd /opt/schule-apps
git pull --ff-only
docker compose --env-file /root/privatraum/.env config --quiet
docker compose --env-file /root/privatraum/.env up -d --build schulsync
docker compose --env-file /root/privatraum/.env ps schulsync
```

Den passenden `webgbt.duckdns.org`-Caddy-Block samt `/schulsync`-Handler aus `gateway/Caddyfile.snippet` in die bestehende `/etc/caddy/Caddyfile` uebernehmen. Danach pruefen und laden:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -I https://webgbt.duckdns.org/schulsync/
```

Nur PDFs und gaengige Word-, Excel-, PowerPoint- sowie OpenDocument-Formate werden verarbeitet. Dateien ueber 40 MB oder nicht unterstuetzte Dateitypen erscheinen als Fehler im Protokoll. Die Originale in Teams bleiben erhalten; eine Kopie in ein privates Google Drive sollte nur erfolgen, wenn die Schulregeln das erlauben.
