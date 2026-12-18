#!/usr/bin/env bash
# Creates .kronos-venv in the repo root and installs CPU-only PyTorch + Kronos dependencies.
# Idempotent; the trading server runs this automatically on first boot (ZIMA_KRONOS_AUTOSETUP=0 disables that).
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
VENV="$ROOT/.kronos-venv"
PY="${PYTHON:-python3}"

echo "[kronos-setup] $(date '+%Y-%m-%d %H:%M:%S') venv: $VENV (python: $PY)"

if [ ! -x "$VENV/bin/python" ]; then
  if ! "$PY" -m venv "$VENV"; then
    echo "[kronos-setup] FAILED to create venv: install python3-venv (apt-get install -y python3-venv) and retry"
    exit 1
  fi
fi

"$VENV/bin/python" -m pip --version >/dev/null 2>&1 || {
  echo "[kronos-setup] FAILED: pip missing in venv (install python3-venv / ensurepip) and retry"
  exit 1
}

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
