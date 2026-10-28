# Camera contract

The app's camera-folder path is file-based. A camera or adapter must write local JPEG files into the configured timelapse directory.

The camera contract is independent of the sensor controller. Moving from the verified Pi sensor
hub to a [proposed controller alternative](controller-alternatives.md) does not change these file
requirements.

For Docker installs, the camera writes to `TIMELAPSE_HOST_DIR` on the host. Docker Compose mounts that folder to the app's runtime `TIMELAPSE_DIR` inside the container. Keep the two settings explicit; the app does not scan old repository folders or private media roots that are not configured. Bare Node/dev runs default to `./data/timelapse` under the repo unless `TIMELAPSE_DIR` is set.

## Required folder shape

```text
TIMELAPSE_DIR/YYYY/MM/DD/*.jpg
```

Examples:

```text
/data/timelapse/2026/07/05/canopy_20260705123000.jpg
```

If your camera uploads somewhere else, set `TIMELAPSE_HOST_DIR` to that host folder and leave `TIMELAPSE_DIR` pointed at the matching container mount, usually `/data/timelapse`.

## Current app behavior

- `.jpg` is the supported extension for camera frames.
- Some recursive photo/timelapse paths may see `.jpeg`, but keep `.jpg` for consistent behavior.
- Time-of-day filtered timelapse renders need a `YYYYMMDDHHMMSS` token in filenames.
- Latest-image selection relies on filesystem `mtime`, not EXIF.
- Phone/manual upload EXIF handling is a separate path and does not satisfy the camera-folder contract.
- Multi-camera installs use `camera_prefix`; camera ownership matching is case-insensitive.
- A single camera-capable terrarium may omit `camera_prefix` for compatibility; it owns only
  valid timestamp-contract camera frames. Before enabling a second camera-capable terrarium,
  configure a unique `camera_prefix` for every camera. The app rejects ambiguous ownership and
  reports `CAMERA_PREFIX_REQUIRED` rather than assigning frames to a default terrarium.
- Prefix-less compatibility never claims files owned by a configured prefix. Malformed names,
  keeper uploads (`uploaded_*`), and files without a valid trailing timestamp remain excluded.

## Tested path

The repository's reference setup uses Reolink PoE snapshots in the watched folder. Reolink documents FTP and explicit FTPS on supported models, not SFTP. Verify the exact model and firmware before selecting a transport; the guided-ingestion project's [research and pending hardware bench](../projects/project-silly-eye.md#official-reolink-constraint) do not establish physical FTPS qualification. Other cameras are compatible-with-caveats if they can produce local `.jpg` frames in the required date-folder tree with meaningful mtimes.

Unsupported/risky cameras:

- cloud-only cameras with no local export.
- proprietary-container-only cameras.
- non-JPEG-only cameras unless an adapter writes `.jpg`.
- cameras that cannot produce stable filename prefixes for multi-camera separation.

## Network note

Large media transfers can stall on some private overlay networks with a 1500 MTU. The default Docker Compose network keeps MTU `1280`; do not remove that setting unless you have tested your network path.

## Live view (Project Iris)

A keeper-facing **live** camera view is an optional addition on top of the file-based contract above;
it does not change ingestion, timelapse, or timeline records. Live view talks to the camera directly
from the server over a pinned HTTPS connection and falls back to the last saved snapshot when the
camera is unavailable. The UI, security, and configuration contract is
[`docs/features/live-camera.md`](../features/live-camera.md); the project is
[`docs/projects/project-iris.md`](../projects/project-iris.md).
