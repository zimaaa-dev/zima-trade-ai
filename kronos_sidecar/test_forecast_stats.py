import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import forecast_stats as fs  # noqa: E402


def make_bars(n=100, start_ms=1_700_000_000_000, step_ms=900_000):
    return [[start_ms + i * step_ms, 100.0 + i, 101.0 + i, 99.0 + i, 100.5 + i, 10.0] for i in range(n)]


class ValidateBarsTest(unittest.TestCase):
    def test_keeps_last_max_bars_sorted(self):
        bars = make_bars(600)
        out = fs.validate_bars(bars)
        self.assertEqual(len(out), fs.MAX_BARS)
        self.assertEqual(out[-1][0], bars[-1][0])

    def test_unsorted_input_is_sorted_by_ts(self):
        bars = make_bars(80)
        out = fs.validate_bars(list(reversed(bars)))
        self.assertEqual(out[0][0], bars[0][0])

    def test_rejects_too_few_bars(self):
        with self.assertRaises(ValueError):
            fs.validate_bars(make_bars(10))

    def test_rejects_bad_shapes_and_values(self):
        good = make_bars(80)
        for bad in (
            'not-a-list',
            [None] * 80,
            [['a', 1, 2, 3, 4, 5]] * 80,
            [[1, -1, 2, 0.5, 1, 1]] * 80,
            [[1, 1, 2, 0.5, 1, -5]] * 80,
            [[1, 1, 2, 0.5, float('nan'), 5]] * 80,
            [[1, 1, 2, 0.5]] * 80,
            None,
        ):
            with self.assertRaises(ValueError):
                fs.validate_bars(bad)


class SummarizeForecastTest(unittest.TestCase):
    def test_up_majority(self):
        r = fs.summarize_forecast('BTCUSDT', 100.0, [101.0, 102.0, 100.5])
        self.assertEqual(r['samples'], 3)
        self.assertEqual(r['prob_up_pct'], 100.0)
        self.assertEqual(r['direction'], 'UP')
        self.assertAlmostEqual(r['expected_move_pct'], 1.1667, places=3)

    def test_down_and_flat(self):
        self.assertEqual(fs.summarize_forecast('X', 100.0, [99.0, 98.0, 99.5])['direction'], 'DOWN')
        # Disagreeing paths (50/50 up) with zero mean move -> FLAT.
        self.assertEqual(fs.summarize_forecast('X', 100.0, [101.0, 99.0])['direction'], 'FLAT')
        # All paths up but expected move is negligible (<0.05%) -> FLAT.
        self.assertEqual(fs.summarize_forecast('X', 100.0, [100.02, 100.03, 100.01])['direction'], 'FLAT')

    def test_rejects_empty_or_bad_price(self):
        with self.assertRaises(ValueError):
            fs.summarize_forecast('X', 100.0, [])
        with self.assertRaises(ValueError):
            fs.summarize_forecast('X', 0.0, [101.0])

    def test_zero_last_close_move_is_not_up(self):
        r = fs.summarize_forecast('X', 100.0, [100.0, 100.0, 100.0])
        self.assertEqual(r['prob_up_pct'], 0.0)
        self.assertEqual(r['direction'], 'FLAT')


if __name__ == '__main__':
    unittest.main()
