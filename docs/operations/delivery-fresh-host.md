# Prepare a fresh Linux delivery host

Use this path for the local commit and merge gate on **Ubuntu 26.04 LTS, x86-64, glibc**. The gate
uses Node 22.22.1 and standard, GIL-enabled CPython 3.14. Start with the Ubuntu `main` and `universe`
package components enabled and SSD space for the checkout, downloaded tools and private snapshots.
Keep `/var/tmp` on SSD storage too for the gate's nested snapshot tests. Use
`findmnt --target /var/tmp` and `lsblk -o NAME,ROTA` to check its backing device.
Leave room in RAM for parallel gate jobs. The concurrent report test needs at least 4.5 GiB
of available memory for two worker reservations while the rest of the gate is running.
Use the [application installation guide](../install.md) to run Gaia itself.

## 1. Install host packages

The `sudo` commands in this step register Docker's signed apt repository and install system tools.
Run subsequent steps as the account that will commit and push. These Ubuntu packages supply the
trusted system tools, Chromium libraries and fonts, FFmpeg for media tests, and the ACL utilities
used by migration tests. The pinned NumPy release builds from source on CPython 3.14 and needs the
compiler, headers, and `pkg-config`. A synthetic corpus test also uses Ubuntu's system Pillow
package through `/usr/bin/python3`. Ubuntu's Node and npm launch setup and support test subprocesses
that use the system path.

```sh
sudo apt-get update
sudo apt-get install --no-install-recommends \
  acl binutils bubblewrap build-essential ca-certificates curl ffmpeg git gh nodejs npm pkg-config \
  python3 python3-pil python3.14-dev python3.14-venv shellcheck tar xz-utils \
  fontconfig fonts-dejavu-core fonts-liberation fonts-noto-color-emoji fonts-noto-core \
  libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 \
  libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 \
  libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
  libxkbcommon0 libxrandr2
```

Follow Docker's [apt repository setup](https://docs.docker.com/engine/install/ubuntu/#install-using-the-apt-repository)
through **Set up Docker's `apt` repository**. Then install just the CLI package. This supplies the
root-owned regular `/usr/bin/docker` executable.

```sh
sudo apt-get install --no-install-recommends docker-ce-cli
```

