#!/bin/bash
# Run on the Pi from a trusted terrarium-tracker checkout. Preflight is the default.
set -eu
script_path="$(readlink -f "${BASH_SOURCE[0]}")"
repo_dir="${TERRARIUM_REPO_DIR:-$(dirname "$script_path")}"
exec /usr/bin/python3 -I "$repo_dir/sensors/pi_install.py" "$@"
