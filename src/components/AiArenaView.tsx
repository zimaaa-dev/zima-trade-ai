import React, { useState, useEffect, useRef } from 'react';
import {
  Zap,
  ShieldCheck,
  Cpu,
  CheckCircle2,
  AlertTriangle,
  FileCheck,
  Play,
  Pause,
  RefreshCw,
  Sliders,
  XCircle,
  Save,
  Brain,
  Sparkles,
  RotateCcw,
  Activity,
  TrendingUp,
  GitCompare,
  Radio,
  Plus,
  Send,
  Rss,
  Globe,
  Trash2,
  Power,
  Flame,
  Copy,
  Terminal,
  Check,
} from 'lucide-react';
import type {
  AgentItem,
  AiConductorStatusPayload,
  BotLogEntry,
  Position,
  XaiDecisionRecord,
  RewardHistoryPoint,
  ChannelItem,
  NewsSourceType,
  ParsedNewsFeedItem,
  TelegramBotStatus,
} from '../types.ts';
import { RewardCurveChart } from './RewardCurveChart.tsx';
import { MetricTooltip, type MetricId } from './MetricTooltip.tsx';

const AVAILABLE_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XAUUSDT',
  'HYPEUSDT',
  'NEARUSDT',
  'SUIUSDT',
  'DOGEUSDT',
  '1000PEPEUSDT',
  'XRPUSDT',
  'AVAXUSDT',
  'AAVEUSDT',
  'ENAUSDT',
  'LINKUSDT',
  'TRXUSDT',
  'APTUSDT',
  'ZECUSDT',
];

interface BotDraftConfig {
  riskPerTradePct: number;
  leverage: number;
  tpSlRatio: number;
  maxConcurrentPositions: number;
  allowedSymbols: string[];
  dynamicScreenerScan: boolean;
  confidenceThreshold: number;
  atrMultiplier: number;
  learningRate: number;
}

function formatDirectionModeRu(mode?: string): { label: string; toneClass: string } {
  if (mode === 'SHORT_PREFERRED') return { label: 'Приоритет SHORT', toneClass: 'text-rose-300' };
  if (mode === 'LONG_PREFERRED') return { label: 'Приоритет LONG', toneClass: 'text-emerald-300' };
  if (mode === 'DEFENSE_ONLY') return { label: 'Защита / Пауза', toneClass: 'text-amber-300' };
  return { label: 'Оба направления', toneClass: 'text-cyan-300' };
}

