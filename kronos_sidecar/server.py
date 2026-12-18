#!/usr/bin/env python3
"""Kronos forecast sidecar for zima-trade-ai.

Local HTTP service (127.0.0.1 by default) that loads the Kronos K-line foundation model
(https://github.com/shiyu-coder/Kronos, MIT) and answers one question for the trading server:
what does the model expect the next `pred_len` candles to do?

Endpoints:
  GET  /health   -> {"ok": true, "ready": bool, "model": ..., "device": ..., "error": ...}
  POST /forecast -> {"symbol", "bars": [[tsMs, o, h, l, c, v], ...], "pred_len"?, "samples"?, "temperature"?}

The service never decides trades; it only returns a probabilistic forecast (expected move in %
over the horizon and the share of sampled paths that end above the last close).
"""
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import forecast_stats as fs  # noqa: E402

HOST = os.environ.get('KRONOS_HOST', '127.0.0.1')
PORT = int(os.environ.get('KRONOS_PORT', '8765'))
MODEL_NAME = os.environ.get('KRONOS_MODEL', 'NeoQuasar/Kronos-small')
TOKENIZER_NAME = os.environ.get('KRONOS_TOKENIZER', 'NeoQuasar/Kronos-Tokenizer-base')
CACHE_DIR = os.environ.get('KRONOS_CACHE_DIR') or None
MAX_CONTEXT = int(os.environ.get('KRONOS_MAX_CONTEXT', '512'))
THREADS = int(os.environ.get('KRONOS_THREADS', '2'))
STUB = os.environ.get('KRONOS_STUB', '0') == '1'
MAX_BODY_BYTES = 2 * 1024 * 1024

STATE = {
    'ready': False,
    'error': None,
    'model': MODEL_NAME,
    'tokenizer': TOKENIZER_NAME,
    'device': None,
    'load_ms': None,
    'stub': STUB,
    'predictor': None,
    'torch': None,
    'lock': threading.Lock(),
}


