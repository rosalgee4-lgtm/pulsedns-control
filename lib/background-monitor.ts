import { getDb, type AppDb } from '@/db';
import { ensureSchema } from '@/db/init';
import { sweepNodePresence, type PresenceSuspects } from '@/lib/node-presence';
import { expireNodeShares } from '@/lib/node-shares';
import { dispatchNotifications, latestEventId } from '@/lib/notifications';
import { expireProvisionAttempts } from '@/lib/provision-lifecycle';

// 面板进程里的定时检查：判定机器离线 / 恢复、让安装超时及时落成事件、取消到期的分享，然后发送通知。

const TICK_MS = 15_000;
// 两次检查间隔过长说明进程或数据库中断过，重新观察可疑机器。
const MAX_TICK_GAP_MS = 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;

export function createMonitor() {
  const suspects: PresenceSuspects = new Map();
  let lastTickAt = 0;
  // 上一轮看到的最新事件 ID。只发送到这里为止：自增 ID 小的事件可能比 ID 大的更晚提交，
  // 晚一轮再处理，避免游标越过还没提交的事件。
  let visibleEventId: number | null = null;
  let backoff: { config: string; failures: number; until: number } | null = null;

  return async function tick(now = new Date()) {
    if (now.getTime() - lastTickAt > MAX_TICK_GAP_MS) suspects.clear();
    let db: AppDb;
    try {
      await ensureSchema();
      db = await getDb();
      await sweepNodePresence(db, suspects, now);
      await expireProvisionAttempts(db, now);
      lastTickAt = now.getTime();

      const uptoId = visibleEventId;
      visibleEventId = await latestEventId(db);
      const blocked = backoff && now.getTime() < backoff.until ? backoff.config : undefined;
      const outcome = uptoId === null ? { status: 'idle' as const } : await dispatchNotifications(db, uptoId, now, blocked);
      if (outcome.status === 'sent') backoff = null;
      if (outcome.status === 'failed') {
        const failures = backoff?.config === outcome.config ? backoff.failures + 1 : 1;
        const delay = Math.max(outcome.retryAfterMs ?? 0, Math.min(TICK_MS * 2 ** failures, MAX_BACKOFF_MS));
        backoff = { config: outcome.config, failures, until: now.getTime() + delay };
      }
    } catch (error) {
      suspects.clear();
      throw error;
    }
    // 暂停解析要访问阿里云，可能较慢，放在最后；失败不影响离线判定和通知，下一轮再试。
    await expireNodeShares(db, now);
  };
}

export function startBackgroundMonitor() {
  const scope = globalThis as { __pulsednsMonitor?: ReturnType<typeof setInterval> };
  if (scope.__pulsednsMonitor) return;
  const tick = createMonitor();
  let running = false;
  let lastError = '';
  scope.__pulsednsMonitor = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await tick();
      lastError = '';
    } catch (error) {
      // 数据库中断时每 15 秒都会失败，同样的错误只记录一次。
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) console.error('[PulseDNS] 后台检查失败：', message);
      lastError = message;
    } finally {
      running = false;
    }
  }, TICK_MS);
  scope.__pulsednsMonitor.unref?.();
}
