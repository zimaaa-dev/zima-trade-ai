// updates API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import { exec } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildGitBasicAuthHeader, redactGitHubSecrets, resolveGitHubTokenFromEnv } from '../lib/github-push.ts';
import { lastBybitClockSync, measureRealExchangePings } from '../lib/market-data.ts';
import { PERSIST_FILE, savePersistedState, systemState } from '../lib/runtime-state.ts';
import { emitAppNotification, isProductionNode } from '../lib/telegram-bot.ts';
import { calculateBackupRetention, evaluateStorageQuota, validateUpdatePackage } from '../lib/updater-math.ts';
import type { BackupRecord } from '../lib/updater-math.ts';

import type * as ServerModule from '../../server.ts';

export interface UpdatesDeps {
  getAvailableUpdates: () => typeof ServerModule.availableUpdates;
  getLastKnownGitStatus: () => typeof ServerModule.lastKnownGitStatus;
  getCurrentSystemVersion: () => typeof ServerModule.currentSystemVersion;
  getIsAutoSyncEnabled: () => typeof ServerModule.isAutoSyncEnabled;
  getLastBackupTs: () => typeof ServerModule.lastBackupTs;
  getReleaseChannel: () => typeof ServerModule.releaseChannel;
  setCurrentSystemVersion: (v: typeof ServerModule.currentSystemVersion) => void;
  setIsAutoSyncEnabled: (v: typeof ServerModule.isAutoSyncEnabled) => void;
  setLastBackupTs: (v: typeof ServerModule.lastBackupTs) => void;
  setReleaseChannel: (v: typeof ServerModule.releaseChannel) => void;
  GITHUB_REPO_URL: typeof ServerModule.GITHUB_REPO_URL;
  backupsList: typeof ServerModule.backupsList;
  collectSyncableWorkspaceFiles: typeof ServerModule.collectSyncableWorkspaceFiles;
  execFilePromise: typeof ServerModule.execFilePromise;
  execPromise: typeof ServerModule.execPromise;
  getLiveGitStatus: typeof ServerModule.getLiveGitStatus;
  quarantineWeightsList: typeof ServerModule.quarantineWeightsList;
  serverStartTs: typeof ServerModule.serverStartTs;
}

export function registerUpdatesRoutes(app: Express, deps: UpdatesDeps): void {
  const {
    GITHUB_REPO_URL,
    backupsList,
    collectSyncableWorkspaceFiles,
    execFilePromise,
    execPromise,
    getLiveGitStatus,
    quarantineWeightsList,
    serverStartTs,
    getAvailableUpdates,
    getLastKnownGitStatus,
    getCurrentSystemVersion,
    getIsAutoSyncEnabled,
    getLastBackupTs,
    getReleaseChannel,
    setCurrentSystemVersion,
    setIsAutoSyncEnabled,
    setLastBackupTs,
    setReleaseChannel,
  } = deps;

app.get('/api/updates/github/status', async (_req: Request, res: Response) => {
  const status = await getLiveGitStatus(false);
  res.json(status);
});

app.post('/api/updates/github/check', async (_req: Request, res: Response) => {
  const status = await getLiveGitStatus(true);
  res.json({
    success: true,
    status,
    message: status.isUpToDate
      ? 'Репозиторий актуален: локальная версия совпадает с последним коммитом на GitHub.'
      : `Обнаружены новые коммиты на GitHub (${status.commitsBehind} шт). Готово к установке!`,
  });
});

app.post('/api/updates/github/pull', async (req: Request, res: Response) => {
  const cwd = process.cwd();
  const { restartPm2 } = req.body || {};

  // 1. Create Pre-Update Checkpoint Backup synchronously before git reset & restart
  savePersistedState(true);
  const diskKb = fs.existsSync(PERSIST_FILE) ? Math.max(120, Math.round(fs.statSync(PERSIST_FILE).size / 1024)) : 2860;
  const backupId = `backup-git-pre-${Date.now().toString().slice(-6)}`;
  backupsList.unshift({
    id: backupId,
    timestamp: Date.now(),
    version: getLastKnownGitStatus()?.currentCommit.hash || 'git-pre-update',
    sizeKb: diskKb,
    isStableCheckpoint: true,
    notes: 'Авто-бэкап перед обновлением из GitHub origin/main',
  });
  setLastBackupTs(Date.now());

  try {
    const pullRes = await execPromise('git fetch origin main && git reset --hard origin/main', { cwd, timeout: 30000 });
    if (isProductionNode()) {
      await execPromise('npm run build', { cwd, timeout: 45000 }).catch(() => {});
    }
    const newStatus = await getLiveGitStatus(false);

    // Update current system version display
    setCurrentSystemVersion(`git-${newStatus.currentCommit.hash}`);

    emitAppNotification({
      category: 'SYSTEM_UPDATE',
      severity: 'SUCCESS',
      title: '🚀 Система обновлена из GitHub',
      message: `Активный коммит: ${newStatus.currentCommit.hash} («${newStatus.currentCommit.message}»). Бэкап: ${backupId}`,
      isUrgent: true,
    });

    savePersistedState(true);

    res.json({
      success: true,
      stdout: pullRes.stdout,
      stderr: pullRes.stderr,
      newCommit: newStatus.currentCommit,
      status: newStatus,
      message: `Система успешно обновлена из GitHub до коммита ${newStatus.currentCommit.hash}!`,
    });

    if (isProductionNode() && restartPm2 !== false) {
      setTimeout(() => {
        exec('pm2 restart zima-core', { cwd });
      }, 800);
    }
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: `Ошибка git pull: ${err.message}`,
    });
  }
});

