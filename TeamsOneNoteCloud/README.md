# SchulSync

SchulSync beobachtet einen Teams-Dateiordner über die SharePoint-Weboberfläche und kopiert neu auftauchende Dateien als PDF in einen Google-Drive-Ordner. Es verwendet dafür das persistente Chromium-Profil aus dem Browser-Container. Es werden keine Microsoft- oder Google-Passwörter in SchulSync gespeichert und es gibt keine OAuth-/Graph-Anmeldung.

## Einrichten und anmelden

1. In SchulSync anmelden.
2. **Chromium-Browser öffnen** wählen und dich dort normal bei Microsoft Teams sowie Google Drive anmelden. MFA erledigst du direkt auf den jeweiligen Webseiten.
3. Zurück in SchulSync mit **Teams im Browser öffnen** den gewünschten Kanal öffnen. In Teams bei **Dateien** den Befehl **In SharePoint öffnen** verwenden und die Adresse des Dateiordners kopieren.
4. In Google Drive den gewünschten Zielordner öffnen und seine URL kopieren.
5. In SchulSync beide Ordneradressen und einen Namen eintragen.

Der Teams-Quellordner muss eine SharePoint-Adresse unter *.sharepoint.com sein. Ein Freigabelink mit „Jeder mit dem Link“ ist nicht erforderlich; nutze die Ordneradresse, die Teams beim Öffnen in SharePoint zeigt. Als Drive-Ziel wird eine URL der Form https://drive.google.com/drive/folders/... erwartet.

Beim Hinzufügen werden vorhandene Dateien nur erfasst und nicht automatisch heruntergeladen. Mit **Alle vorhandenen importieren** startet der einmalige Bestandsimport für genau dieses Fach. Danach prüft SchulSync ungefähr jede Minute auf neue Dateien und überträgt diese automatisch. Ein Update hält ältere automatische Bestandswarteschlangen an, damit sie nicht ungefragt weiterlaufen. Bereits in Drive gespeicherte PDFs mit demselben Namen im jeweiligen Zielordner werden übersprungen, damit sie nicht doppelt abgelegt werden. PDF, PNG, JPEG, Word, Excel, PowerPoint und OpenDocument werden unterstützt; Office-Dateien und Bilder werden mit LibreOffice in PDF umgewandelt. Andere Dateitypen und Dateien über 40 MB werden im Protokoll als übersprungen bzw. Fehler angezeigt. Bereits in Drive gespeicherte PDFs bleiben erhalten, wenn eine Überwachung entfernt wird.

Der gewählte SharePoint-Ordner wird rekursiv einschließlich aller Unterordner durchsucht. Dateien aus Unterordnern werden in Google Drive in der passenden Ordnerstruktur unter dem gewählten Zielordner abgelegt. Der PDF-Name enthält den Namen des Fachs und der Quelldatei.

## Browserprofil, Datenschutz und Grenzen

Chromium verwendet ein separates Profil unter /config/schulsync-profile; dein vorhandenes Standardprofil bleibt liegen. Die Browser-Sitzung und ihre Cookies liegen dauerhaft im Browser-Konfigurationsvolume. Das SchulSync-Datenvolume enthält die Ordnerüberwachungen und das Protokoll. Die bisherige OAuth-Datei state.json wird nicht überschrieben; der neue Browsermodus verwendet browser-state.json. Alte OAuth-Überwachungen müssen einmalig als Ordnerverbindungen neu angelegt werden.

Der Browser-Remotezugang wird weiterhin durch den bestehenden Caddy-Block unter https://browseer.duckdns.org geschützt. Der interne CDP-Port wird nicht auf dem Host veröffentlicht und ist nur zwischen SchulSync und Chromium in einem isolierten Docker-Netz erreichbar. Das Downloadvolume ist ebenfalls nur an diese Container angeschlossen. Caddy erreicht SchulSync über einen separaten socat-Port-Proxy auf 127.0.0.1:3103; nur dieser Proxy veröffentlicht einen Host-Port, während SchulSync selbst in internen Docker-Netzen bleibt.

Die Teams-/Google-Webseiten können ihre Oberfläche ändern. Wenn SchulSync eine Datei- oder Upload-Schaltfläche nicht mehr erkennt, kann die Übertragung pausieren, bis die Automatisierung angepasst wird. Eine abgelaufene Sitzung oder MFA muss im Browser manuell erneuert werden. SchulSync umgeht keine Freigabe- oder Conditional-Access-Regeln. Prüfe vor dem Kopieren von Schuldateien in ein privates Drive die Vorgaben deiner Schule. OneNote-Seiten werden nicht synchronisiert.

## Serverkonfiguration

Die bestehende /root/schulsync/.env bleibt bestehen. Für den Browsermodus wird nur APP_PASSWORD benötigt; vorhandene OAuth-Variablen werden nicht mehr verwendet. Das vorhandene Passwort muss mindestens 14 Zeichen lang bleiben.

Die Dienste starten über das zentrale Compose-Projekt in /opt/schule-apps. Nach einem Update:

    cd /opt/schule-apps
    git pull --ff-only
    docker compose --env-file /root/privatraum/.env config --quiet
    docker compose --env-file /root/privatraum/.env up -d --build schulsync browser browser-cdp-bridge schulsync-port-proxy
    docker compose --env-file /root/privatraum/.env ps schulsync schulsync-port-proxy browser browser-cdp-bridge
    docker compose --env-file /root/privatraum/.env logs --tail=80 schulsync schulsync-port-proxy browser browser-cdp-bridge

Compose startet dabei auch den einmaligen Volume-Rechte-Dienst für schule_schulsync_downloads. Chromium muss mit PUID=1000 und PGID=1000 laufen, damit beide Container das gemeinsame Downloadvolume lesen und schreiben können. Wenn die Browser-UID/GID angepasst wurde, muss auch der Rechte-Dienst entsprechend angepasst werden.

Die SchulSync-Seite bleibt unter https://webgbt.duckdns.org/schulsync/; für den Browser-Login verwendest du https://browseer.duckdns.org.