def log(msg):
    sys.stderr.write('[kronos-sidecar] %s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg))
    sys.stderr.flush()


def load_model():
    """Load tokenizer + model + predictor. Runs in a background thread; failures land in STATE['error']."""
    started = time.time()
    try:
        if STUB:
            STATE['device'] = 'stub'
            STATE['ready'] = True
            STATE['load_ms'] = 0
            log('STUB mode: model loading skipped (deterministic fake forecasts)')
            return
        import torch  # noqa: F401
        from kronos import KronosTokenizer, Kronos, KronosPredictor

        torch.set_num_threads(max(1, THREADS))
        kwargs = {'cache_dir': CACHE_DIR} if CACHE_DIR else {}
        tokenizer = KronosTokenizer.from_pretrained(TOKENIZER_NAME, **kwargs)
        model = Kronos.from_pretrained(MODEL_NAME, **kwargs)
        device = 'cuda:0' if torch.cuda.is_available() else 'cpu'
        predictor = KronosPredictor(model, tokenizer, device=device, max_context=MAX_CONTEXT)
        STATE['predictor'] = predictor
        STATE['torch'] = torch
        STATE['device'] = device
        STATE['ready'] = True
        STATE['load_ms'] = int((time.time() - started) * 1000)
        log('model loaded: %s (tokenizer %s) on %s in %d ms' % (MODEL_NAME, TOKENIZER_NAME, device, STATE['load_ms']))
    except Exception as exc:  # noqa: BLE001
        STATE['error'] = '%s: %s' % (type(exc).__name__, exc)
        log('model load failed: ' + STATE['error'])


def _stub_end_closes(symbol, last_close, samples):
    # Deterministic per-symbol drift so wiring tests are repeatable.
    bias = (sum(ord(ch) for ch in symbol) % 11 - 5) / 10000.0
    return [last_close * (1.0 + bias * (1 + i * 0.1)) for i in range(samples)]


def run_forecast(bars, symbol, pred_len, samples, temperature, top_p):
    """bars: validated [(ts, o, h, l, c, v), ...]; returns per-sample predicted end closes."""
    last_close = float(bars[-1][4])
    if STUB:
        return _stub_end_closes(symbol, last_close, samples)
    import numpy as np
    import pandas as pd

    df = pd.DataFrame(
        [[b[1], b[2], b[3], b[4], b[5]] for b in bars],
        columns=['open', 'high', 'low', 'close', 'volume'],
    )
    # KronosPredictor expects pandas Series (it reads timestamps via `.dt`).
    ts = pd.Series(pd.to_datetime([b[0] for b in bars], unit='ms'))
    step_ms = int(np.median(np.diff([b[0] for b in bars])))
    if step_ms <= 0:
        step_ms = 15 * 60 * 1000
    last_ts_ms = int(bars[-1][0])
    future_ts = pd.Series(pd.to_datetime([last_ts_ms + step_ms * (i + 1) for i in range(pred_len)], unit='ms'))
    predictor = STATE['predictor']
    end_closes = []
    for _ in range(samples):
        pred_df = predictor.predict(
            df=df,
            x_timestamp=ts,
            y_timestamp=future_ts,
            pred_len=pred_len,
            T=temperature,
            top_k=0,
            top_p=top_p,
            sample_count=1,
            verbose=False,
        )
        end_closes.append(float(pred_df['close'].iloc[-1]))
    return end_closes


def handle_forecast(request):
    if not STATE['ready']:
        raise RuntimeError('model is not ready yet' + (': ' + STATE['error'] if STATE['error'] else ''))
    if not isinstance(request, dict):
        raise ValueError('body must be a JSON object')
    symbol = str(request.get('symbol') or '').strip().upper()
    if not symbol or len(symbol) > 32:
        raise ValueError('symbol is required')
    bars = fs.validate_bars(request.get('bars'))
    pred_len = int(request.get('pred_len', 8))
    samples = int(request.get('samples', 3))
    if not (1 <= pred_len <= fs.MAX_PRED_LEN):
        raise ValueError('pred_len must be 1..%d' % fs.MAX_PRED_LEN)
    if not (1 <= samples <= fs.MAX_SAMPLES):
        raise ValueError('samples must be 1..%d' % fs.MAX_SAMPLES)
    temperature = float(request.get('temperature', 1.0))
    top_p = float(request.get('top_p', 0.9))
    if not (0.05 <= temperature <= 3.0) or not (0.05 <= top_p <= 1.0):
        raise ValueError('temperature/top_p out of range')
    last_close = float(bars[-1][4])
    started = time.time()
    with STATE['lock']:
        end_closes = run_forecast(bars, symbol, pred_len, samples, temperature, top_p)
    summary = fs.summarize_forecast(symbol, last_close, end_closes)
    out = {
        'ok': True,
        'symbol': symbol,
        'model': MODEL_NAME,
        'device': STATE['device'],
        'bars': len(bars),
        'pred_len': pred_len,
        'last_close': last_close,
        'predicted_close': round(sum(end_closes) / len(end_closes), 8),
        'latency_ms': int((time.time() - started) * 1000),
    }
    out.update(summary)
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = 'KronosSidecar/1.0'

    def log_message(self, fmt, *args):  # silence default per-request stderr logging
        return

    def _send(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split('?')[0] != '/health':
            self._send(404, {'ok': False, 'error': 'not found'})
            return
        err = STATE['error']
        self._send(
            200,
            {
                'ok': err is None,
                'ready': bool(STATE['ready']),
                'model': STATE['model'],
                'tokenizer': STATE['tokenizer'],
                'device': STATE['device'],
                'load_ms': STATE['load_ms'],
                'stub': STUB,
                'error': err,
            },
        )

    def do_POST(self):
        if self.path.split('?')[0] != '/forecast':
            self._send(404, {'ok': False, 'error': 'not found'})
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 4 or length > MAX_BODY_BYTES:
                raise ValueError('invalid body length')
            raw = self.rfile.read(length)
            request = json.loads(raw.decode('utf-8'))
            result = handle_forecast(request)
            self._send(200, result)
        except ValueError as exc:
            self._send(400, {'ok': False, 'error': str(exc)})
        except RuntimeError as exc:
            self._send(503, {'ok': False, 'error': str(exc)})
        except Exception as exc:  # noqa: BLE001
            log('forecast error: %s: %s' % (type(exc).__name__, exc))
            self._send(500, {'ok': False, 'error': '%s: %s' % (type(exc).__name__, exc)})


def main():
    threading.Thread(target=load_model, name='kronos-loader', daemon=True).start()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    httpd.daemon_threads = True
    log('listening on http://%s:%d (model=%s, stub=%s)' % (HOST, PORT, MODEL_NAME, STUB))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == '__main__':
    main()
