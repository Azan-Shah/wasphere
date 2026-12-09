# WaSphere Baileys 7.2.0 production overlay

This ZIP contains the complete WaSphere source tree at its root. Extract it into the **existing Compose project directory** so the files overlay your current source. Reuse the existing Compose project name and Compose file or override stack. Keep your production environment file, database, and WA Server session volume.

## Before the maintenance window

1. Save the current source or deployment configuration and record the running image IDs for `dashboard-api`, `wa-server` and `dashboard-ui`. Keep those images available for rollback.
2. Back up production PostgreSQL through your normal backup procedure and confirm you can restore it. Record the existing `eptw` session ID and its send and receive settings.
3. Extract the ZIP to the existing source root. Preview the effective configuration with `docker compose config --quiet` and build the three app images. If production uses `-p`, `-f`, multiple Compose files, or an alternate env file, add the same arguments to **every** Compose command below.

```sh
docker compose build dashboard-api wa-server dashboard-ui
```

## Apply in the window

1. Pause ePTW message jobs and other sends using `eptw`. Stop WA Server and back up its session directory from the stopped container to a protected backup location. The backup contains linked-device credentials.

   ```sh
   docker compose stop wa-server
   docker compose cp wa-server:/app/sessions /path/to/protected-backup/wa-sessions-before-7.2.0
   ```

2. Recreate the apps against the existing database and session volumes. Run these in order so each service is healthy before the next one starts. Use the existing production deployment controls if Portainer or another tool owns the stack.

   ```sh
   docker compose up -d --no-deps --wait dashboard-api
   docker compose up -d --no-deps --wait wa-server
   docker compose up -d --no-deps --wait dashboard-ui
   docker compose ps
   ```

3. Confirm the WA Server container is running the intended library.

   ```sh
   docker compose exec -T wa-server node -p 'require("@whiskeysockets/baileys/package.json").version'
   ```

4. Re-pair **only `eptw`** in the dashboard as planned. Use **Relink** when the session is offline and scan with the approved WhatsApp device. If it has already restored as connected and you need a fresh pairing, sign out that linked `eptw` device through WhatsApp or the existing session controls first. Relink reuses the saved session settings and the same session ID. Confirm them before resuming jobs.

## Acceptance and rollback

- Check that `eptw` reaches `connected` with a recent `lastSocketAckAt`. Send one controlled ePTW notification, verify delivery on the receiving phone, and confirm the Inbox receives the reply and updates its receipt.
- Check a media download or playback in the Inbox. At a safe point in the window, restart WA Server and verify that `eptw` reconnects and other existing sessions retain their expected state.
- If acceptance fails, keep jobs paused. Restore the prior app images and prior source/configuration with the same Compose project and volumes. Restore only the affected linked-session directory from the backup as needed while WA Server is stopped. A QR re-pair can invalidate old WhatsApp credentials, so have the approved device ready to re-pair again during rollback.

## Build verification

The frozen pnpm 9.0.0 install, all 50 WA Server tests, all 24 Dashboard API tests against PostgreSQL 16.16, and the Next.js production build passed on Node 20.20.2. Both backend production dependency trees started alongside the standalone dashboard. The smoke test verified installed Baileys 7.2.0, Signal key generation, image generation, authenticated attachments, byte ranges, and the existing inline-media API response. The container builds and live `eptw` pairing still need verification in the deployment environment. This overlay adds no PostgreSQL schema migration.
