import React, { useCallback, useEffect, useMemo, useState } from 'react';

/**
 * DashboardView — simplified main screen.
 * Only what matters at a glance: balance, key statistics, open positions,
 * latest news signals, and how the system reacted (conductor verdicts).
 * Everything else lives in the dedicated tabs (Terminal, Strategies, …).
 */

interface DashboardViewProps {
  mode?: string;
  okxDemoTrading?: boolean;
}

const usd = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)} $`;
};

const num = (v: unknown): string => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('ru-RU') : '—';
};

const timeAgo = (ts: unknown): string => {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const diff = Math.max(0, Date.now() - n);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч назад`;
  return `${Math.floor(h / 24)} д назад`;
};

const pnlClass = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return 'text-slate-500';
  return n > 0 ? 'text-emerald-600' : 'text-rose-600';
};

const Card: React.FC<{ title: string; children: React.ReactNode; className?: string }> = ({
  title,
  children,
  className = '',
}) => (
  <section className={`bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 ${className}`}>
    <h3 className="text-[11px] font-bold uppercase tracking-[0.14em] text-slate-500 mb-3">{title}</h3>
    {children}
  </section>
);

export const DashboardView: React.FC<DashboardViewProps> = ({ okxDemoTrading }) => {
  const [botsState, setBotsState] = useState<any>(null);
  const [positions, setPositions] = useState<any[]>([]);
  const [channels, setChannels] = useState<any[]>([]);
  const [updatedAt, setUpdatedAt] = useState<number>(0);

  const fetchPositions = useCallback(async () => {
    try {
      const res = await fetch('/api/positions').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (res) {
        const list = res.okxExchangePositions || res.positions || res.activePositions || res.demoPositions || [];
        setPositions(Array.isArray(list) ? list : []);
        setUpdatedAt(Date.now());
      }
    } catch {
      /* keep last positions */
    }
  }, []);

  const fetchAll = useCallback(async () => {
    const [botsRes, newsRes] = await Promise.allSettled([
      fetch('/api/bots/state').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/news-sources').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (botsRes.status === 'fulfilled' && botsRes.value) setBotsState(botsRes.value);
    if (newsRes.status === 'fulfilled' && newsRes.value) {
      setChannels(Array.isArray(newsRes.value.channels) ? newsRes.value.channels : []);
    }
    void fetchPositions();
  }, [fetchPositions]);

  useEffect(() => {
    fetchAll();
    // Positions/prices refresh fast (light endpoint); the heavy bots/state
    // projection (~1.5s) only rides the slow 10s tick.
    const fast = setInterval(fetchPositions, 2500);
    const slow = setInterval(fetchAll, 10000);
    return () => {
      clearInterval(fast);
      clearInterval(slow);
    };
  }, [fetchAll, fetchPositions]);

  const stats = botsState?.stats || {};
  const journalSummary = botsState?.conductorJournal || {};
  const journalRecent: any[] = Array.isArray(botsState?.conductorJournalRecent)
    ? botsState.conductorJournalRecent
    : [];
  const universe = botsState?.hourlyUniverse || {};
  const maxSlots = Number(botsState?.maxOpenSlots) || 10;
  const policyLab = botsState?.conductorPolicyLab || null;
  const labRows: any[] = Array.isArray(policyLab?.rows) ? policyLab.rows : [];
  const labTrendRows: any[] = Array.isArray(policyLab?.trendRows) ? policyLab.trendRows : [];
  const labRatios: number[] = Array.isArray(policyLab?.ratios) ? policyLab.ratios : [];
  const labThresholds: number[] = Array.isArray(policyLab?.thresholds) ? policyLab.thresholds : [];
  const kronos = botsState?.kronos || null;
  const kronosLine = !kronos
    ? 'Kronos-прогноз: статус недоступен'
    : kronos.enabled === false
      ? 'Kronos-прогноз: выключен'
      : kronos.lastForecastAt
        ? `Kronos-прогноз: активен (${kronos.predLenBars} баров, ${kronos.samples} путей), последний — ${kronos.lastForecastSymbol} в ${new Date(kronos.lastForecastAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}${kronos.lastError ? `; последняя ошибка: ${kronos.lastError}` : ''}`
        : kronos.lastError
          ? `Kronos-прогноз: не готов — ${kronos.lastError}`
          : 'Kronos-прогноз: sidecar запущен, ждём первого прогноза';
  const positionsCount = positions.length;
  const marginSum = positions.reduce((s, p) => s + (Number(p.marginUsdt) || 0), 0);
  const uplSum = positions.reduce(
    (s, p) => s + (Number(p.uplUsdt ?? p.unrealizedPnl) || 0),
    0
  );

  const latestNews = useMemo(
    () =>
      [...channels]
        .filter((c) => c?.lastSignalText)
        .sort((a, b) => (Number(b.lastParsedAt) || 0) - (Number(a.lastParsedAt) || 0))
        .slice(0, 6),
    [channels]
  );

  const journalBySymbol = useMemo(() => {
    const m = new Map<string, any>();
    for (const e of journalRecent) {
      const base = String(e?.symbol || '').replace(/USDT$/, '');
      if (base && !m.has(base)) m.set(base, e);
    }
    return m;
  }, [journalRecent]);

  const reactionFor = (text: string): any | null => {
    const upper = String(text || '').toUpperCase();
    for (const [base, entry] of journalBySymbol) {
      if (upper.includes(base)) return entry;
    }
    return null;
  };

  return (
    <div className="max-w-[1200px] mx-auto px-3 sm:px-4 pt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <span className="font-bold text-slate-200">Главная</span>
        <span aria-hidden="true">·</span>
        <span>
          LIVE{okxDemoTrading ? ' · OKX DEMO' : ''} · обновлено {updatedAt ? timeAgo(updatedAt) : '—'}
        </span>
      </div>

      {/* Balance + key stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card title="Рабочий капитал">
          <div className="text-2xl font-extrabold text-slate-100">{num(stats.capitalUsdt)} $</div>
          <div className="text-xs mt-1 space-y-0.5">
            <div className={`font-mono ${pnlClass(stats.totalRealizedPnlUsdt)}`}>
              реализовано всего: {usd(stats.totalRealizedPnlUsdt)}
            </div>
            <div className={`font-mono ${pnlClass(stats.rolling24hPnlUsdt)}`}>
              за 24ч: {usd(stats.rolling24hPnlUsdt)}
            </div>
          </div>
        </Card>

        <Card title="Открытые позиции">
          <div className="text-2xl font-extrabold text-slate-100">
            {positionsCount} <span className="text-sm font-semibold text-slate-500">/ {maxSlots} слотов</span>
          </div>
          <div className="text-xs mt-1 space-y-0.5 font-mono">
            <div className="text-slate-500">маржа: {marginSum ? `${marginSum.toFixed(2)} $` : '—'}</div>
            <div className={pnlClass(uplSum)}>плавающий PnL: {usd(uplSum)}</div>
          </div>
        </Card>

        <Card title="Вердикты дирижёра">
          <div className="text-2xl font-extrabold text-slate-100">{num(journalSummary.total)}</div>
          <div className="text-xs mt-1 space-y-0.5 font-mono">
            <div className="text-slate-500">
              одобрено: {num(journalSummary.approves)} · отклонено: {num(journalSummary.rejects)}
            </div>
            <div className="text-slate-500">
              винрейт одобренных:{' '}
              {journalSummary.approveWinRatePct != null ? `${journalSummary.approveWinRatePct}%` : '—'}
            </div>
          </div>
        </Card>

        <Card title="Мониторинг монет">
          <div className="text-2xl font-extrabold text-slate-100">
            {Array.isArray(universe.symbols) ? universe.symbols.length : '—'}{' '}
            <span className="text-sm font-semibold text-slate-500">в часовом окне</span>
          </div>
          <div className="text-xs mt-1 font-mono text-slate-500">
            {Array.isArray(universe.symbols)
              ? `следующий набор через ${Math.max(0, Number(universe.minutesLeft) || 0)} мин`
              : '—'}
          </div>
        </Card>
      </div>

      <div className="grid lg:grid-cols-2 gap-4 items-start">
        {/* Open positions */}
        <Card title="Открытые позиции">
          {positionsCount === 0 ? (
            <p className="text-sm text-slate-500 py-4 text-center">Нет открытых позиций</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-800">
                    <th className="py-1.5 pr-2 font-bold">Символ</th>
                    <th className="py-1.5 pr-2 font-bold">Сторона</th>
                    <th className="py-1.5 pr-2 font-bold text-right">Вход</th>
                    <th className="py-1.5 pr-2 font-bold text-right">Марка</th>
                    <th className="py-1.5 font-bold text-right">PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p, i) => (
                    <tr key={`${p.symbol || p.instId || 'pos'}-${i}`} className="border-b border-slate-800/60 last:border-0">
                      <td className="py-2 pr-2 font-bold text-slate-100">
                        {p.symbol || p.instId}
                        <span className="ml-1.5 text-[10px] font-mono text-slate-500">
                          {p.leverage ? `${p.leverage}x` : ''}
                        </span>
                      </td>
                      <td className="py-2 pr-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            p.side === 'SHORT'
                              ? 'bg-rose-500/10 text-rose-600'
                              : 'bg-emerald-500/10 text-emerald-600'
                          }`}
                        >
                          {p.side || '—'}
                        </span>
                      </td>
                      <td className="py-2 pr-2 text-right font-mono text-slate-200">
                        {num(Number(p.avgPx || p.entryPrice)?.toFixed(2))}
                      </td>
                      <td className="py-2 pr-2 text-right font-mono text-slate-200">
                        {num(Number(p.markPx || p.currentPrice)?.toFixed(2))}
                      </td>
                      <td className={`py-2 text-right font-mono font-bold ${pnlClass(p.uplUsdt ?? p.unrealizedPnl)}`}>
                        {usd(p.uplUsdt ?? p.unrealizedPnl)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        {/* Latest news signals + matched conductor reaction */}
        <Card title="Последние новости и сигналы TG">
          {latestNews.length === 0 ? (
            <p className="text-sm text-slate-500 py-4 text-center">Пока нет сигналов</p>
          ) : (
            <ul className="space-y-3">
              {latestNews.map((c, i) => {
                const reaction = reactionFor(c.lastSignalText);
                return (
                  <li key={`${c.channelId || c.username || 'ch'}-${i}`} className="border-b border-slate-800/60 last:border-0 pb-3 last:pb-0">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-200 truncate">
                        {c.title || c.username}
                      </span>
                      <span className="text-slate-500 font-mono shrink-0">{timeAgo(c.lastParsedAt)}</span>
                    </div>
                    <p className="text-[13px] text-slate-300 leading-snug mt-1 line-clamp-3">
                      {String(c.lastSignalText).replace(/\s+/g, ' ').trim()}
                    </p>
                    {reaction && (
                      <div className="mt-1.5 text-[11px] font-mono">
                        <span
                          className={`px-1.5 py-0.5 rounded font-bold ${
                            reaction.decision === 'APPROVE'
                              ? 'bg-emerald-500/10 text-emerald-600'
                              : 'bg-rose-500/10 text-rose-600'
                          }`}
                        >
                          Дирижёр {reaction.decision === 'APPROVE' ? 'одобрил' : 'отклонил'} {reaction.symbol} {reaction.side || ''}
                        </span>
                        {reaction.outcome && (
                          <span className="text-slate-500 ml-1.5">исход: {reaction.outcome}</span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      {/* How the system reacted: latest conductor verdicts */}
      <Card title="Как отработала система — последние решения дирижёра">
        {journalRecent.length === 0 ? (
          <p className="text-sm text-slate-500 py-4 text-center">Журнал вердиктов пуст</p>
        ) : (
          <ul className="divide-y divide-slate-800/60">
            {journalRecent.slice(0, 8).map((e, i) => (
              <li key={`${e.id || 'v'}-${i}`} className="py-2.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                    e.decision === 'APPROVE'
                      ? 'bg-emerald-500/10 text-emerald-600'
                      : 'bg-rose-500/10 text-rose-600'
                  }`}
                >
                  {e.decision === 'APPROVE' ? 'ОДОБРЕНО' : 'ОТКЛОНЕНО'}
                </span>
                <span className="font-bold text-slate-100 text-sm">
                  {e.symbol} <span className="text-slate-500 font-semibold">{e.side || ''}</span>
                </span>
                <span className="text-xs text-slate-500 font-mono shrink-0">{timeAgo(e.ts)}</span>
                {e.outcome && (
                  <span className="text-[11px] font-mono text-slate-500">исход: {e.outcome}</span>
                )}
                <span className="w-full text-[13px] text-slate-300 leading-snug">
                  {String(e.reasonRu || '').slice(0, 220)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Paper policy lab: which (confidence gate × TP/SL ratio) would have won */}
      <Card title="Полигон политик — бумажный учёт вердиктов дирижёра">
        <p className="text-[11px] text-slate-500 mb-2">{kronosLine}</p>
        {labRows.length === 0 || labThresholds.length === 0 ? (
          <p className="text-sm text-slate-500 py-4 text-center">
            Данных пока нет — полигон заполняется с новых вердиктов
          </p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-800">
                    <th className="py-1.5 pr-2 font-bold">Порог</th>
                    {labRatios.map((r) => (
                      <th key={r} className="py-1.5 pr-2 font-bold text-right">
                        TP/SL {r}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {labThresholds.map((t) => (
                    <tr key={t} className="border-b border-slate-800/60 last:border-0">
                      <td className="py-1.5 pr-2 font-mono font-bold text-slate-200">
                        {Number(t).toFixed(2)}
                      </td>
                      {labRatios.map((r) => {
                        const row = labRows.find(
                          (x) => Number(x.threshold) === Number(t) && Number(x.tpSlRatio) === Number(r)
                        );
                        const n = Number(row?.trades) || 0;
                        return (
                          <td key={`${t}-${r}`} className="py-1.5 pr-2 text-right font-mono">
                            {n > 0 ? (
                              <span
                                className={
                                  Number(row?.expectancyPct) > 0 ? 'text-emerald-600' : 'text-rose-600'
                                }
                              >
                                {row.winRatePct}%{' '}
                                <span className="text-slate-500">
                                  ({row.tp}/{row.sl})
                                </span>
                              </span>
                            ) : (
                              <span className="text-slate-600">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-slate-500 mt-2">
              Формат ячейки: винрейт (TP/SL) по бумажным вердиктам на этом пороге уверенности;
              зелёный — положительное ожидание, розовый — отрицательное. Вердиктов с вариантами:{' '}
              {num(policyLab?.entriesWithVariants)}.
            </p>
            {labTrendRows.length > 0 && (
              <div className="overflow-x-auto mt-3">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-800">
                      <th className="py-1.5 pr-2 font-bold">Тренд</th>
                      {labRatios.map((r) => (
                        <th key={r} className="py-1.5 pr-2 font-bold text-right">
                          TP/SL {r}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(['aligned', 'counter'] as const).map((mode) => (
                      <tr key={mode} className="border-b border-slate-800/60 last:border-0">
                        <td className="py-1.5 pr-2 font-bold text-slate-200">
                          {mode === 'aligned' ? 'по тренду' : 'против тренда'}
                        </td>
                        {labRatios.map((r) => {
                          const row = labTrendRows.find(
                            (x) => x.mode === mode && Number(x.tpSlRatio) === Number(r)
                          );
                          const n = Number(row?.trades) || 0;
                          return (
                            <td key={`${mode}-${r}`} className="py-1.5 pr-2 text-right font-mono text-slate-300">
                              {n > 0 ? (
                                `${row.winRatePct}% (${row.tp}/${row.sl})`
                              ) : (
                                <span className="text-slate-600">—</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
};
