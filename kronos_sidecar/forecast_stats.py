"""Pure (torch-free) helpers for the Kronos sidecar: input validation and forecast statistics.

Kept separate from server.py so it can be unit-tested without PyTorch installed.
"""
import math

MIN_BARS = 64
MAX_BARS = 512
MAX_PRED_LEN = 64
MAX_SAMPLES = 8


def validate_bars(raw_bars, min_bars=MIN_BARS, max_bars=MAX_BARS):
    """Validate [[tsMs, open, high, low, close, volume], ...] and return the last `max_bars` rows.

    Raises ValueError on malformed input; never returns partial/garbage rows.
    """
    if not isinstance(raw_bars, (list, tuple)):
        raise ValueError('bars must be a list')
    cleaned = []
    for row in raw_bars:
        if not isinstance(row, (list, tuple)) or len(row) < 6:
            raise ValueError('bar must be [ts, open, high, low, close, volume]')
        try:
            ts, o, h, l, c, v = [float(x) for x in row[:6]]
        except (TypeError, ValueError):
            raise ValueError('bar has non-numeric fields')
        if not all(math.isfinite(x) for x in (ts, o, h, l, c, v)):
            raise ValueError('bar has non-finite fields')
        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
            raise ValueError('bar prices must be positive')
        if v < 0:
            raise ValueError('bar volume must be non-negative')
        cleaned.append((int(ts), o, h, l, c, v))
    if len(cleaned) < min_bars:
        raise ValueError('need at least %d bars, got %d' % (min_bars, len(cleaned)))
    cleaned.sort(key=lambda r: r[0])
    return cleaned[-max_bars:]


def summarize_forecast(symbol, last_close, sample_end_closes):
    """Turn per-sample predicted end closes into the sidecar response fields.

    direction: FLAT when |expected move| < 0.05% or when sampled paths disagree (40..60% up);
    otherwise UP when at least 60% of sampled paths end above last_close, DOWN when at most 40%.
    The conductor sees the raw numbers; direction is only a convenience label.
    """
    if not sample_end_closes:
        raise ValueError('no samples')
    if not (last_close > 0):
        raise ValueError('last_close must be positive')
    moves = [round((float(c) / last_close - 1.0) * 100.0, 4) for c in sample_end_closes]
    n = len(moves)
    ups = sum(1 for m in moves if m > 0)
    prob_up_pct = round(100.0 * ups / n, 1)
    expected_move_pct = round(sum(moves) / n, 4)
    if abs(expected_move_pct) < 0.05:
        direction = 'FLAT'
    elif prob_up_pct >= 60.0:
        direction = 'UP'
    elif prob_up_pct <= 40.0:
        direction = 'DOWN'
    else:
        direction = 'FLAT'
    return {
        'expected_move_pct': expected_move_pct,
        'prob_up_pct': prob_up_pct,
        'direction': direction,
        'sample_moves_pct': moves,
        'samples': n,
    }
