#!/usr/bin/env bash
# Creates .kronos-venv in the repo root and installs CPU-only PyTorch + Kronos dependencies.
# Idempotent; the trading server runs this automatically on first boot (ZIMA_KRONOS_AUTOSETUP=0 disables that).
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
VENV="$ROOT/.kronos-venv"
PY="${PYTHON:-python3}"

echo "[kronos-setup] $(date '+%Y-%m-%d %H:%M:%S') venv: $VENV (python: $PY)"

# A venv is usable only when its python and pip both work; a partial venv
# (left behind when ensurepip / python3-venv is missing) is recreated.
ensure_venv() {
  if [ -x "$VENV/bin/python" ] && "$VENV/bin/python" -m pip --version >/dev/null 2>&1; then
    return 0
  fi
  if [ -d "$VENV" ]; then
    echo "[kronos-setup] removing incomplete venv: $VENV"
    rm -rf "$VENV"
  fi
  if "$PY" -m venv "$VENV" && "$VENV/bin/python" -m pip --version >/dev/null 2>&1; then
    return 0
  fi
  # Debian/Ubuntu without python3-venv: the venv module works, ensurepip does not.
  echo "[kronos-setup] ensurepip unavailable; creating venv without pip and bootstrapping pip"
  rm -rf "$VENV"
  "$PY" -m venv --without-pip "$VENV" || return 1
  "$VENV/bin/python" - "$VENV/get-pip.py" <<'PY' || return 1
import sys, urllib.request
urllib.request.urlretrieve('https://bootstrap.pypa.io/get-pip.py', sys.argv[1])
PY
  "$VENV/bin/python" "$VENV/get-pip.py" --no-warn-script-location || return 1
  rm -f "$VENV/get-pip.py"
  "$VENV/bin/python" -m pip --version >/dev/null 2>&1
}

if ! ensure_venv; then
  echo "[kronos-setup] FAILED to create venv: install python3-venv (apt-get install -y python3-venv) and retry"
  exit 1
fi

# CPU-only torch wheel from the official PyTorch index.
if ! "$VENV/bin/python" -m pip install --no-input --index-url https://download.pytorch.org/whl/cpu torch; then
  echo "[kronos-setup] FAILED to install torch (network/PyPI unreachable?)"
  exit 1
fi

# Pins follow the Kronos reference repo (github.com/shiyu-coder/Kronos requirements.txt);
# pandas is ranged so newer Python versions use prebuilt wheels instead of compiling.
if ! "$VENV/bin/python" -m pip install --no-input \
  'einops==0.8.1' 'huggingface_hub==0.33.1' 'safetensors==0.6.2' 'pandas>=2.2,<3' 'numpy' 'tqdm==4.67.1'; then
  echo "[kronos-setup] FAILED to install Kronos dependencies"
  exit 1
fi

"$VENV/bin/python" - <<'PY'
import torch, einops, pandas, huggingface_hub, safetensors  # noqa: F401
print('[kronos-setup] venv ready: torch', torch.__version__, '| pandas', pandas.__version__)
PY
if [ $? -ne 0 ]; then
  echo "[kronos-setup] FAILED: imports check failed after install"
  exit 1
fi

# Readiness marker: server.ts launches the sidecar only when this file exists,
# so a partial venv (no pip/torch) never gets used.
touch "$VENV/.zima-kronos-ready"