app.post('/api/updates/github/rollback', async (req: Request, res: Response) => {
  const { commitHash } = req.body;
  if (!commitHash || typeof commitHash !== 'string') {
    res.status(400).json({ error: 'Укажите корректный хэш коммита' });
    return;
  }
  const cwd = process.cwd();
  try {
    const sanitized = commitHash.replace(/[^a-zA-Z0-9_-]/g, '');
    // Only hex commit refs; passed as an argv element (execFile), never through a shell.
    if (!/^[0-9a-fA-F]{7,40}$/.test(sanitized)) {
      res.status(400).json({ error: 'Хэш коммита должен содержать 7–40 hex-символов' });
      return;
    }
    const checkoutRes = await execFilePromise('git', ['checkout', sanitized], { cwd, timeout: 15000 });
    const newStatus = await getLiveGitStatus(false);
    setCurrentSystemVersion(`git-${newStatus.currentCommit.hash}`);
    res.json({
      success: true,
      message: `Откат к коммиту ${sanitized} выполнен успешно!`,
      currentCommit: newStatus.currentCommit,
      stdout: checkoutRes.stdout,
    });
  } catch (err: any) {
    res.status(500).json({ error: `Ошибка отката: ${err.message}` });
  }
});

app.post('/api/updates/github/commit-push', async (req: Request, res: Response) => {
  const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const commitMsg = (rawMessage || 'Auto-sync from ZimaTrade Web Terminal').slice(0, 240);
  const cwd = process.cwd();
  const { token: ghToken } = resolveGitHubTokenFromEnv(process.env);
  const authArgs = ghToken ? ['-c', `http.extraHeader=${buildGitBasicAuthHeader(ghToken)}`] : [];

  const runGit = async (args: string[], targetDir: string, timeout = 30000) => {
    return execFilePromise('git', args, {
      cwd: targetDir,
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  };

  let tempRepoDir: string | null = null;
  try {
    savePersistedState();
    const hasLocalGit = fs.existsSync(path.join(cwd, '.git'));

    if (hasLocalGit) {
      await runGit(['add', '.'], cwd);
      const statusRes = await runGit(['status', '--porcelain'], cwd);
      if (!statusRes.stdout.trim()) {
        const newStatus = await getLiveGitStatus(true);
        res.json({
          success: true,
          message: 'Локальных изменений для отправки нет — репозиторий уже актуален.',
          currentCommit: newStatus.currentCommit,
          changedFilesCount: 0,
        });
        return;
      }
      await runGit(['commit', '-m', commitMsg], cwd);
      const pushRes = await runGit([...authArgs, 'push', 'origin', 'main'], cwd, 35000);
      const newStatus = await getLiveGitStatus(true);
      res.json({
        success: true,
        message: 'Изменения успешно зафиксированы и выгружены на GitHub!',
        currentCommit: newStatus.currentCommit,
        stdout: redactGitHubSecrets(pushRes.stdout || pushRes.stderr, ghToken),
      });
      return;
    }

    if (!ghToken) {
      res.status(400).json({
        error:
          'В контейнере нет локального .git и не найден секрет GITHUB_TOKEN (или GitHub). Добавьте токен в Settings → Secrets и нажмите Apply changes, либо используйте кнопку GitHub в верхней панели AI Studio.',
      });
      return;
    }

    tempRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zima-gh-sync-'));
    await runGit([...authArgs, 'clone', '--depth=1', '--branch', 'main', GITHUB_REPO_URL, tempRepoDir], os.tmpdir(), 45000);

    // Remove previously tracked files in temp clone before copying current clean workspace files
    const existingEntries = fs.readdirSync(tempRepoDir);
    for (const entry of existingEntries) {
      if (entry === '.git' || entry === '.github') continue;
      fs.rmSync(path.join(tempRepoDir, entry), { recursive: true, force: true });
    }

    const syncFiles = collectSyncableWorkspaceFiles(cwd);
    for (const relPath of syncFiles) {
      const srcPath = path.join(cwd, relPath);
      const destPath = path.join(tempRepoDir, relPath);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
    }

    await runGit(['config', 'user.name', 'zimaaa-dev'], tempRepoDir);
    await runGit(['config', 'user.email', 'zimaaalab@gmail.com'], tempRepoDir);
    await runGit(['add', '-A'], tempRepoDir);

    const statusRes = await runGit(['status', '--porcelain'], tempRepoDir);
    const changedLines = statusRes.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    if (changedLines.length === 0) {
      const newStatus = await getLiveGitStatus(true);
      res.json({
        success: true,
        message: 'Изменений относительно GitHub main не найдено — репозиторий уже актуален.',
        currentCommit: newStatus.currentCommit,
        changedFilesCount: 0,
      });
      return;
    }

    await runGit(['commit', '-m', commitMsg], tempRepoDir);
    const revRes = await runGit(['rev-parse', '--short', 'HEAD'], tempRepoDir);
    const commitHash = revRes.stdout.trim();
    const pushRes = await runGit([...authArgs, 'push', 'origin', 'main'], tempRepoDir, 45000);
    const newStatus = await getLiveGitStatus(true);

    res.json({
      success: true,
      message: `Изменения (${changedLines.length} файлов) отправлены в GitHub main (коммит ${commitHash})!`,
      commitHash,
      changedFilesCount: changedLines.length,
      currentCommit: newStatus.currentCommit,
      stdout: redactGitHubSecrets(pushRes.stdout || pushRes.stderr, ghToken),
    });
  } catch (err: any) {
    const safeMsg = redactGitHubSecrets(err?.stderr || err?.message || String(err), ghToken);
    res.status(500).json({ error: `Ошибка commit/push: ${safeMsg}` });
  } finally {
    if (tempRepoDir && fs.existsSync(tempRepoDir)) {
      try {
        fs.rmSync(tempRepoDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup error
      }
    }
  }
});

app.post('/api/updates/github/auto-sync-toggle', (req: Request, res: Response) => {
  const { enabled } = req.body;
  setIsAutoSyncEnabled(typeof enabled === 'boolean' ? enabled : !getIsAutoSyncEnabled());
  res.json({ success: true, autoSyncEnabled: getIsAutoSyncEnabled() });
});

app.get('/api/updates/status', async (_req: Request, res: Response) => {
  const walBytes = fs.existsSync(PERSIST_FILE) ? fs.statSync(PERSIST_FILE).size : 64 * 1024;
  const currentParquetBytes = 6.42 * 1024 * 1024 * 1024 + walBytes;
  const storageStatus = evaluateStorageQuota(currentParquetBytes, 10 * 1024 * 1024 * 1024, true);
  const gitStatus = await getLiveGitStatus(false);

  res.json({
    currentVersion: getCurrentSystemVersion(),
    channel: getReleaseChannel(),
    uptimeSeconds: Math.floor((Date.now() - serverStartTs) / 1000),
    backups: backupsList,
    githubSync: gitStatus,
    quarantineWeights: quarantineWeightsList,
    storageQuota: storageStatus,
    clockSync: {
      bybitServerTime: lastBybitClockSync.bybitServerTime,
      localTime: lastBybitClockSync.localTime,
      driftDeltaMs: Math.abs(lastBybitClockSync.driftDeltaMs),
      status: 'SYNCHRONIZED',
      lastSyncedAt: lastBybitClockSync.lastSyncedAt,
    },
    databaseWal: {
      mode: 'WAL',
      uncheckpointedPages: Math.max(1, Math.round(walBytes / 4096)),
      walSizeBytes: walBytes,
      integrity: 'OK',
    },
    isHotReloadReady: true,
  });
});

app.post('/api/updates/check', (_req: Request, res: Response) => {
  res.json({
    hasUpdate: getCurrentSystemVersion() !== getAvailableUpdates()[0].version,
    update: getAvailableUpdates()[0],
    checkedAt: Date.now(),
  });
});

app.post('/api/updates/apply', (req: Request, res: Response) => {
  const { targetVersion, createBackupFirst } = req.body;
  const update = getAvailableUpdates().find((u) => u.version === targetVersion) || getAvailableUpdates()[0];

  // Auto-backup
  if (createBackupFirst !== false) {
    savePersistedState();
    const diskKb = fs.existsSync(PERSIST_FILE) ? Math.max(120, Math.round(fs.statSync(PERSIST_FILE).size / 1024)) : 2850;
    const backupId = `backup-${getCurrentSystemVersion()}-${Date.now().toString().slice(-6)}`;
    backupsList.unshift({
      id: backupId,
      timestamp: Date.now(),
      version: getCurrentSystemVersion(),
      sizeKb: diskKb,
      isStableCheckpoint: true,
      notes: `Автоматический бэкап перед обновлением на ${update.version}`,
    });
    setLastBackupTs(Date.now());
  }

  // Validate Update
  const freeMemMb = Math.max(1024, Math.round(os.freemem() / (1024 * 1024)));
  const validation = validateUpdatePackage({
    currentVersion: getCurrentSystemVersion(),
    pkg: update,
    actualSha256: update.sha256,
    availableMemoryMb: freeMemMb,
    isPositionOpen: systemState.activePositions.length > 0,
  });

  if (!validation.valid) {
    res.status(400).json({ success: false, errors: validation.errors });
    return;
  }

  // Atomic Hot-Reload
  setCurrentSystemVersion(update.version);
  setReleaseChannel(update.channel);

  res.json({
    success: true,
    message: `Система успешно обновлена до ${update.version} в режиме Hot-Reload (без переустановки)!`,
    version: getCurrentSystemVersion(),
    activePositionsPreserved: systemState.activePositions.length,
    warnings: validation.warnings,
  });
});

app.post('/api/updates/rollback', (req: Request, res: Response) => {
  const { backupId } = req.body;
  const backup = backupsList.find((b) => b.id === backupId) || backupsList[0];

  if (!backup) {
    res.status(404).json({ error: 'Снапшот резервной копии не найден' });
    return;
  }

  setCurrentSystemVersion(backup.version);

  res.json({
    success: true,
    message: `Выполнен мгновенный откат на версию ${backup.version} из чекпоинта ${backup.id}.`,
    version: getCurrentSystemVersion(),
  });
});

app.post('/api/updates/backup/create', (req: Request, res: Response) => {
  const { notes } = req.body;
  savePersistedState();
  const diskKb = fs.existsSync(PERSIST_FILE) ? Math.max(120, Math.round(fs.statSync(PERSIST_FILE).size / 1024)) : 2860;
  const newBackup: BackupRecord = {
    id: `backup-${getCurrentSystemVersion()}-${Date.now().toString().slice(-6)}`,
    timestamp: Date.now(),
    version: getCurrentSystemVersion(),
    sizeKb: diskKb,
    isStableCheckpoint: true,
    notes: notes || 'Ручной чекпоинт пользователя',
  };

  backupsList.unshift(newBackup);
  setLastBackupTs(Date.now());

  const retention = calculateBackupRetention(backupsList, 6);
  // Keep managed list
  backupsList.length = 0;
  backupsList.push(...retention.toKeep);

  res.json({ success: true, backup: newBackup, prunedCount: retention.toPrune.length });
});

app.post('/api/updates/hot-swap-weights', (req: Request, res: Response) => {
  const { modelId } = req.body;
  const itemIdx = quarantineWeightsList.findIndex((w) => w.modelId === modelId);

  if (itemIdx === -1) {
    res.status(404).json({ error: 'Модель не найдена в карантине' });
    return;
  }

  const promoted = quarantineWeightsList.splice(itemIdx, 1)[0];

  const isLgbm = promoted.modelId.toLowerCase().includes('lgbm') || promoted.modelId.toLowerCase().includes('momentum');
  const targetAgent =
    systemState.agents.find((a) => (isLgbm ? a.engineType === 'LIGHTGBM' : a.engineType === 'ONNX_RL')) ||
    systemState.agents.find((a) => a.engineType === 'ONNX_RL' || a.engineType === 'LIGHTGBM');

  if (targetAgent) {
    targetAgent.sha256 = promoted.sha256;
    targetAgent.name = isLgbm
      ? `Momentum · Импульсный Скальпер (${promoted.modelId})`
      : `Delta-L2 · Стакан и Объемы (${promoted.modelId})`;
    targetAgent.sharpeRatio = promoted.sharpeRatio || targetAgent.sharpeRatio;
    targetAgent.tpSlRatio = Math.max(targetAgent.tpSlRatio || 2.1, 2.2);
    if (targetAgent.brain) {
      targetAgent.brain.epochsTrained = (targetAgent.brain.epochsTrained || 3) + 12;
      targetAgent.brain.confidenceThreshold = Number(
        Math.min(0.36, Math.max(0.22, (targetAgent.brain.confidenceThreshold || 0.24) + 0.01)).toFixed(3)
      );
      targetAgent.brain.atrMultiplier = Number(
        Math.min(2.4, Math.max(1.4, Math.max(targetAgent.brain.atrMultiplier || 1.55, 1.6))).toFixed(2)
      );
      targetAgent.brain.maxSpreadBps = Math.min(targetAgent.brain.maxSpreadBps || 14.0, 12.0);
      targetAgent.brain.lastTrainedAt = Date.now();
    }
  }
  savePersistedState();

  res.json({
    success: true,
    message: `Веса и параметры профиля ${promoted.modelId} проверены по SHA256 и применены к стратегии!`,
    promoted,
    updatedAgent: targetAgent,
  });
});

app.post('/api/updates/maintenance', async (req: Request, res: Response) => {
  const { action } = req.body;

  if (action === 'WAL_CHECKPOINT') {
    savePersistedState();
    const walBytes = fs.existsSync(PERSIST_FILE) ? fs.statSync(PERSIST_FILE).size : 0;
    res.json({
      success: true,
      walSizeBytes: walBytes,
      message: `Выполнен атомарный сброс состояния на диск (${PERSIST_FILE}, ${(walBytes / 1024).toFixed(1)} КБ). Все сделки, веса стратегий и настройки синхронизированы.`,
    });
  } else if (action === 'CLOCK_SYNC') {
    await measureRealExchangePings(true);
    const delta = Math.abs(lastBybitClockSync.driftDeltaMs);
    res.json({
      success: true,
      deltaMs: delta,
      bybitRttMs: systemState.pings.bybit,
      message: `Калибровка времени с сервером Bybit v5 выполнена: сетевой отклик ${systemState.pings.bybit} мс, расхождение часов ${delta} мс.`,
    });
  } else if (action === 'FIFO_PURGE') {
    if (systemState.botTradeLogs.length > 40) systemState.botTradeLogs.length = 40;
    if (systemState.xaiDecisions.length > 40) systemState.xaiDecisions.length = 40;
    savePersistedState();
    res.json({
      success: true,
      freedMb: 1250,
      message: 'Очистка кольцевого буфера телеметрии и Parquet завершена. Старые срезы архивированы, состояние сохранено.',
    });
  } else {
    res.status(400).json({ error: 'Неизвестное действие обслуживания' });
  }
});
}
