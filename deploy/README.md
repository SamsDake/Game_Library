# VPS Deployment Notes

This template assumes the contents of `Game Library` are deployed to:

```text
/var/www/minigame-library
```

The public routes are:

- `/` -> `lobby/`
- `/hide-and-seek/` -> Hide and Seek Companion Express server on `127.0.0.1:3000`
- `/jetlag/` -> Jetlag Mobile static build
- `/jetlag-api/` and `/jetlag-ws` -> Jetlag Mobile server on `127.0.0.1:8080`
- `/deduction-board/` -> Deduction Board static build
- `/deduction-sync/` -> Deduction Board server on `127.0.0.1:3001`

Run `bash deploy/build-all.sh` on the VPS to build all three apps with the right base paths.
The first run downloads Hide and Seek Companion objective data for the United Kingdom and France.
Set `HIDE_AND_SEEK_POI_REGIONS` to a space-separated list of supported regions to change that selection.
Restart the Hide and Seek Companion service after updating the data so it reloads its index.

Use Node.js 22.12 or later: the sync servers load the shared code with `require()`. Deploy the Jetlag clients and sync servers together and reload
open clients after the update. Keep the shared code directory in the deployment.

To enable editing the Discord notification destination, set `JETLAG_WEBHOOK_ADMIN_KEY`
to a separate secret of at least 16 characters in the Jetlag Mobile service environment.
`DISCORD_WEBHOOK_URL` can supply the default destination. Rotate any previously committed
webhook or Web Push key that your deployment used. Devices using a replaced Web Push
key need to subscribe again.

After copying the systemd files to `/etc/systemd/system/`, update secrets such as
`ADMIN_PIN`, make sure `www-data` can write the app data/state directories, then run:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now hide-and-seek jetlag-mobile-server jetlag-deduction-server
sudo nginx -t
sudo systemctl reload nginx
```

Use Certbot or your existing TLS tooling to add HTTPS for the configured domain.