Install the verified [Compose v2.24.0 release](https://github.com/docker/compose/releases/tag/v2.24.0)
as a root-owned system-wide plugin for delivery validation. This version renders the repository's
default port binding, which specifies an empty `host_ip`. The gate renders configuration with an
isolated home and requires no daemon, Docker group membership, registry access, or container.

```sh
(
  set -eu
  compose_dir=$(mktemp -d)
  trap 'rm -rf -- "$compose_dir"' EXIT
  cd "$compose_dir"
  curl -fLsS -o docker-compose-linux-x86_64 \
    https://github.com/docker/compose/releases/download/v2.24.0/docker-compose-linux-x86_64
  printf '%s  %s\n' \
    43fb39c0bc24ac796123935032eddcfb57a7acd9216badeb10714c986ea1e090 \
    docker-compose-linux-x86_64 | sha256sum --check
  sudo install -d -m 0755 /usr/local/lib/docker/cli-plugins
  sudo install -o root -g root -m 0755 docker-compose-linux-x86_64 \
    /usr/local/lib/docker/cli-plugins/docker-compose
)
```

## 2. Create a safe checkout and scratch directory

Choose a canonical local path whose directories are owned by your account or root and lack group or
other write access. Use a separate disk-backed scratch directory on an SSD that Linux reports as
nonrotational. The example puts both under the home directory. Set `scratch` to the absolute path
of a separate SSD directory if the home directory is on a different filesystem.
Replace `YOUR_REPOSITORY_URL` with the clone URL of the repository you can access.

```sh
umask 022
work="$HOME/gaia-dev"
downloads="$work/downloads"
scratch="$work/scratch"
install -d -m 0700 "$work" "$downloads" "$scratch"
git clone YOUR_REPOSITORY_URL "$work/gaia"
cd "$work/gaia"
git config --local user.name 'Your Name'
git config --local user.email 'your-git-email@example.com'
```

Use your repository credentials for the clone if access is restricted and replace the example
identity with your Git commit identity. Keep scratch outside the checkout and toolset, with no
`node_modules` in its ancestry. If a permission check fails, use `namei -l "$PWD"` and
`namei -l "$(git rev-parse --absolute-git-dir)"` to locate the offending component. Prefer a private
checkout location when a parent intentionally permits group writes.

## 3. Download and verify the private toolset inputs

Download the [Node 22.22.1 archive](https://nodejs.org/en/blog/release/v22.22.1) and the
[Hadolint 2.15.1 Linux binary](https://github.com/hadolint/hadolint/releases/tag/v2.15.1)
for the private toolset. Check the published SHA-256 values before passing the files to setup.

```sh
(
  set -eu
  cd "$downloads"
  curl -fLsS -o node-v22.22.1-linux-x64.tar.xz \
    https://nodejs.org/dist/v22.22.1/node-v22.22.1-linux-x64.tar.xz
  printf '%s  %s\n' \
    9a6bc82f9b491279147219f6a18add1e18424dce90d41d2a5fcd69d4924ba3aa \
    node-v22.22.1-linux-x64.tar.xz | sha256sum --check
  curl -fLsS -o hadolint-linux-x86_64 \
    https://github.com/hadolint/hadolint/releases/download/v2.15.1/hadolint-linux-x86_64
  printf '%s  %s\n' \
    c7187db94eeeeca956519a6af171adc31453941a1e777961f6e680f697c8c507 \
    hadolint-linux-x86_64 | sha256sum --check
  chmod 0700 hadolint-linux-x86_64
)
```

After both checks pass, inspect the host prerequisites from the checkout.

```sh
node scripts/delivery.js doctor --scratch-parent "$scratch"
```

On a fresh checkout, the read-only doctor exits 1 with three expected blockers. The private
Hadolint and toolset are still absent, and Git has yet to enable the generated hooks. Resolve any
other blocked check before setup. For the hook check, `HOOK_DISABLED` is expected when
`core.hooksPath` is unset. If `HUSKY=0`, a user Husky initializer or an existing custom hook path
disables readiness, review that configuration first. The resource check may be `conditional` when
quota information is unavailable. Check any applicable user or project quotas before proceeding.

## 4. Prepare the private toolset and hooks

Setup verifies the Node archive again and installs the lockfile dependencies and pinned browser
into the worktree's private toolset. Allow it to finish before preparing hooks. If a trusted system
Hadolint is already present, omit `--hadolint` and its download.

```sh
TMPDIR="$scratch" node scripts/delivery.js setup \
  --node-distribution "$downloads/node-v22.22.1-linux-x64.tar.xz" \
  --hadolint "$downloads/hadolint-linux-x86_64"
node scripts/delivery.js checkout prepare
node scripts/delivery.js doctor --scratch-parent "$scratch"
```

The final doctor should exit 0 with `success: true` and `readOnly: true`. Check that `hooks`,
`toolset`, `prerequisite:docker` and `prerequisite:compose` are `ready`. For a failed or interrupted
setup, use the [toolset recovery and retirement guidance](../agent/validation-evidence.md#explicit-retirement-and-re-preparation).

## 5. Run the full gate

From the checkout, stage any intended changes before validating. The full gate uses the prepared
private dependencies and runs with the ordinary validation umask.

```sh
(umask 022; npm run ci:all -- --scratch-parent "$scratch")
```

Wait for a successful exit and the exact-candidate receipt. Before Git operations, export
`TMPDIR="$scratch"` so the push hook can reuse the scratch location. Continue with the
[source handoff](delivery.md#source-handoff) for review and merge.
