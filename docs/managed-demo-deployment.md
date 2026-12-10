# Managed demo deployment readiness

Project Arcadia prepares an invite-only demo deployment on a managed host or PaaS. It is explicitly
**not** a self-hosted/VPS path.

## Launch posture

Start with an invite-only managed demo instance. Move to broader public access only after demo isolation, auth, reset behavior, and support flows are rehearsed.

## Required deployment properties

- HTTPS terminates before the app.
- `LOCAL_AUTH_COOKIE_SECURE=1` for HTTPS deployments.
- Separate deployment from the real homelab app.
- Separate persistent mounts for empty real `NOTES_DIR` and synthetic `DEMO_NOTES_DIR`.
- No unredacted private photos, real observations, real sensor history, real auth database, `.env`, AI credentials, or setup tokens from the homelab deployment.
- Demo routes use deterministic fixtures and no live Pi/camera/AI calls.
- A reset/provision path exists for the demo workspace.
- Logs/support bundles are redacted before sharing.

## Candidate managed hosts to compare

| Host | Why consider it | Watch-outs |
| --- | --- | --- |
| Fly.io | Good Docker support, global regions, volumes possible. | Volume lifecycle and cold-start behavior need rehearsal. |
| Render | Simple Docker web services, managed HTTPS. | Persistent disk pricing/availability and sleep behavior. |
| Railway | Fast iteration and simple deploys. | Cost controls and persistent storage semantics. |
| DigitalOcean App Platform | Familiar managed container hosting. | Persistent storage/volume details may push toward Managed Droplet instead. |

## Demo data strategy

Preferred v1 managed-demo mode:

1. Keep `NOTES_DIR` mounted but empty so Local Auth state remains deployment-local.
2. Mount `DEMO_NOTES_DIR` separately for bounded per-session Arcadia workspaces.
3. Provision/reset Arcadia through authenticated `/api/demo/*` lifecycle routes.
4. Read and mutate Arcadia through the normal terrarium-scoped APIs.
5. Delete the current workspace on logout and sweep workspaces after 24 idle hours.

The default Compose contract maps `./data/notes` to `/data/notes` and
`./data/demo-notes` to `/data/demo-notes`. A managed host may use separate persistent volumes or
ephemeral storage, but the two paths must never overlap.

## No-real-data preflight

Before any managed demo deployment:

- `DEMO_NOTES_DIR` is not inside or equal to `NOTES_DIR`.
- `NOTES_DIR` contains only deployment-local auth state and an empty real terrarium registry.
- `DEMO_NOTES_DIR` is a distinct writable mount with enough space for the enforced 100 MB
  per-workspace cap.
- `.env` has no homelab `PI_API_URL`, AI credentials, SMTP credentials, or real backup path.
- Authenticated `/api/demo/status` reports provisioned state after activation.
- `/api/demo/fixtures` provenance reports `contains_unredacted_private_photos: false` and no real animal records, live Pi, or live AI data (committed demo media is owner-authorized and metadata-stripped).
- `/api/terrariums` overlays only the current session's `demo-arcadia` registry record.
- Normal report, observation, trend, resident, and caretaker-note APIs use the session workspace.
- Sensor scanning, Oracle/provider setup, backup/restore, and registry mutation are unavailable
  without contacting live control planes.
- The committed demo timelapse resolves from the current session and no outbound request is made.

## Managed demo smoke test

1. Open hosted URL over HTTPS.
2. Complete Local Auth setup with deployment-local setup token.
3. Provision demo workspace.
4. Confirm demo ribbon appears.
5. Confirm populated Reports, Timeline, Trends, and Residents & Care load through normal APIs.
6. Add a caretaker note, reset Arcadia, and confirm the mutation is removed.
7. Exit Arcadia and confirm only that session workspace is deleted.

## Out of scope

- Self-hosted public deployment.
- Public demo without Local Auth or an equivalent gate.
- Live Pi/camera/AI integration in demo mode.
- Real animal records or unredacted private photos in demo.
