// Core symbol whitelist shared by state loading and strategy selection.
// Extracted verbatim from server.ts.
export const INSTITUTIONAL_CRYPTO_WHITELIST = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT',
  'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'SUIUSDT',
  'NEARUSDT', 'LTCUSDT', 'BCHUSDT', 'DOTUSDT', 'UNIUSDT',
  'AAVEUSDT', 'APTUSDT', 'INJUSDT', 'ARBUSDT', 'OPUSDT',
  'TONUSDT', 'XAUUSDT',
];
export const INSTITUTIONAL_WHITELIST_SET = new Set(INSTITUTIONAL_CRYPTO_WHITELIST);