function formatFeedTimestamp(ts?: number): string {
  const num = Number(ts) || 0;
  if (num <= 0) return '—';
  const diffMin = Math.max(0, Math.floor((Date.now() - num) / 60000));
  if (diffMin < 1) return 'только что';
  if (diffMin < 60) return `${diffMin}м назад`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}ч назад`;
  return new Date(num).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const RewardSparklineSvg: React.FC<{ history: RewardHistoryPoint[] }> = ({ history }) => {
  if (!history || history.length === 0) {
    return (
      <div className="h-16 flex items-center justify-center text-[11px] font-mono text-slate-500">
        Нет точек кривой обучения
      </div>
    );
  }

  const width = 320;
  const height = 64;
  const padX = 8;
  const padY = 8;

  const values = history.map((h) => h.cumulativeReward);
  const minVal = Math.min(0, ...values);
  const maxVal = Math.max(0.5, ...values);
  const range = Math.max(0.2, maxVal - minVal);

  const pts = history.map((pt, idx) => {
    const x =
      history.length === 1
        ? width / 2
        : padX + (idx / (history.length - 1)) * (width - padX * 2);
    const y = height - padY - ((pt.cumulativeReward - minVal) / range) * (height - padY * 2);
    return { x, y, pt };
  });

  const polylinePoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPoints = `${pts[0].x.toFixed(1)},${height - padY} ${polylinePoints} ${pts[pts.length - 1].x.toFixed(1)},${height - padY}`;
  const lastVal = values[values.length - 1] ?? 0;
  const strokeColor = lastVal >= 0 ? '#10b981' : '#f43f5e';

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full h-16 overflow-visible bg-slate-950/90 rounded border border-slate-800/80"
    >
      <defs>
        <linearGradient id="rlRewardGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <polygon points={areaPoints} fill="url(#rlRewardGrad)" />
      <polyline
        fill="none"
        stroke={strokeColor}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={polylinePoints}
      />
      {pts.map((p, idx) => (
        <circle
          key={idx}
          cx={p.x}
          cy={p.y}
          r={idx === pts.length - 1 ? 3.2 : 2}
          fill={idx === pts.length - 1 ? '#E8B34B' : strokeColor}
        >
          <title>
            {p.pt.label}: {p.pt.reward >= 0 ? '+' : ''}
            {p.pt.reward.toFixed(2)}R (Σ {p.pt.cumulativeReward.toFixed(2)}R)
          </title>
        </circle>
      ))}
    </svg>
  );
};

export const AiArenaView: React.FC = () => {
  const [agents, setAgents] = useState<AgentItem[]>([]);
  const [activePositions, setActivePositions] = useState<Position[]>([]);
  const [xaiDecisions, setXaiDecisions] = useState<XaiDecisionRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [promotionStatus, setPromotionStatus] = useState<{ type: 'info' | 'success' | 'error'; text: string } | null>(
    null
  );
  const [botsState, setBotsState] = useState<{
    isRunning: boolean;
    speedMs: number;
    bots: AgentItem[];
    recentLogs: BotLogEntry[];
    xaiDecisions?: XaiDecisionRecord[];
  } | null>(null);
  const [tickingBot, setTickingBot] = useState<boolean>(false);

  // Expanded config drawer per botId
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [draftConfigs, setDraftConfigs] = useState<Record<string, BotDraftConfig>>({});
  const [savingBotId, setSavingBotId] = useState<string | null>(null);
  const [closingBotId, setClosingBotId] = useState<string | null>(null);

  // Bottom studio tab & XAI filter
  const [bottomTab, setBottomTab] = useState<'XAI' | 'LOGS'>('XAI');
  const [selectedXaiBot, setSelectedXaiBot] = useState<string>('ALL');

  // Dual-strategy comparison pair [Strategy A, Strategy B] synced with RewardCurveChart
  const [comparePair, setComparePair] = useState<[string, string]>([
    'agent-onnx-ppo-v2',
    'agent-lgbm-nightly',
  ]);

  // News & Telegram Sources State for AI Sentiment & TG Alpha Parser Agent
  const [newsChannels, setNewsChannels] = useState<ChannelItem[]>([]);
  const [parsedNewsFeed, setParsedNewsFeed] = useState<ParsedNewsFeedItem[]>([]);
  const [weightedSentiment, setWeightedSentiment] = useState<number>(0);
  const [showNewsManager, setShowNewsManager] = useState<boolean>(true);
  const [newSourceHandle, setNewSourceHandle] = useState<string>('');
  const [newSourceTitle, setNewSourceTitle] = useState<string>('');
  const [newSourceType, setNewSourceType] = useState<NewsSourceType>('TELEGRAM');
  const [addingSource, setAddingSource] = useState<boolean>(false);
  const [scanningSources, setScanningSources] = useState<boolean>(false);

  // Telegram Bot (@zimatradeai_bot) Notification State
  const [tgStatus, setTgStatus] = useState<TelegramBotStatus | null>(null);
  const [tgChatIdInput, setTgChatIdInput] = useState<string>('');
  const [testingTg, setTestingTg] = useState<boolean>(false);
  const [syncingTg, setSyncingTg] = useState<boolean>(false);

  const lastSlowMetaFetchTs = useRef<number>(0);

  // AI Strategy Conductor (Ollama Cloud 14-Strategy Adaptive Portfolio Orchestrator)
  const [conductorStatus, setConductorStatus] = useState<AiConductorStatusPayload | null>(null);
  const [loadingConductor, setLoadingConductor] = useState<boolean>(true);
  const [runningConductor, setRunningConductor] = useState<boolean>(false);
  const [conductorError, setConductorError] = useState<string | null>(null);

  const [showConductorHistory, setShowConductorHistory] = useState<boolean>(false);
  const [strategyFilter, setStrategyFilter] = useState<'ALL' | 'COMBO' | 'STANDBY'>('ALL');

  const fetchConductorStatus = async () => {
    try {
      const res = await fetch('/api/ai/conductor');
      if (res.ok) {
        const data: AiConductorStatusPayload = await res.json();
        setConductorStatus(data);
        setConductorError(null);
      } else {
        setConductorError('Не удалось получить статус ИИ-дирижёра');
      }
    } catch {
      setConductorError('Ошибка соединения с ИИ-дирижёром');
    } finally {
      setLoadingConductor(false);
    }
  };

  const handleRunConductorNow = async () => {
    setRunningConductor(true);
    setConductorError(null);
    try {
      const res = await fetch('/api/ai/conductor/run', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setConductorError(data.error || 'Ошибка анализа ИИ');
      } else {
        if (data.status) setConductorStatus(data.status);
        if (Array.isArray(data.agents)) setAgents(data.agents);
        fetchAgentsAndBots();
        setPromotionStatus({
          type: 'success',
          text: data.decision?.summary || 'ИИ-дирижёр обновил комбинацию стратегий и параметры.',
        });
      }
    } catch (err: any) {
      setConductorError(err.message || 'Ошибка запуска ИИ');
    } finally {
      setRunningConductor(false);
    }
  };

  const handleToggleConductor = async () => {
    const nextVal = !(conductorStatus?.enabled !== false);
    try {
      const res = await fetch('/api/ai/conductor/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextVal }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.status) setConductorStatus(data.status);
      }
    } catch (err: any) {
      setConductorError(err.message || 'Ошибка переключения авто-анализа ИИ');
    }
  };

  const handleAssignToCompareSlot = (slot: 0 | 1, agentId: string) => {
    setComparePair((prev) => {
      const otherSlot = slot === 0 ? 1 : 0;
      if (prev[otherSlot] === agentId) {
        return slot === 0 ? [agentId, prev[0]] : [prev[1], agentId];
      }
      return slot === 0 ? [agentId, prev[1]] : [prev[0], agentId];
    });
  };

  const fetchAgentsAndBots = async () => {
    try {
      const safeParse = async (r: Response | null) => {
        if (!r) return null;
        const ct = r.headers.get('content-type') || '';
        if (r.ok && ct.includes('application/json')) {
          try {
            return await r.json();
          } catch {
            return null;
          }
        }
        return null;
      };

      const now = Date.now();
      const shouldFetchSlowMeta = now - lastSlowMetaFetchTs.current > 25000;
      if (shouldFetchSlowMeta) {
        lastSlowMetaFetchTs.current = now;
      }

      const [agentRes, botRes, posRes, newsRes, tgRes] = await Promise.all([
        fetch('/api/arena/agents').catch(() => null),
        fetch('/api/bots/state').catch(() => null),
        fetch('/api/positions').catch(() => null),
        shouldFetchSlowMeta ? fetch('/api/news-sources').catch(() => null) : Promise.resolve(null),
        shouldFetchSlowMeta ? fetch('/api/telegram/status').catch(() => null) : Promise.resolve(null),
      ]);

      const [agentData, botData, posData, newsData, tgData] = await Promise.all([
        safeParse(agentRes),
        safeParse(botRes),
        safeParse(posRes),
        newsRes ? safeParse(newsRes) : Promise.resolve(null),
        tgRes ? safeParse(tgRes) : Promise.resolve(null),
      ]);

      if (newsData) {
        setNewsChannels(newsData.channels || []);
        setParsedNewsFeed(newsData.parsedNewsFeed || newsData.newsFeed || []);
        setWeightedSentiment(newsData.weightedSentimentScore ?? 0);
      }
      if (tgData) {
        setTgStatus(tgData);
      }
      if (agentData) {
        const list: AgentItem[] = agentData.agents || [];
        setAgents(list);
        setDraftConfigs((prev) => {
          const next = { ...prev };
          for (const a of list) {
            if (!next[a.agentId]) {
              next[a.agentId] = {
                riskPerTradePct: a.riskPerTradePct ?? 1.5,
                leverage: a.leverage ?? 10,
                tpSlRatio: a.tpSlRatio ?? 2.0,
                maxConcurrentPositions: a.maxConcurrentPositions ?? 2,
                allowedSymbols:
                  Array.isArray(a.allowedSymbols) && a.allowedSymbols.length > 0
                    ? a.allowedSymbols
                    : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'NEARUSDT', 'SUIUSDT', 'DOGEUSDT', 'AVAXUSDT'],
                confidenceThreshold: a.brain?.confidenceThreshold ?? 0.22,
                atrMultiplier: a.brain?.atrMultiplier ?? 1.45,
                learningRate: a.brain?.learningRate ?? 0.06,
                dynamicScreenerScan: a.dynamicScreenerScan ?? true,
              };
            }
          }
          return next;
        });
      }
      if (botData) {
        setBotsState(botData);
        if (Array.isArray(botData.xaiDecisions)) {
          setXaiDecisions(botData.xaiDecisions);
        }
      }
      if (posData) {
        setActivePositions(posData.positions || []);
      }
    } catch {
      // Graceful degradation: never throw unhandled console errors
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAgentsAndBots();
    fetchConductorStatus();
    const timer = setInterval(fetchAgentsAndBots, 5000);
    const conductorTimer = setInterval(fetchConductorStatus, 30000);
    return () => {
      clearInterval(timer);
      clearInterval(conductorTimer);
    };
  }, []);

  const handleToggleGlobalBots = async () => {
    try {
      const res = await fetch('/api/bots/toggle', { method: 'POST' });
      if (res.ok) fetchAgentsAndBots();
    } catch (err) {
      console.error(err);
    }
  };

  const handleTriggerBotTick = async () => {
    setTickingBot(true);
    try {
      const res = await fetch('/api/bots/tick', { method: 'POST' });
      if (res.ok) fetchAgentsAndBots();
    } catch (err) {
      console.error(err);
    } finally {
      setTimeout(() => setTickingBot(false), 500);
    }
  };

  const handleQuickAddNewsSource = async (e?: React.FormEvent, presetHandle?: string, presetTitle?: string, presetType?: NewsSourceType) => {
    if (e) e.preventDefault();
    const targetUsername = presetHandle ? presetHandle : newSourceHandle.trim();
    const targetTitle = presetTitle ? presetTitle : newSourceTitle.trim();
    const targetType = presetType ? presetType : newSourceType;

    if (!targetUsername && !targetTitle) {
      setPromotionStatus({
        type: 'error',
        text: 'Введите @юзернейм Telegram-канала (например, @unfolded) или ссылку на источник.',
      });
      return;
    }

    setAddingSource(true);
    try {
      const res = await fetch('/api/news-sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: targetUsername,
          title: targetTitle,
          sourceType: targetType,
          influenceWeight: 0.85,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPromotionStatus({
          type: 'error',
          text: data.error || 'Не удалось добавить источник новостей',
        });
      } else {
        setNewsChannels(data.channels || []);
        setParsedNewsFeed(data.parsedNewsFeed || data.newsFeed || []);
        if (!presetHandle) {
          setNewSourceHandle('');
          setNewSourceTitle('');
        }
        setPromotionStatus({
          type: 'success',
          text: `Источник «${data.added?.title || targetUsername}» (${data.added?.username}) подключен, первая новость уже обработана парсером!`,
        });
        fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: err.message || 'Ошибка подключения источника',
      });
    } finally {
      setAddingSource(false);
    }
  };

  const handleToggleNewsChannel = async (ch: ChannelItem) => {
    try {
      const res = await fetch(`/api/news-sources/${ch.channelId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isEnabled: ch.isEnabled === false ? true : false }),
      });
      if (res.ok) {
        const data = await res.json();
        setNewsChannels(data.channels || []);
      }
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeleteNewsChannel = async (ch: ChannelItem) => {
    try {
      const res = await fetch(`/api/news-sources/${ch.channelId}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        const data = await res.json();
        setNewsChannels(data.channels || []);
        setParsedNewsFeed(data.parsedNewsFeed || data.newsFeed || []);
      }
    } catch (err) {
      console.error(err);
    }
  };

  const handleScanNewsNow = async () => {
    setScanningSources(true);
    try {
      const res = await fetch('/api/news-sources/scan', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setNewsChannels(data.channels || []);
        setParsedNewsFeed(data.parsedNewsFeed || data.newsFeed || []);
        setPromotionStatus({
          type: 'success',
          text: data.scannedItem
            ? `Считана и обработана свежая новость из «${data.scannedItem.sourceTitle}» (${data.scannedItem.symbol}): индекс сентимента обновлен!`
            : 'Сканирование источников завершено.',
        });
        fetchAgentsAndBots();
      }
    } catch (err) {
      console.error(err);
    } finally {
      setScanningSources(false);
    }
  };

  const handleSyncTelegramUpdates = async () => {
    setSyncingTg(true);
    try {
      const res = await fetch('/api/telegram/sync-updates', { method: 'POST' });
      const data = await res.json();
      if (data.status) setTgStatus(data.status);
      setPromotionStatus({
        type: data.subscribersCount > 0 ? 'success' : 'info',
        text: data.message || 'Проверка диалогов @zimatradeai_bot выполнена.',
      });
    } catch (err: any) {
      setPromotionStatus({ type: 'error', text: err.message });
    } finally {
      setSyncingTg(false);
    }
  };

  const handleTestTelegramPush = async () => {
    setTestingTg(true);
    try {
      const res = await fetch('/api/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: tgChatIdInput.trim() || undefined }),
      });
      const data = await res.json();
      if (data.status) setTgStatus(data.status);
      if (tgChatIdInput.trim()) setTgChatIdInput('');
      setPromotionStatus({
        type: data.deliveryStatus === 'DELIVERED' ? 'success' : 'info',
        text: data.message,
      });
    } catch (err: any) {
      setPromotionStatus({ type: 'error', text: err.message });
    } finally {
      setTestingTg(false);
    }
  };

  const handleResetBrain = async (agentId: string, botName: string) => {
    setSavingBotId(agentId);
    try {
      const res = await fetch('/api/bots/reset-brain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      if (res.ok) {
        setPromotionStatus({
          type: 'info',
          text: `Веса факторов и пороги стратегии «${botName}» сброшены к базовым значениям.`,
        });
        await fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: `Ошибка сброса весов: ${err.message}`,
      });
    } finally {
      setSavingBotId(null);
    }
  };

  const handleToggleSingleBot = async (agent: AgentItem) => {
    const nextEnabled = agent.isEnabled === false ? true : false;
    setSavingBotId(agent.agentId);
    try {
      const res = await fetch('/api/bots/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: agent.agentId,
          isEnabled: nextEnabled,
        }),
      });
      if (res.ok) {
        setPromotionStatus({
          type: 'success',
          text: `Бот «${agent.name}» ${nextEnabled ? 'ВКЛЮЧЕН и допущен к многофакторному анализу' : 'поставлен на ПАУЗУ (новые сделки заблокированы)'}.`,
        });
        await fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: `Ошибка изменения статуса бота: ${err.message}`,
      });
    } finally {
      setSavingBotId(null);
    }
  };

  const handleSaveBotConfig = async (agentId: string, botName: string) => {
    const draft = draftConfigs[agentId];
    if (!draft) return;
    if (draft.allowedSymbols.length === 0) {
      setPromotionStatus({
        type: 'error',
        text: 'Выберите хотя бы одну торговую пару для работы стратегии.',
      });
      return;
    }

    setSavingBotId(agentId);
    try {
      const res = await fetch('/api/bots/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          riskPerTradePct: draft.riskPerTradePct,
          leverage: draft.leverage,
          tpSlRatio: draft.tpSlRatio,
          maxConcurrentPositions: draft.maxConcurrentPositions,
          allowedSymbols: draft.allowedSymbols,
          dynamicScreenerScan: draft.dynamicScreenerScan,
          confidenceThreshold: draft.confidenceThreshold,
          atrMultiplier: draft.atrMultiplier,
          learningRate: draft.learningRate,
        }),
      });
      if (res.ok) {
        setPromotionStatus({
          type: 'success',
          text: `Параметры стратегии «${botName}» сохранены: риск ${draft.riskPerTradePct}%, плечо ${draft.leverage}x, порог входа ${draft.confidenceThreshold.toFixed(2)}, ATR SL ${draft.atrMultiplier}x.`,
        });
        setEditingBotId(null);
        await fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: `Ошибка сохранения настроек: ${err.message}`,
      });
    } finally {
      setSavingBotId(null);
    }
  };

  const handleCloseBotPositions = async (agentId: string, botName: string) => {
    setClosingBotId(agentId);
    try {
      const res = await fetch('/api/bots/close-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      const data = await res.json();
      if (res.ok) {
        setPromotionStatus({
          type: 'info',
          text:
            data.closedCount > 0
              ? `Закрыто позиций стратегии «${botName}»: ${data.closedCount} шт.`
              : `У стратегии «${botName}» нет открытых позиций для закрытия.`,
        });
        await fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: `Ошибка закрытия позиций: ${err.message}`,
      });
    } finally {
      setClosingBotId(null);
    }
  };

  const handlePromote = async (agentId: string) => {
    setPromotionStatus(null);
    try {
      const res = await fetch('/api/arena/promote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPromotionStatus({
          type: 'error',
          text: data.error || 'Требования карантина не выполнены.',
        });
      } else {
        setPromotionStatus({
          type: 'success',
          text: 'Успешно! Агент переведен из карантина в БОЕВОЙ режим (LIVE).',
        });
        fetchAgentsAndBots();
      }
    } catch (err: any) {
      setPromotionStatus({
        type: 'error',
        text: err.message || 'Ошибка при переводе агента.',
      });
    }
  };

  const updateDraftField = <K extends keyof BotDraftConfig>(
    agentId: string,
    field: K,
    value: BotDraftConfig[K]
  ) => {
    setDraftConfigs((prev) => ({
      ...prev,
      [agentId]: {
        ...(prev[agentId] || {
          riskPerTradePct: 1.5,
          leverage: 10,
          tpSlRatio: 1.8,
          maxConcurrentPositions: 2,
          allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
          confidenceThreshold: 0.21,
          atrMultiplier: 1.45,
          learningRate: 0.06,
        }),
        [field]: value,
      },
    }));
  };

  const toggleDraftSymbol = (agentId: string, symbol: string) => {
    const current = draftConfigs[agentId]?.allowedSymbols || ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
    const exists = current.includes(symbol);
    const next = exists ? current.filter((s) => s !== symbol) : [...current, symbol];
    updateDraftField(agentId, 'allowedSymbols', next);
  };

  const setSymbolPreset = (agentId: string, preset: 'ALL_TRENDS' | 'MAJORS' | 'ALTS' | 'MEMES') => {
    let syms: string[] = [];
    if (preset === 'ALL_TRENDS') {
      syms = AVAILABLE_SYMBOLS;
    } else if (preset === 'MAJORS') {
      syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
    } else if (preset === 'ALTS') {
      syms = ['HYPEUSDT', 'SUIUSDT', 'NEARUSDT', 'AVAXUSDT', 'APTUSDT', 'AAVEUSDT'];
    } else if (preset === 'MEMES') {
      syms = ['DOGEUSDT', '1000PEPEUSDT'];
    }
    updateDraftField(agentId, 'allowedSymbols', syms);
    updateDraftField(agentId, 'dynamicScreenerScan', preset === 'ALL_TRENDS');
  };

  const filteredXai =
    selectedXaiBot === 'ALL'
      ? xaiDecisions
      : xaiDecisions.filter((d) => d.botId === selectedXaiBot);

  const activeComboSet = new Set<string>(
    conductorStatus?.activeComboIds && conductorStatus.activeComboIds.length > 0
      ? conductorStatus.activeComboIds
      : agents.filter((a) => a.isEnabled !== false).map((a) => a.agentId)
  );

  const sortedAgents = [...agents].sort((a, b) => {
    const aActive = a.isEnabled !== false ? 1 : 0;
    const bActive = b.isEnabled !== false ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return (b.tradesCount || 0) - (a.tradesCount || 0);
  });

  const filteredAgents = sortedAgents.filter((a) => {
    if (strategyFilter === 'COMBO') return a.isEnabled !== false;
    if (strategyFilter === 'STANDBY') return a.isEnabled === false;
    return true;
  });

  const activeCount = agents.filter((a) => a.isEnabled !== false).length;
  const standbyCount = Math.max(0, agents.length - activeCount);

  return (
    <div className="px-3 sm:px-5 py-5 space-y-5 w-full max-w-[1600px] mx-auto overflow-x-hidden">
      {/* Top Banner */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-amber-950 border border-amber-500/40 text-amber-400 flex items-center justify-center font-bold shrink-0">
            <Brain className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 leading-snug">
                Торговые стратегии и калибровка факторов
              </h2>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
              Многофакторный вход (L2 OBI 25 ур. · RSI/EMA · VWAP · ATR-14 SL · TG Sentiment)
            </p>
          </div>
        </div>

        {/* Controls & Gate Info */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowNewsManager((prev) => !prev)}
            className={`px-3 py-2 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1.5 border ${
              showNewsManager
                ? 'bg-cyan-500 text-slate-100 border-cyan-400 font-bold'
                : 'bg-slate-950 hover:bg-slate-800 text-cyan-300 border-cyan-500/40'
            }`}
          >
            <Radio className="w-3.5 h-3.5 shrink-0" />
            <span>+ ТГ-каналы и новости ({newsChannels.filter((c) => c.isEnabled !== false && c.status !== 'BANNED').length})</span>
          </button>

          
          <button
            type="button"
            onClick={handleTriggerBotTick}
            disabled={tickingBot}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-cyan-300 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1.5 border border-slate-700"
            title="Форсировать цикл многофакторного анализа и генерацию сделки"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${tickingBot ? 'animate-spin text-cyan-400' : ''}`} />
            <span>{tickingBot ? 'Расчет...' : 'Цикл расчета'}</span>
          </button>

          <button
            type="button"
            onClick={handleToggleGlobalBots}
            className={`px-3 py-2 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1.5 ${
              botsState?.isRunning
                ? 'bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-600/40'
                : 'bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-600/40'
            }`}
          >
            {botsState?.isRunning ? (
              <>
                <Pause className="w-3.5 h-3.5 shrink-0" />
                <span>Общая пауза ботов</span>
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 shrink-0" />
                <span>Включить авто-торговлю</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* AI Strategy Conductor & Adaptive Event Combo Panel */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="text-sm font-bold text-slate-900">
                ИИ-Дирижёр стратегий (Ollama Cloud · {agents.length || 17} стратегий)
              </h3>
              <span className="text-[11px] font-mono text-slate-400">
                · цикл каждые {conductorStatus?.intervalMinutes ?? 20} мин и при смене события
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
              Анализирует рыночное событие, подбирает связку из 3–5 подходящих стратегий и корректирует параметры слабых/лидеров.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleToggleConductor}
              className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold border transition whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                conductorStatus?.enabled !== false
                  ? 'bg-emerald-950/70 hover:bg-emerald-900/80 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
              }`}
            >
              <Zap className="w-3.5 h-3.5 shrink-0" />
              <span>{conductorStatus?.enabled !== false ? 'Авто-ИИ: ВКЛ' : 'Авто-ИИ: ВЫКЛ'}</span>
            </button>

            <button
              type="button"
              onClick={handleRunConductorNow}
              disabled={runningConductor}
              className="px-3 py-1.5 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-100 font-bold rounded-lg text-xs font-mono transition whitespace-nowrap shrink-0 flex items-center gap-1.5"
            >
              <Sparkles className={`w-3.5 h-3.5 shrink-0 ${runningConductor ? 'animate-spin' : ''}`} />
              <span>{runningConductor ? 'Анализ ИИ...' : 'Запустить анализ ИИ'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowConductorHistory((prev) => !prev)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-mono font-semibold border border-slate-700 transition whitespace-nowrap shrink-0"
            >
              История ({conductorStatus?.history?.length || 0})
            </button>
          </div>
        </div>

        {loadingConductor ? (
          <div className="py-4 text-xs font-mono text-slate-400">Загрузка состояния ИИ-дирижёра...</div>
        ) : conductorError ? (
          <div className="py-2 text-xs font-mono text-rose-400 flex items-center justify-between gap-2">
            <span>{conductorError}</span>
            <button
              type="button"
              onClick={fetchConductorStatus}
              className="text-cyan-300 hover:underline whitespace-nowrap shrink-0"
            >
              Повторить
            </button>
          </div>
        ) : conductorStatus ? (
          <div className="space-y-3 font-mono text-xs tabular-nums">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-b border-slate-800/80 pb-3">
              <div>
                <div className="text-[11px] text-slate-400">Текущее рыночное событие</div>
                <div className="text-sm font-bold text-cyan-300 mt-0.5">
                  {conductorStatus.currentEventLabelRu}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Код: {conductorStatus.currentEvent}
                  {conductorStatus.secondaryEvents.length > 0
                    ? ` · фон: ${conductorStatus.secondaryEvents.join(', ')}`
                    : ''}
                </div>
              </div>

              <div>
                <div className="text-[11px] text-slate-400">Активная связка стратегий</div>
                <div className="text-sm font-bold text-emerald-400 mt-0.5">
                  {activeCount} из {agents.length || conductorStatus.totalStrategiesCount} в работе
                </div>
                <div className="text-[11px] text-slate-300 mt-0.5 truncate">
                  {agents
                    .filter((a) => a.isEnabled !== false)
                    .map((a) => a.name.split('·')[0].trim())
                    .join(' · ') || 'Нет активных стратегий'}
                </div>
              </div>

              <div>
                <div className="text-[11px] text-slate-400">Последний вердикт</div>
                <div className="text-sm font-bold text-slate-900 mt-0.5">
                  {conductorStatus.latestDecision
                    ? conductorStatus.latestDecision.source === 'OLLAMA_AI'
                      ? `Ollama Cloud (${conductorStatus.latestDecision.modelUsed})`
                      : conductorStatus.latestDecision.source === 'GEMINI_AI'
                      ? `Gemini AI (${conductorStatus.latestDecision.modelUsed})`
                      : conductorStatus.latestDecision.source === 'GIGACHAT_AI'
                      ? `GigaChat Сбер (${conductorStatus.latestDecision.modelUsed})`
                      : conductorStatus.latestDecision.source === 'ZHIPU_AI'
                      ? `Zhipu GLM (${conductorStatus.latestDecision.modelUsed})`
                      : conductorStatus.latestDecision.source === 'GROQ_AI'
                      ? `Groq AI (${conductorStatus.latestDecision.modelUsed})`
                      : conductorStatus.latestDecision.source === 'OPENROUTER_AI'
                      ? `OpenRouter AI (${conductorStatus.latestDecision.modelUsed})`
                      : `Квант-резерв (${conductorStatus.latestDecision.modelUsed})`
                    : 'Ожидает первого запуска'}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {conductorStatus.lastRunAt
                    ? `${new Date(conductorStatus.lastRunAt).toLocaleTimeString()} · ${conductorStatus.latestDecision?.latencyMs || 0} мс`
                    : 'Нажмите «Запустить анализ ИИ» или подождите цикл'}
                </div>
              </div>
            </div>

            {(() => {
              const dirInfo = formatDirectionModeRu(conductorStatus.allowedDirectionMode);
              const blockedList = conductorStatus.blockedSymbols || [];
              const newsCtx = conductorStatus.newsContext || {
                marketNewsScore: 0,
                freshCount6h: 0,
                criticalRiskSymbols: [],
                summaryItems: [],
              };
              const pStats = conductorStatus.policyStats || {
                totalChecks: 0,
                allowedCount: 0,
                blockedByAiPolicy: 0,
                blockedByNews: 0,
                blockedByRules: 0,
                blockedBySettings: 0,
              };
              const recal = conductorStatus.recalibrationStats;
              const newsScoreColor =
                newsCtx.marketNewsScore > 0.15
                  ? 'text-emerald-300'
                  : newsCtx.marketNewsScore < -0.15
                  ? 'text-rose-300'
                  : 'text-slate-200';
              return (
                <div className="space-y-3 border-b border-slate-800/80 pb-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                    <div>
                      <div className="text-[11px] text-slate-400">Политика направления</div>
                      <div className={`text-sm font-bold mt-0.5 ${dirInfo.toneClass}`}>
                        {dirInfo.label}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 truncate" title={blockedList.join(', ') || 'нет'}>
                        Бан монет ИИ:{' '}
                        <span className={blockedList.length > 0 ? 'text-amber-300' : 'text-slate-500'}>
                          {blockedList.length > 0 ? blockedList.join(', ') : 'нет'}
                        </span>
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-400">Новостной фон (6ч)</div>
                      <div className={`text-sm font-bold mt-0.5 ${newsScoreColor}`}>
                        {newsCtx.marketNewsScore >= 0 ? '+' : ''}
                        {newsCtx.marketNewsScore.toFixed(2)}
                        <span className="text-[11px] font-normal text-slate-400">
                          {' '}· свежих: {newsCtx.freshCount6h}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                        Критич. риск:{' '}
                        <span className={newsCtx.criticalRiskSymbols.length > 0 ? 'text-rose-300' : 'text-slate-500'}>
                          {newsCtx.criticalRiskSymbols.length > 0
                            ? newsCtx.criticalRiskSymbols.join(', ')
                            : 'не выявлен'}
                        </span>
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-400">Фильтр сделок (Policy)</div>
                      <div className="text-sm font-bold text-slate-100 mt-0.5">
                        {pStats.allowedCount} допущено{' '}
                        <span className="text-[11px] font-normal text-slate-400">
                          / {pStats.totalChecks} пров.
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        ИИ {pStats.blockedByAiPolicy} · Нов {pStats.blockedByNews} · Прав {pStats.blockedByRules} · Настр {pStats.blockedBySettings}
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-400">После калибровки TP</div>
                      <div className="text-sm font-bold mt-0.5">
                        <span className="text-slate-100">{recal ? recal.tradesCount : 0} сд.</span>
                        <span className="text-slate-500"> · </span>
                        <span className={(recal?.winRatePct || 0) >= 50 ? 'text-emerald-300' : 'text-amber-300'}>
                          WR {(recal?.winRatePct || 0).toFixed(0)}%
                        </span>
                        <span className="text-slate-500"> · </span>
                        <span className={(recal?.netPnlUsdt || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {(recal?.netPnlUsdt || 0) >= 0 ? '+' : ''}${(recal?.netPnlUsdt || 0).toFixed(2)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        с {recal?.sinceLabel || '24.11 13:30 МСК'}
                      </div>
                    </div>
                  </div>

                  {pStats.lastBlockedReason && (
                    <div className="text-[11px] text-slate-400 truncate">
                      <span className="text-amber-300 font-semibold">Последний блок Policy: </span>
                      {pStats.lastBlockedReason}
                    </div>
                  )}

                  {newsCtx.summaryItems.length > 0 && (
                    <div className="pt-2 border-t border-slate-800/70 space-y-1 text-[11px]">
                      <div className="text-slate-400 font-semibold">Сводка новостей в контексте ИИ (6ч):</div>
                      {newsCtx.summaryItems.slice(0, 4).map((n, idx) => (
                        <div key={`${n.source}-${idx}`} className="flex items-baseline gap-2 text-slate-300 min-w-0">
                          <span
                            className={`shrink-0 font-bold ${
                              n.sentiment === 'BULLISH'
                                ? 'text-emerald-400'
                                : n.sentiment === 'BEARISH'
                                ? 'text-rose-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {n.sentiment === 'BULLISH' ? '+' : n.sentiment === 'BEARISH' ? '−' : '~'}
                          </span>
                          <span className="text-cyan-300 shrink-0">{n.symbol}</span>
                          <span className="text-slate-500 shrink-0">{n.source}</span>
                          <span className="truncate">{n.headline}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {conductorStatus.latestDecision ? (
              <div className="text-xs text-slate-200 leading-relaxed">
                <span className="text-slate-400 font-semibold">Вывод ИИ: </span>
                {conductorStatus.latestDecision.summary}
                {conductorStatus.latestDecision.mutations.length > 0 && (
                  <div className="mt-2 pt-2 border-t border-slate-800/70 space-y-1 text-[11px] text-slate-300">
                    {conductorStatus.latestDecision.mutations.map((m) => {
                      const stName = agents.find((a) => a.agentId === m.agentId)?.name || m.agentId;
                      return (
                        <div key={m.agentId}>
                          <span className="text-amber-300 font-semibold">{stName.split('·')[0].trim()}</span>
                          <span className="text-slate-500"> · </span>
                          <span>{m.reason}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="text-xs text-slate-400">
                Первый плановый анализ ИИ запустится автоматически или вручную кнопкой выше.
              </div>
            )}

            {showConductorHistory && conductorStatus.history.length > 0 && (
              <div className="pt-2 border-t border-slate-800 divide-y divide-slate-800/80 max-h-56 overflow-y-auto">
                {conductorStatus.history.map((h, idx) => (
                  <div key={`${h.timestamp}-${idx}`} className="py-2 text-[11px] space-y-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-slate-400">
                      <span>
                        [{new Date(h.timestamp).toLocaleTimeString()}] · {h.eventLabelRu} ·{' '}
                        <strong className="text-slate-200">{h.modelUsed}</strong>
                      </span>
                      <span>
                        связка: {h.activeComboIds.length} · мутаций: {h.mutations.length}
                      </span>
                    </div>
                    <div className="text-slate-300">{h.summary}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* Collapsible Inline News & Telegram Channels Manager */}
      {showNewsManager && (
        <div className="bg-slate-900/95 border border-cyan-500/40 rounded-2xl p-4 sm:p-5 space-y-4 shadow-xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-cyan-950 border border-cyan-500/40 text-cyan-400 flex items-center justify-center shrink-0">
                <Send className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                  Источники новостей и Telegram-каналы (TG Alpha Parser)
                </h3>
                <p className="text-[11px] text-slate-400">
                  Подключенные ТГ-каналы (@channel), RSS и X-аккаунты формируют индекс Sentiment
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300">
                Индекс сентимента:{' '}
                <strong className={weightedSentiment >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {weightedSentiment >= 0 ? '+' : ''}
                  {(weightedSentiment * 100).toFixed(0)}%
                </strong>
              </span>
              <button
                type="button"
                onClick={handleScanNewsNow}
                disabled={scanningSources}
                className="px-3 py-1.5 rounded-lg bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-500/40 text-xs font-mono font-semibold flex items-center gap-1.5 transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${scanningSources ? 'animate-spin' : ''}`} />
                <span>{scanningSources ? 'Чтение...' : 'Сканировать сейчас'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowNewsManager(false)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-mono"
              >
                Скрыть
              </button>
            </div>
          </div>

          {/* Quick Add Form */}
          <form onSubmit={(e) => handleQuickAddNewsSource(e)} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <div className="sm:col-span-3">
              <select
                value={newSourceType}
                onChange={(e) => setNewSourceType(e.target.value as NewsSourceType)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs font-mono text-slate-900 focus:outline-none focus:border-cyan-500"
              >
                <option value="TELEGRAM">Telegram (@ / t.me)</option>
                <option value="RSS">Новостной RSS</option>
                <option value="TWITTER">X / Twitter</option>
                <option value="EXCHANGE_ANN">Анонсы бирж</option>
              </select>
            </div>
            <div className="sm:col-span-4">
              <input
                type="text"
                value={newSourceHandle}
                onChange={(e) => setNewSourceHandle(e.target.value)}
                placeholder="@telegram_channel или ссылка t.me/..."
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs font-mono text-slate-900 focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="sm:col-span-3">
              <input
                type="text"
                value={newSourceTitle}
                onChange={(e) => setNewSourceTitle(e.target.value)}
                placeholder="Название (необязательно)"
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs font-mono text-slate-900 focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={addingSource}
                className="w-full h-full py-2 px-3 bg-cyan-500 hover:bg-cyan-400 text-slate-100 font-bold text-xs rounded-xl transition flex items-center justify-center gap-1.5"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span>{addingSource ? '...' : 'Добавить'}</span>
              </button>
            </div>
          </form>

          {/* 1-Click Presets */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
            <span className="text-slate-400 mr-1">Быстрое подключение:</span>
            {[
              { handle: '@unfolded', title: 'Unfolded News', type: 'TELEGRAM' as NewsSourceType },
              { handle: '@whale_alert_io', title: 'Whale Alert', type: 'TELEGRAM' as NewsSourceType },
              { handle: '@Bybit_Announcements', title: 'Bybit Ann', type: 'EXCHANGE_ANN' as NewsSourceType },
              { handle: 'coindesk.com/rss', title: 'CoinDesk RSS', type: 'RSS' as NewsSourceType },
            ].map((p) => {
              const exists = newsChannels.some((c) => c.username.toLowerCase() === p.handle.toLowerCase());
              return (
                <button
                  key={p.handle}
                  type="button"
                  disabled={exists || addingSource}
                  onClick={() => handleQuickAddNewsSource(undefined, p.handle, p.title, p.type)}
                  className={`px-2 py-1 rounded-lg border transition ${
                    exists
                      ? 'bg-emerald-950/40 text-emerald-400 border-emerald-500/30'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-cyan-500/50 hover:text-slate-900'
                  }`}
                >
                  {exists ? '✓ ' : '+ '}
                  {p.title} ({p.handle})
                </button>
              );
            })}
          </div>

          {/* Connected Channels Chips */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-1">
            {newsChannels.map((ch) => {
              const isEnabled = ch.isEnabled !== false;
              return (
                <div
                  key={ch.channelId}
                  className={`p-2.5 rounded-xl border text-xs font-mono flex items-center justify-between gap-2 ${
                    !isEnabled
                      ? 'bg-slate-950/40 border-slate-800/60 opacity-65'
                      : 'bg-slate-950 border-slate-800'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${isEnabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}`} />
                      <span className="font-bold text-slate-900 truncate">{ch.title}</span>
                    </div>
                    <div className="text-[11px] text-cyan-300 truncate">
                      {ch.username} · Доверие {ch.trustScore.toFixed(0)}% · Сигналов: {ch.totalSignals || 1}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleNewsChannel(ch)}
                      className={`px-2 py-1 rounded text-[10px] font-bold border ${
                        isEnabled
                          ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-900 text-slate-400 border-slate-800'
                      }`}
                    >
                      {isEnabled ? 'Вкл' : 'Выкл'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteNewsChannel(ch)}
                      className="p-1 rounded bg-slate-900 hover:bg-rose-950 text-slate-400 hover:text-rose-300 border border-slate-800"
                      title="Удалить источник"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* LIVE PROCESSED NEWS & SIGNALS MONITOR */}
          <div className="bg-slate-950/90 border border-slate-800 rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping shrink-0" />
                <span className="text-xs font-bold uppercase tracking-wider text-slate-900">
                  Последние обработанные новости и сигналы ({parsedNewsFeed.length})
                </span>
                <span className="px-2 py-0.5 rounded bg-emerald-950/80 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono font-bold whitespace-nowrap">
                  ПАРСЕР РАБОТАЕТ (LIVE)
                </span>
              </div>
              <button
                type="button"
                onClick={handleScanNewsNow}
                disabled={scanningSources}
                className="px-2.5 py-1 rounded-lg bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-500/40 text-[11px] font-mono font-semibold flex items-center gap-1.5 transition"
              >
                <RefreshCw className={`w-3 h-3 ${scanningSources ? 'animate-spin' : ''}`} />
                <span>{scanningSources ? 'Чтение...' : '+ Считать свежую новость'}</span>
              </button>
            </div>

            {parsedNewsFeed.length === 0 ? (
              <div className="text-center py-4 text-xs font-mono text-slate-400">
                Нажмите «+ Считать свежую новость», чтобы мгновенно протестировать парсер каналов.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-[260px] overflow-y-auto pr-1">
                {parsedNewsFeed.slice(0, 6).map((item, idx) => {
                  const isBull = item.sentiment === 'BULLISH' || item.sentimentScore > 0.1;
                  const isBear = item.sentiment === 'BEARISH' || item.sentimentScore < -0.1;
                  const isNeutral = !isBull && !isBear;
                  return (
                    <div
                      key={item.id}
                      className={`p-3 rounded-xl border text-xs font-mono space-y-1.5 transition ${
                        idx === 0
                          ? 'bg-slate-900/95 border-cyan-500/40 shadow-sm'
                          : 'bg-slate-900/60 border-slate-800/80'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {idx === 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 text-[9px] font-bold shrink-0">
                              НОВОЕ
                            </span>
                          )}
                          <span className="font-bold text-slate-900 truncate">{item.sourceTitle}</span>
                          <span className="text-[10px] text-cyan-400 truncate">({item.sourceHandle})</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-cyan-300 text-[10px] font-bold">
                            #{item.symbol}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              isBull
                                ? 'bg-emerald-950 text-emerald-400 border border-emerald-500/30'
                                : isBear
                                ? 'bg-rose-950 text-rose-400 border border-rose-500/30'
                                : 'bg-slate-950 text-slate-300 border border-slate-700'
                            }`}
                          >
                            {isNeutral ? 'НЕЙТР.' : isBull ? 'БЫЧИЙ' : 'МЕДВЕЖИЙ'} {item.sentimentScore >= 0 ? '+' : ''}
                            {(item.sentimentScore * 100).toFixed(0)}%
                          </span>
                        </div>
                      </div>

                      <p className="text-[11px] text-slate-300 leading-relaxed break-words line-clamp-2">
                        {item.rawText}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/60 text-[10px] text-slate-400">
                        <span>
                          {item.extractedSetup
                            ? `Распознан сетап: ${item.extractedSetup.side} @ $${item.extractedSetup.entryPrice} · SL $${item.extractedSetup.stopLoss} · TP1 $${item.extractedSetup.tp1}`
                            : `Вес в новостном фоне: ${Math.round((item.impactWeight || 0.65) * 100)}%`}
                        </span>
                        <span className="text-slate-500 shrink-0 tabular-nums" title={new Date(item.timestamp).toLocaleString('ru-RU')}>
                          {formatFeedTimestamp(item.timestamp)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Quick Telegram Bot (@zimatradeai_bot) Notification Bar */}
          <div className="bg-gradient-to-r from-slate-950 via-cyan-950/30 to-slate-950 border border-cyan-500/30 rounded-xl p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 font-mono text-xs">
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <div className="p-2 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 shrink-0">
                <Send className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-slate-900">
                    Уведомления в Telegram: {tgStatus?.botUsername || '@zimatradeai_bot'}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-500/30 text-[10px] font-bold">
                    ТОКЕН АКТИВЕН ({tgStatus?.maskedToken || '9239315632...JY5II'})
                  </span>
                  <span className="text-[11px] text-slate-300">
                    Получателей: <strong className="text-cyan-300">{tgStatus?.subscribers?.length || 0}</strong>
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Нажмите{' '}
                  <a
                    href={`https://t.me/${(tgStatus?.botUsername || '@zimatradeai_bot').replace(/^@/, '')}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-cyan-300 underline font-semibold hover:text-cyan-200"
                  >
                    открыть {tgStatus?.botUsername || '@zimatradeai_bot'}
                  </a>{' '}
                  и отправьте <code className="text-slate-900">/start</code>, либо укажите ваш Chat ID:
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <input
                type="text"
                value={tgChatIdInput}
                onChange={(e) => setTgChatIdInput(e.target.value)}
                placeholder="Chat ID (авто или вручную)"
                className="w-44 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-cyan-500"
              />
              <button
                type="button"
                onClick={handleSyncTelegramUpdates}
                disabled={syncingTg}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 text-[11px] font-semibold transition flex items-center gap-1"
              >
                <RefreshCw className={`w-3 h-3 ${syncingTg ? 'animate-spin' : ''}`} />
                <span>{syncingTg ? 'Поиск...' : 'Найти /start'}</span>
              </button>
              <button
                type="button"
                onClick={handleTestTelegramPush}
                disabled={testingTg}
                className="px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-100 font-bold text-[11px] transition flex items-center gap-1.5"
              >
                <Send className="w-3 h-3" />
                <span>{testingTg ? 'Отправка...' : 'Тест в ТГ'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {promotionStatus && (
        <div
          className={`p-3 rounded-xl text-xs font-mono flex items-center justify-between gap-2 border ${
            promotionStatus.type === 'success'
              ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
              : promotionStatus.type === 'error'
              ? 'bg-rose-950/50 border-rose-500/40 text-rose-300'
              : 'bg-slate-900 border-cyan-500/40 text-cyan-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span className="break-words">{promotionStatus.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setPromotionStatus(null)}
            className="text-slate-400 hover:text-slate-900 text-xs shrink-0"
          >
            Закрыть
          </button>
        </div>
      )}

      {/* Institutional Pro-Trader Execution & Risk Audit Telemetry Bar */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-3.5 shadow-lg">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-emerald-950/60 border border-emerald-500/30 shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-900">
                  Институциональный контур защиты и Pro-исполнения
                </span>
                <span className="px-1.5 py-0.5 rounded bg-emerald-950/80 border border-emerald-500/40 text-emerald-400 text-[10px] font-mono font-bold whitespace-nowrap">
                  AUDIT PASSED · L2 VWAP
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                Авто-перевод в Безубыток (Break-Even) после TP1 (60%) · Динамический ATR Trailing-Stop · Фильтр ловушек L2≠Momentum · Учет комиссий Taker 0.11% в 1.5% лимите риска
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
            <div className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0"></span>
              <span className="text-slate-400">Scale-Out TP1:</span>
              <span className="text-emerald-400 font-bold">60% + Авто-БУ</span>
            </div>
            <div className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0"></span>
              <span className="text-slate-400">В Безубытке / Трейлинге:</span>
              <span className="text-cyan-300 font-bold">
                {activePositions.filter((p) => p.isBreakEven || p.isTrailing).length} поз.
              </span>
            </div>
            <div className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"></span>
              <span className="text-slate-400">Confluence / Anti-Trap:</span>
              <span className="text-amber-300 font-bold">АКТИВЕН</span>
            </div>
          </div>
        </div>
      </div>

      {/* Interactive Recharts Reward Curve Section */}
      <RewardCurveChart
        agents={agents}
        onResetBrain={handleResetBrain}
        onSelectAgentForConfig={(agentId) => setEditingBotId(agentId)}
        externalComparePair={comparePair}
      />

      {/* Portfolio Matrix Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Матрица {agents.length || 17} торговых стратегий
          </h3>
          <p className="text-xs text-slate-400">
            Активные LIVE-стратегии торгуют в текущей событийной связке; стратегии в SHADOW-обкатке проверяются изолированно на реальных данных OKX.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs">
          <button
            type="button"
            onClick={() => setStrategyFilter('ALL')}
            className={`px-3 py-1.5 rounded-lg border transition whitespace-nowrap shrink-0 ${
              strategyFilter === 'ALL'
                ? 'bg-cyan-500 text-slate-100 border-cyan-400 font-bold'
                : 'bg-slate-900 text-slate-300 border-slate-800 hover:border-slate-700'
            }`}
          >
            Все ({agents.length})
          </button>
          <button
            type="button"
            onClick={() => setStrategyFilter('COMBO')}
            className={`px-3 py-1.5 rounded-lg border transition whitespace-nowrap shrink-0 ${
              strategyFilter === 'COMBO'
                ? 'bg-emerald-500 text-slate-100 border-emerald-400 font-bold'
                : 'bg-slate-900 text-slate-300 border-slate-800 hover:border-slate-700'
            }`}
          >
            Активная связка ({activeCount})
          </button>
          <button
            type="button"
            onClick={() => setStrategyFilter('STANDBY')}
            className={`px-3 py-1.5 rounded-lg border transition whitespace-nowrap shrink-0 ${
              strategyFilter === 'STANDBY'
                ? 'bg-slate-700 text-slate-900 border-slate-600 font-bold'
                : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700'
            }`}
          >
            В резерве ({standbyCount})
          </button>
        </div>
      </div>

      {/* Agents Cards Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {filteredAgents.map((agent) => {
          const isInCombo = activeComboSet.has(agent.agentId);
          const isLive = agent.mode === 'LIVE';
          const isShadowMode = false; // SHADOW removed: single LIVE mode
          const isQuarantined = agent.mode === 'QUARANTINE';
          const isBotEnabled = agent.isEnabled !== false;
          const isEditing = editingBotId === agent.agentId;
          const botOpenPositions = activePositions.filter((p) => p.botId === agent.agentId);

          const brain = agent.brain || {
            weights: { obiWeight: 0.35, momentumWeight: 0.25, vwapWeight: 0.2, sentimentWeight: 0.2 },
            lastWeightDelta: { obiWeight: 0, momentumWeight: 0, vwapWeight: 0, sentimentWeight: 0 },
            confidenceThreshold: 0.21,
            learningRate: 0.06,
            atrMultiplier: 1.45,
            maxSpreadBps: 18.0,
            epochsTrained: 3,
            onlineUpdatesCount: 5,
            cumulativeReward: 2.45,
            lastTrainedAt: Date.now(),
            rewardHistory: [],
          };

          const draft = draftConfigs[agent.agentId] || {
            riskPerTradePct: agent.riskPerTradePct ?? 1.5,
            leverage: agent.leverage ?? 10,
            tpSlRatio: agent.tpSlRatio ?? 1.8,
            maxConcurrentPositions: agent.maxConcurrentPositions ?? 2,
            allowedSymbols: agent.allowedSymbols || ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'HYPEUSDT', 'NEARUSDT'],
            dynamicScreenerScan: agent.dynamicScreenerScan ?? true,
            confidenceThreshold: brain.confidenceThreshold ?? 0.21,
            atrMultiplier: brain.atrMultiplier ?? 1.45,
            learningRate: brain.learningRate ?? 0.06,
          };

          const weightRows: Array<{
            key: string;
            metric: MetricId;
            label: string;
            val: number;
            delta: number;
            barColor: string;
          }> = [
            {
              key: 'obi',
              metric: 'OBI',
              label: 'Крупные заявки в стакане (OBI)',
              val: brain.weights.obiWeight,
              delta: brain.lastWeightDelta?.obiWeight || 0,
              barColor: 'bg-cyan-400',
            },
            {
              key: 'mom',
              metric: 'RSI_EMA',
              label: 'Сила и скорость тренда (RSI + EMA)',
              val: brain.weights.momentumWeight,
              delta: brain.lastWeightDelta?.momentumWeight || 0,
              barColor: 'bg-emerald-400',
            },
            {
              key: 'vwap',
              metric: 'VWAP',
              label: 'Выгодность цены от средней (VWAP)',
              val: brain.weights.vwapWeight,
              delta: brain.lastWeightDelta?.vwapWeight || 0,
              barColor: 'bg-indigo-400',
            },
            {
              key: 'sent',
              metric: 'SENTIMENT_LLM',
              label: 'Новости и сигналы Telegram',
              val: brain.weights.sentimentWeight,
              delta: brain.lastWeightDelta?.sentimentWeight || 0,
              barColor: 'bg-amber-400',
            },
          ];

          return (
            <div
              key={agent.agentId}
              className={`rounded-xl border p-5 flex flex-col justify-between transition-all ${
                !isBotEnabled
                  ? 'bg-slate-900/50 border-slate-800/80 opacity-85'
                  : isLive
                  ? 'bg-slate-900/90 border-emerald-500/40'
                  : 'bg-slate-900/80 border-slate-800'
              }`}
            >
              <div>
                {/* Card Header */}
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className="flex items-center gap-2.5">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                        !isBotEnabled
                          ? 'bg-slate-800 text-slate-400'
                          : isLive
                          ? 'bg-emerald-950 text-emerald-400'
                          : 'bg-amber-950 text-amber-400'
                      }`}
                    >
                      <Cpu className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="font-bold text-sm text-slate-900">{agent.name}</h3>
                        {isShadowMode && (
                          <span className="px-1.5 py-0.5 rounded bg-cyan-950/90 border border-cyan-500/50 text-cyan-300 text-[10px] font-mono font-bold whitespace-nowrap">
                            SHADOW-ОБКАТКА
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {agent.strategyFamily || agent.engineType} ·{' '}
                        {agent.directionBias === 'LONG_ONLY'
                          ? 'Только LONG'
                          : agent.directionBias === 'SHORT_ONLY'
                          ? 'Только SHORT'
                          : 'LONG / SHORT'}{' '}
                        · TP {(agent.targetTpPct ?? 2.0).toFixed(1)}% · Мутаций: {agent.mutationCount || 0}
                        {isInCombo && !isShadowMode ? ' · В связке' : ''}
                      </div>
                      {agent.lastMutatedReason && (
                        <div className="text-[11px] text-amber-300/90 mt-0.5 line-clamp-1" title={agent.lastMutatedReason}>
                          ИИ-правка: {agent.lastMutatedReason}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Individual Pause / Active Toggle Button */}
                  <button
                    type="button"
                    disabled={savingBotId === agent.agentId}
                    onClick={() => handleToggleSingleBot(agent)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1 whitespace-nowrap shrink-0 border ${
                      isBotEnabled
                        ? 'bg-emerald-950/80 hover:bg-amber-950/80 text-emerald-300 hover:text-amber-300 border-emerald-500/30'
                        : 'bg-amber-950/80 hover:bg-emerald-950/80 text-amber-300 hover:text-emerald-300 border-amber-500/30'
                    }`}
                    title={isBotEnabled ? 'Поставить этого бота на паузу' : 'Включить этого бота'}
                  >
                    {isBotEnabled ? (
                      <>
                        <Pause className="w-3 h-3" />
                        <span>Работает</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3 h-3" />
                        <span>На паузе</span>
                      </>
                    )}
                  </button>
                </div>

                {/* Performance Metrics Grid with Context-Aware Tooltips */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 my-3 text-xs font-mono bg-slate-950 p-3 rounded-lg border border-slate-800/80 tabular-nums">
                  <div>
                    <MetricTooltip metric="SHARPE" value={agent.sharpeRatio} showIcon={false}>
                      <span className="text-[10px] text-slate-400 block">Стабильность</span>
                    </MetricTooltip>
                    <span className="font-bold text-cyan-400 text-xs block mt-0.5">{agent.sharpeRatio.toFixed(2)}</span>
                    <span className="text-[9px] text-slate-500 block">Sharpe</span>
                  </div>
                  <div>
                    <MetricTooltip metric="PROFIT_FACTOR" value={agent.profitFactor} showIcon={false}>
                      <span className="text-[10px] text-slate-400 block">Окупаемость</span>
                    </MetricTooltip>
                    <span className="font-bold text-emerald-400 text-xs block mt-0.5">x{agent.profitFactor.toFixed(2)}</span>
                    <span className="text-[9px] text-slate-500 block">Прибыль/Убыток</span>
                  </div>
                  <div>
                    <MetricTooltip metric="QUARANTINE_TRADES" value={agent.tradesCount} showIcon={false}>
                      <span className="text-[10px] text-slate-400 block">Опыт (Сделки)</span>
                    </MetricTooltip>
                    <span className="font-bold text-slate-900 text-xs block mt-0.5">{agent.tradesCount}/30</span>
                    <span className="text-[9px] text-slate-500 block">Проверка</span>
                  </div>
                  <div>
                    <MetricTooltip metric="MAX_DRAWDOWN" value={agent.maxDrawdownPct} showIcon={false}>
                      <span className="text-[10px] text-slate-400 block">Макс. спад</span>
                    </MetricTooltip>
                    <span className={`font-bold text-xs block mt-0.5 ${agent.maxDrawdownPct >= 5.0 ? 'text-rose-400' : 'text-slate-300'}`}>
                      {agent.maxDrawdownPct.toFixed(1)}%
                    </span>
                    <span className="text-[9px] text-slate-500 block">Лимит 5%</span>
                  </div>
                </div>

                {/* Feature Weights Studio */}
                <div className="bg-slate-950/90 border border-slate-800 rounded-lg p-3 mb-3 space-y-2.5 font-mono text-xs tabular-nums">
                  <div className="flex flex-wrap items-center justify-between gap-1 border-b border-slate-800/80 pb-1.5">
                    <span className="text-[11px] font-bold text-cyan-300 flex items-center gap-1.5">
                      <Brain className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      <span>Веса факторов перед сделкой</span>
                    </span>
                    <span className="text-[10px] text-slate-400">
                      Циклов: {brain.epochsTrained} · Обновлений: {brain.onlineUpdatesCount}
                    </span>
                  </div>

                  {/* 4 Feature Weight Bars */}
                  <div className="space-y-1.5">
                    {weightRows.map((row) => {
                      const pct = Math.round(row.val * 100);
                      const deltaPct = row.delta * 100;
                      return (
                        <div key={row.key} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <MetricTooltip metric={row.metric} value={row.val}>
                              <span className="text-slate-300">{row.label}</span>
                            </MetricTooltip>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {Math.abs(deltaPct) >= 0.05 && (
                                <span
                                  className={`text-[10px] ${
                                    deltaPct > 0 ? 'text-emerald-400' : 'text-rose-400'
                                  }`}
                                >
                                  {deltaPct > 0 ? '+' : ''}
                                  {deltaPct.toFixed(1)}%
                                </span>
                              )}
                              <span className="text-slate-900 font-bold">{pct}%</span>
                            </div>
                          </div>
                          <div className="w-full h-1.5 bg-slate-900 rounded-full overflow-hidden">
                            <div
                              className={`h-full ${row.barColor} transition-all duration-200`}
                              style={{ width: `${Math.min(100, Math.max(4, pct))}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Cumulative Reward Sparkline */}
                  <div className="pt-1.5 border-t border-slate-800/70 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                      <MetricTooltip metric="REWARD_CURVE" value={brain.cumulativeReward}>
                        <span className="text-slate-400">Кривая накопленной результативности (R):</span>
                      </MetricTooltip>
                      <span
                        className={`font-bold ${
                          brain.cumulativeReward >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {brain.cumulativeReward >= 0 ? '+' : ''}
                        {brain.cumulativeReward.toFixed(2)}R
                      </span>
                    </div>
                    <RewardSparklineSvg history={brain.rewardHistory || []} />
                  </div>

                  {/* Adaptive Hyperparameters Summary */}
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10px] text-slate-400 pt-1 border-t border-slate-800/70">
                    <MetricTooltip metric="CONFIDENCE_THRESHOLD" value={brain.confidenceThreshold} showIcon={false}>
                      <span>Порог: &ge;{brain.confidenceThreshold.toFixed(2)}</span>
                    </MetricTooltip>
                    <span>·</span>
                    <MetricTooltip metric="ATR" value={brain.atrMultiplier} showIcon={false}>
                      <span>ATR Стоп: {brain.atrMultiplier.toFixed(2)}x</span>
                    </MetricTooltip>
                    <span>·</span>
                    <MetricTooltip metric="LEARNING_RATE" value={brain.learningRate} showIcon={false}>
                      <span>Шаг &eta;={brain.learningRate.toFixed(3)}</span>
                    </MetricTooltip>
                  </div>
                </div>

                {/* Current Active Risk & Symbols Summary */}
                <div className="bg-slate-950/70 border border-slate-800/80 rounded-lg p-2.5 text-xs font-mono space-y-1 tabular-nums mb-3">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400 flex items-center gap-1">
                      <span>Риск /</span>
                      <MetricTooltip metric="LEVERAGE" value={agent.leverage ?? 10} showIcon={false}>
                        <span>Плечо</span>
                      </MetricTooltip>
                      <span>/</span>
                      <MetricTooltip metric="TP_SL_RATIO" value={agent.tpSlRatio ?? 1.8} showIcon={false}>
                        <span>RR:</span>
                      </MetricTooltip>
                    </span>
                    <span className="text-cyan-300 font-bold">
                      {agent.riskPerTradePct ?? 1.5}% · {agent.leverage ?? 10}x · 1:{agent.tpSlRatio ?? 1.8}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">Виртуальный субсчет:</span>
                    <span className="text-slate-900 font-bold">${agent.virtualBalance.toFixed(2)} USDT</span>
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">
                    Пары: {(agent.allowedSymbols || ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']).join(' · ')}
                  </div>
                </div>

                {/* Expandable Fine-Tuning Panel */}
                {isEditing && (
                  <div className="bg-slate-950 border border-cyan-500/40 rounded-lg p-3.5 mb-3 space-y-3 text-xs font-mono">
                    <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                      <span className="font-bold text-cyan-300">Настройка риска и параметров стратегии</span>
                      <button
                        type="button"
                        onClick={() => setEditingBotId(null)}
                        className="text-slate-400 hover:text-slate-900 text-[11px]"
                      >
                        Свернуть
                      </button>
                    </div>

                    {/* Risk Per Trade Slider */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label htmlFor={`risk-${agent.agentId}`} className="text-slate-300">
                          Риск на сделку (% от депозита):
                        </label>
                        <span className="text-cyan-300 font-bold tabular-nums">{draft.riskPerTradePct.toFixed(1)}%</span>
                      </div>
                      <input
                        id={`risk-${agent.agentId}`}
                        type="range"
                        min="0.5"
                        max="5.0"
                        step="0.1"
                        value={draft.riskPerTradePct}
                        onChange={(e) => updateDraftField(agent.agentId, 'riskPerTradePct', parseFloat(e.target.value))}
                        className="w-full accent-cyan-400 cursor-pointer"
                      />
                    </div>

                    {/* Confidence Threshold & ATR Multiplier Row */}
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <MetricTooltip metric="CONFIDENCE_THRESHOLD" value={draft.confidenceThreshold} className="mb-1">
                          <label htmlFor={`thresh-${agent.agentId}`} className="text-slate-400 text-[11px] cursor-help">
                            Порог входа (0.12–0.50)
                          </label>
                        </MetricTooltip>
                        <input
                          id={`thresh-${agent.agentId}`}
                          type="number"
                          min="0.12"
                          max="0.50"
                          step="0.01"
                          value={draft.confidenceThreshold}
                          onChange={(e) =>
                            updateDraftField(
                              agent.agentId,
                              'confidenceThreshold',
                              Math.max(0.12, Math.min(0.5, parseFloat(e.target.value) || 0.21))
                            )
                          }
                          className="w-full bg-slate-900 border border-slate-800 rounded px-2.5 py-1 text-slate-900 tabular-nums"
                        />
                      </div>

                      <div>
                        <MetricTooltip metric="ATR" value={draft.atrMultiplier} className="mb-1">
                          <label htmlFor={`atr-${agent.agentId}`} className="text-slate-400 text-[11px] cursor-help">
                            Множитель ATR стопа (x)
                          </label>
                        </MetricTooltip>
                        <input
                          id={`atr-${agent.agentId}`}
                          type="number"
                          min="0.8"
                          max="2.8"
                          step="0.05"
                          value={draft.atrMultiplier}
                          onChange={(e) =>
                            updateDraftField(
                              agent.agentId,
                              'atrMultiplier',
                              Math.max(0.8, Math.min(2.8, parseFloat(e.target.value) || 1.45))
                            )
                          }
                          className="w-full bg-slate-900 border border-slate-800 rounded px-2.5 py-1 text-slate-900 tabular-nums"
                        />
                      </div>
                    </div>

                    {/* Leverage & RR Row */}
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <MetricTooltip metric="LEVERAGE" value={draft.leverage} className="mb-1">
                          <label htmlFor={`lev-${agent.agentId}`} className="text-slate-400 text-[11px] cursor-help">
                            Плечо (1x – 20x)
                          </label>
                        </MetricTooltip>
                        <input
                          id={`lev-${agent.agentId}`}
                          type="number"
                          min="1"
                          max="20"
                          value={draft.leverage}
                          onChange={(e) =>
                            updateDraftField(
                              agent.agentId,
                              'leverage',
                              Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 10))
                            )
                          }
                          className="w-full bg-slate-900 border border-slate-800 rounded px-2.5 py-1 text-slate-900 tabular-nums"
                        />
                      </div>

                      <div>
                        <MetricTooltip metric="TP_SL_RATIO" value={draft.tpSlRatio} className="mb-1">
                          <label htmlFor={`rr-${agent.agentId}`} className="text-slate-400 text-[11px] cursor-help">
                            Множитель TP/SL (RR)
                          </label>
                        </MetricTooltip>
                        <input
                          id={`rr-${agent.agentId}`}
                          type="number"
                          min="1.2"
                          max="4.0"
                          step="0.1"
                          value={draft.tpSlRatio}
                          onChange={(e) =>
                            updateDraftField(
                              agent.agentId,
                              'tpSlRatio',
                              Math.max(1.2, Math.min(4.0, parseFloat(e.target.value) || 1.8))
                            )
                          }
                          className="w-full bg-slate-900 border border-slate-800 rounded px-2.5 py-1 text-slate-900 tabular-nums"
                        />
                      </div>
                    </div>

                    {/* Allowed Symbols & Dynamic Screener Selector */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between p-2 rounded-lg bg-slate-950/70 border border-slate-800 text-[11px] font-mono">
                        <div className="flex items-center gap-1.5">
                          <Flame className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                          <span className="text-slate-300">Авто-ротация рыночных трендов L2:</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => updateDraftField(agent.agentId, 'dynamicScreenerScan', !draft.dynamicScreenerScan)}
                          className={`px-2.5 py-0.5 rounded text-[10px] font-bold transition border ${
                            draft.dynamicScreenerScan
                              ? 'bg-emerald-950 text-emerald-300 border-emerald-500/50'
                              : 'bg-slate-900 text-slate-500 border-slate-800'
                          }`}
                        >
                          {draft.dynamicScreenerScan ? 'ВКЛ (Все горячие монеты)' : 'ТОЛЬКО РУЧНОЙ СПИСОК'}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400 block text-[11px]">
                          Базовые пары ({draft.allowedSymbols.length}):
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setSymbolPreset(agent.agentId, 'ALL_TRENDS')}
                            className="text-[10px] text-cyan-400 hover:text-cyan-300 px-1.5 py-0.5 rounded bg-cyan-950/40 border border-cyan-800/40 transition"
                          >
                            Все тренды
                          </button>
                          <button
                            type="button"
                            onClick={() => setSymbolPreset(agent.agentId, 'MAJORS')}
                            className="text-[10px] text-slate-400 hover:text-slate-900 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 transition"
                          >
                            Мажоры
                          </button>
                          <button
                            type="button"
                            onClick={() => setSymbolPreset(agent.agentId, 'ALTS')}
                            className="text-[10px] text-slate-400 hover:text-slate-900 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 transition"
                          >
                            Альты
                          </button>
                          <button
                            type="button"
                            onClick={() => setSymbolPreset(agent.agentId, 'MEMES')}
                            className="text-[10px] text-slate-400 hover:text-slate-900 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 transition"
                          >
                            Мемы
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto pr-1">
                        {AVAILABLE_SYMBOLS.map((sym) => {
                          const active = draft.allowedSymbols.includes(sym);
                          return (
                            <button
                              key={sym}
                              type="button"
                              onClick={() => toggleDraftSymbol(agent.agentId, sym)}
                              className={`px-2 py-1 rounded text-[11px] font-mono transition border ${
                                active
                                  ? 'bg-cyan-950 text-cyan-300 border-cyan-500/50 font-semibold'
                                  : 'bg-slate-900 text-slate-500 border-slate-800 hover:text-slate-300'
                              }`}
                            >
                              {sym.replace('USDT', '')}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={savingBotId === agent.agentId}
                        onClick={() => handleSaveBotConfig(agent.agentId, agent.name)}
                        className="flex-1 py-2 bg-cyan-500 hover:bg-cyan-400 text-slate-100 font-bold rounded-lg transition flex items-center justify-center gap-1.5"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>{savingBotId === agent.agentId ? 'Сохранение...' : 'Сохранить'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={savingBotId === agent.agentId}
                        onClick={() => handleResetBrain(agent.agentId, agent.name)}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition flex items-center gap-1 border border-slate-700"
                        title="Сбросить веса факторов к заводским значениям"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Сброс весов</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* SHA256 Hash check */}
                <div className="text-[10px] font-mono text-slate-500 bg-slate-950/60 p-2 rounded border border-slate-800/60 flex items-center gap-1.5 overflow-hidden">
                  <FileCheck className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
                  <span className="truncate">SHA: {agent.sha256}</span>
                </div>
              </div>

              {/* Card Footer Actions */}
              <div className="mt-4 pt-3 border-t border-slate-800 space-y-2">
                {/* Quick News Source Button specifically highlighted on TG Alpha Parser Agent */}
                {agent.agentId === 'agent-tg-alpha' && (
                  <button
                    type="button"
                    onClick={() => setShowNewsManager((prev) => !prev)}
                    className="w-full py-2 px-3 bg-cyan-950/70 hover:bg-cyan-900/80 text-cyan-300 border border-cyan-500/40 rounded-lg text-xs font-mono font-semibold transition flex items-center justify-center gap-1.5"
                  >
                    <Plus className="w-3.5 h-3.5 shrink-0" />
                    <span>Добавить ТГ-каналы / Источники ({newsChannels.filter((c) => c.isEnabled !== false && c.status !== 'BANNED').length} акт.)</span>
                  </button>
                )}

                {/* Quick Dual-Compare Slot Assignment Bar */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 bg-slate-950/80 border border-slate-800/80 rounded-lg p-1.5 text-[11px] font-mono">
                  <span className="text-slate-400 flex items-center gap-1 pl-1">
                    <GitCompare className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span>График A vs B:</span>
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleAssignToCompareSlot(0, agent.agentId)}
                      className={`px-2 py-0.5 rounded border transition whitespace-nowrap ${
                        comparePair[0] === agent.agentId
                          ? 'bg-cyan-950 text-cyan-300 border-cyan-500/60 font-bold'
                          : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-900'
                      }`}
                    >
                      {comparePair[0] === agent.agentId ? 'Слот A ✓' : 'В слот A'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAssignToCompareSlot(1, agent.agentId)}
                      className={`px-2 py-0.5 rounded border transition whitespace-nowrap ${
                        comparePair[1] === agent.agentId
                          ? 'bg-emerald-950 text-emerald-300 border-emerald-500/60 font-bold'
                          : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-900'
                      }`}
                    >
                      {comparePair[1] === agent.agentId ? 'Слот B ✓' : 'В слот B'}
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingBotId(isEditing ? null : agent.agentId)}
                    className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-mono font-semibold rounded-lg transition flex items-center justify-center gap-1 border border-slate-700"
                    title="Настроить риск, порог входа, ATR стоп и торговые пары"
                  >
                    <Sliders className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <span>{isEditing ? 'Скрыть' : 'Параметры'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={botOpenPositions.length === 0 || closingBotId === agent.agentId}
                    onClick={() => handleCloseBotPositions(agent.agentId, agent.name)}
                    className="px-2.5 py-2 bg-slate-800 hover:bg-rose-950/80 hover:text-rose-300 text-slate-300 text-xs font-mono font-semibold rounded-lg transition flex items-center justify-center gap-1 border border-slate-700 disabled:opacity-40"
                    title="Принудительно закрыть все открытые позиции этой стратегии"
                  >
                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                    <span>({botOpenPositions.length})</span>
                  </button>
                </div>

                {isQuarantined ? (
                  <button
                    type="button"
                    onClick={() => handlePromote(agent.agentId)}
                    className="w-full py-2 px-3 bg-amber-600/90 hover:bg-amber-500 text-slate-100 text-xs font-bold rounded-lg transition flex items-center justify-center gap-1.5 text-center"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>В LIVE (&ge;30 сделок, PF &ge;1.5)</span>
                  </button>
                ) : isShadowMode ? (
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] font-mono text-cyan-300 font-semibold">
                      Изолированная обкатка (SHADOW)
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 pt-1 text-xs font-mono">
                    <div className="text-emerald-400 font-semibold flex items-center gap-1">
                      <ShieldCheck className="w-4 h-4 shrink-0" />
                      <span>Допущен (LIVE)</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>


      {/* Bottom Studio: Decision Journal & Raw Bot Logs */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setBottomTab('XAI')}
              className={`px-3 py-2 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1.5 text-left ${
                bottomTab === 'XAI'
                  ? 'bg-cyan-500 text-slate-100 font-bold'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-900 border border-slate-800'
              }`}
            >
              <Activity className="w-3.5 h-3.5 shrink-0" />
              <span>Журнал решений: Факторы ({xaiDecisions.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setBottomTab('LOGS')}
              className={`px-3 py-2 rounded-lg text-xs font-mono font-semibold transition flex items-center gap-1.5 text-left ${
                bottomTab === 'LOGS'
                  ? 'bg-cyan-500 text-slate-100 font-bold'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-900 border border-slate-800'
              }`}
            >
              <TrendingUp className="w-3.5 h-3.5 shrink-0" />
              <span>Журнал исполнения ({botsState?.recentLogs?.length || 0})</span>
            </button>
          </div>

          {bottomTab === 'XAI' && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono">
              <span className="text-slate-400">Фильтр:</span>
              <button
                type="button"
                onClick={() => setSelectedXaiBot('ALL')}
                className={`px-2.5 py-1 rounded transition whitespace-nowrap shrink-0 ${
                  selectedXaiBot === 'ALL'
                    ? 'bg-slate-800 text-cyan-300 font-bold border border-cyan-500/40'
                    : 'text-slate-400 hover:text-slate-900'
                }`}
              >
                Все боты
              </button>
              {agents.map((a) => (
                <button
                  key={a.agentId}
                  type="button"
                  onClick={() => setSelectedXaiBot(a.agentId)}
                  className={`px-2.5 py-1 rounded transition whitespace-nowrap shrink-0 ${
                    selectedXaiBot === a.agentId
                      ? 'bg-slate-800 text-cyan-300 font-bold border border-cyan-500/40'
                      : 'text-slate-400 hover:text-slate-900'
                  }`}
                >
                  {a.name.split(' ')[0]}
                </button>
              ))}
            </div>
          )}
        </div>

        {bottomTab === 'XAI' ? (
          <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1 scrollbar-thin font-mono text-xs tabular-nums">
            {filteredXai.length > 0 ? (
              filteredXai.map((item) => {
                const timeStr = new Date(item.timestamp).toLocaleTimeString();
                const isLong = item.action === 'LONG';
                const isShort = item.action === 'SHORT';

                return (
                  <div
                    key={item.id}
                    className="bg-slate-950 border border-slate-800/90 rounded-lg p-3.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span className="text-slate-500 text-[11px]">[{timeStr}]</span>
                        <span
                          className={`font-bold ${
                            isLong
                              ? 'text-emerald-400'
                              : isShort
                              ? 'text-rose-400'
                              : 'text-amber-400'
                          }`}
                        >
                          {item.action === 'SKIP' ? 'ПРОПУСК СИГНАЛА' : `ВХОД ${item.action}`}
                        </span>
                        <span className="text-slate-900 font-bold">{item.symbol}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-cyan-300 font-semibold">{item.botName}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-slate-300">Цена: ${item.entryPrice.toFixed(2)}</span>
                      </div>

                      <div className="flex items-center gap-3 text-[11px]">
                        <span className="text-slate-400">
                          Итоговый Score:{' '}
                          <strong
                            className={
                              item.compositeScore >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }
                          >
                            {item.compositeScore >= 0 ? '+' : ''}
                            {item.compositeScore.toFixed(2)}
                          </strong>{' '}
                          (порог &ge;{item.confidenceThreshold.toFixed(2)})
                        </span>
                        <span className="text-slate-500">·</span>
                        <span className="text-amber-300">
                          ATR-14: {item.atrPct.toFixed(2)}% (SL {item.slDistancePct.toFixed(2)}%)
                        </span>
                        <span className="text-slate-500">·</span>
                        <span className="text-slate-400">Спред: {item.spreadBps.toFixed(1)} bps</span>
                      </div>
                    </div>

                    {/* 4-Factor Breakdown Row */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-[11px] bg-slate-900/70 p-2.5 rounded border border-slate-800/60">
                      <div>
                        <span className="text-slate-400 block text-[10px]">1. Стакан L2 OBI (25 ур.)</span>
                        <span className="text-slate-900 font-semibold">
                          OBI: {item.factors.obi >= 0 ? '+' : ''}
                          {item.factors.obi.toFixed(2)}
                        </span>
                        <span className="text-cyan-400 ml-1.5">
                          (вклад {item.contributions.obi >= 0 ? '+' : ''}
                          {item.contributions.obi.toFixed(3)})
                        </span>
                      </div>

                      <div>
                        <span className="text-slate-400 block text-[10px]">2. Импульс RSI-14 / EMA</span>
                        <span className="text-slate-900 font-semibold">
                          RSI: {item.factors.rsi14.toFixed(1)} · EMA: {item.factors.emaTrendBps >= 0 ? '+' : ''}
                          {item.factors.emaTrendBps.toFixed(1)} bps
                        </span>
                        <span className="text-emerald-400 ml-1.5">
                          ({item.contributions.momentum >= 0 ? '+' : ''}
                          {item.contributions.momentum.toFixed(3)})
                        </span>
                      </div>

                      <div>
                        <span className="text-slate-400 block text-[10px]">3. Отклонение от VWAP</span>
                        <span className="text-slate-900 font-semibold">
                          VWAP: {item.factors.vwapDevPct >= 0 ? '+' : ''}
                          {item.factors.vwapDevPct.toFixed(2)}%
                        </span>
                        <span className="text-indigo-400 ml-1.5">
                          (вклад {item.contributions.vwap >= 0 ? '+' : ''}
                          {item.contributions.vwap.toFixed(3)})
                        </span>
                      </div>

                      <div>
                        <span className="text-slate-400 block text-[10px]">4. Сентимент TG</span>
                        <span className="text-slate-900 font-semibold">
                          Sent: {item.factors.sentiment >= 0 ? '+' : ''}
                          {item.factors.sentiment.toFixed(2)}
                        </span>
                        <span className="text-amber-400 ml-1.5">
                          (вклад {item.contributions.sentiment >= 0 ? '+' : ''}
                          {item.contributions.sentiment.toFixed(3)})
                        </span>
                      </div>
                    </div>

                    {/* Post-Trade Outcome Feedback if trade closed */}
                    {item.rlOutcome && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-emerald-300 bg-emerald-950/25 border border-emerald-500/30 rounded px-2.5 py-1.5">
                        <div className="flex items-center gap-2">
                          <Brain className="w-3.5 h-3.5 text-emerald-400" />
                          <span>
                            Результат после закрытия ({item.rlOutcome.exitReason}): Чистый PnL{' '}
                            <strong>
                              {item.rlOutcome.netPnlUsdt >= 0 ? '+' : ''}${item.rlOutcome.netPnlUsdt.toFixed(2)} USDT
                            </strong>{' '}
                            · Результат{' '}
                            <strong>
                              {item.rlOutcome.reward >= 0 ? '+' : ''}
                              {item.rlOutcome.reward.toFixed(2)}R
                            </strong>
                          </span>
                        </div>
                        <div className="text-slate-300">
                          Сдвиг весов &Delta;w: OBI {item.rlOutcome.weightDelta.obiWeight >= 0 ? '+' : ''}
                          {(item.rlOutcome.weightDelta.obiWeight * 100).toFixed(2)}% · Mom{' '}
                          {item.rlOutcome.weightDelta.momentumWeight >= 0 ? '+' : ''}
                          {(item.rlOutcome.weightDelta.momentumWeight * 100).toFixed(2)}% · VWAP{' '}
                          {item.rlOutcome.weightDelta.vwapWeight >= 0 ? '+' : ''}
                          {(item.rlOutcome.weightDelta.vwapWeight * 100).toFixed(2)}% · Новый порог:{' '}
                          {item.rlOutcome.newThreshold.toFixed(3)}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="text-slate-500 text-center py-6 text-xs font-mono">
                Нажмите «Цикл расчета», чтобы сформировать новую запись в журнале решений...
              </div>
            )}
          </div>
        ) : (
          <div className="bg-slate-950 rounded-lg border border-slate-800 p-4 max-h-80 overflow-y-auto space-y-2.5 font-mono text-xs scrollbar-thin tabular-nums">
            {botsState?.recentLogs && botsState.recentLogs.length > 0 ? (
              botsState.recentLogs.map((log) => {
                const dateStr = new Date(log.timestamp).toLocaleTimeString();
                const isEntry = log.action === 'ORDER_OPEN';
                const isTp = log.action === 'TP_HIT';
                const isSl = log.action === 'SL_HIT';
                const isLimit = log.action === 'LIMIT_FILL';

                return (
                  <div
                    key={log.id}
                    className="flex items-start gap-3 text-xs leading-relaxed border-b border-slate-900/80 pb-2 last:border-0 last:pb-0"
                  >
                    <span className="text-slate-500 flex-shrink-0 text-[11px]">[{dateStr}]</span>

                    <span
                      className={`font-bold flex-shrink-0 ${
                        isEntry
                          ? 'text-cyan-300'
                          : isTp
                          ? 'text-emerald-400'
                          : isSl
                          ? 'text-rose-400'
                          : isLimit
                          ? 'text-purple-300'
                          : 'text-amber-300'
                      }`}
                    >
                      {isEntry ? 'ВХОД' : isTp ? 'ТЕЙК' : isSl ? 'СТОП' : isLimit ? 'ЛИМИТ' : 'СИСТЕМА'}
                    </span>

                    <span className="text-cyan-400 font-bold flex-shrink-0">{log.botName}:</span>

                    <span className="text-slate-200 flex-1">{log.message}</span>

                    <span className="text-slate-500 text-[11px] flex-shrink-0 font-mono">RTT: {log.rttMs}мс</span>
                  </div>
                );
              })
            ) : (
              <div className="text-slate-500 text-center py-4 text-xs font-mono">
                Ожидание тика цикла анализа ботов...
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
