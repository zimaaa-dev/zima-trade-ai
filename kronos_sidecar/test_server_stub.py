import os
import sys
import unittest

os.environ['KRONOS_STUB'] = '1'
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # noqa: E402


def make_bars(n=100, last=100.0):
    start = 1_700_000_000_000
    rows = []
    for i in range(n):
        px = last * (1.0 + (i - n) * 0.0001)
        rows.append([start + i * 900_000, px, px * 1.001, px * 0.999, px, 1000.0])
    rows[-1][4] = last
    return rows


class SidecarHandlerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.load_model()
        assert server.STATE['ready']

    def test_forecast_returns_summary(self):
        r = server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars(), 'pred_len': 4, 'samples': 3})
        self.assertTrue(r['ok'])
        self.assertEqual(r['symbol'], 'BTCUSDT')
        self.assertEqual(r['pred_len'], 4)
        self.assertEqual(r['samples'], 3)
        self.assertEqual(len(r['sample_moves_pct']), 3)
        self.assertIn(r['direction'], ('UP', 'DOWN', 'FLAT'))
        self.assertGreater(r['last_close'], 0)
        self.assertIsInstance(r['latency_ms'], int)

    def test_defaults_pred_len_and_samples(self):
        r = server.handle_forecast({'symbol': 'ETHUSDT', 'bars': make_bars()})
        self.assertEqual(r['pred_len'], 8)
        self.assertEqual(r['samples'], 3)

    def test_rejects_bad_input(self):
        with self.assertRaises(ValueError):
            server.handle_forecast('not a dict')
        with self.assertRaises(ValueError):
            server.handle_forecast({'symbol': '', 'bars': make_bars()})
        with self.assertRaises(ValueError):
            server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars(10)})
        with self.assertRaises(ValueError):
            server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars(), 'pred_len': 0})
        with self.assertRaises(ValueError):
            server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars(), 'samples': 99})
        with self.assertRaises(ValueError):
            server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars(), 'temperature': 50})

    def test_not_ready_raises_runtime_error(self):
        prev = server.STATE['ready']
        server.STATE['ready'] = False
        try:
            with self.assertRaises(RuntimeError):
                server.handle_forecast({'symbol': 'BTCUSDT', 'bars': make_bars()})
        finally:
            server.STATE['ready'] = prev


if __name__ == '__main__':
    unittest.main()
