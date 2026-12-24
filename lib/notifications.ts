import { and, asc, eq, gt, gte, inArray, lte, max, sql } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { events, nodes, settings } from '@/db/schema';
import { decryptTelegramConfig, encryptTelegramConfig, maskBotToken, sendTelegram, TELEGRAM_MESSAGE_LIMIT, type TelegramConfig, type TelegramResult } from '@/lib/telegram';

// 通知直接取自事件表：游标记录已经发到哪一条，发送成功才前移，失败时留在原处重试。

const CONFIG_KEY = 'telegram_config';
const CURSOR_KEY = 'notify_cursor';
const ERROR_KEY = 'notify_error';

// 需要通知的事件；新增通知类型只改这里。
const NOTIFY_ICONS: Record<string, string> = {
  node_offline: '🔴',
  node_online: '🟢',
  ip_changed: '🔄',
  dns_failed: '⚠️',
  dns_recovered: '✅',
  nyanpass_bootstrap_failed: '❌',
  nyanpass_bootstrap_uncertain: '❌',
};

const BATCH_SIZE = 30;
const LINE_LIMIT = 400;
// Telegram 长时间不可用时，恢复后不再补发一天以前的旧消息。
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type TelegramStatus = { configured: boolean; botToken: string; chatId: string; error: string | null; errorAt: string | null };

async function readSetting(db: Pick<AppDb, 'select'>, key: string) {
  const [row] = await db.select({ value: settings.value, updatedAt: settings.updatedAt }).from(settings).where(eq(settings.key, key)).limit(1);
  return row ?? null;
}

async function writeSetting(db: Pick<AppDb, 'insert'>, key: string, value: string, now: Date) {
  await db.insert(settings).values({ key, value, updatedAt: now }).onDuplicateKeyUpdate({ set: { value, updatedAt: now } });
}

export async function telegramStatus(db: AppDb): Promise<TelegramStatus> {
  const stored = await readSetting(db, CONFIG_KEY);
  if (!stored) return { configured: false, botToken: '', chatId: '', error: null, errorAt: null };
  const config = await decryptTelegramConfig(stored.value);
  if (!config) return { configured: true, botToken: '', chatId: '', error: '已保存的 Token 无法读取（加密密钥可能更换过），请重新填写', errorAt: null };
  const failure = await readSetting(db, ERROR_KEY);
  return { configured: true, botToken: maskBotToken(config.botToken), chatId: config.chatId, error: failure?.value ?? null, errorAt: failure?.updatedAt.toISOString() ?? null };
}

export async function savedTelegramConfig(db: AppDb) {
  const stored = await readSetting(db, CONFIG_KEY);
  return stored ? decryptTelegramConfig(stored.value) : null;
}

export async function saveTelegramConfig(db: AppDb, config: TelegramConfig) {
  const now = new Date();
  const ciphertext = await encryptTelegramConfig(config);
  await db.transaction(async (tx) => {
    // 首次开启从当前最新事件之后开始，不补发历史事件；修改配置时保留原进度。
    // 游标已存在时这条语句只加锁：等正在进行的发送结束，再换配置和清除旧错误。
    await tx.insert(settings).values({ key: CURSOR_KEY, value: String(await latestEventId(tx)), updatedAt: now })
      .onDuplicateKeyUpdate({ set: { value: sql`${settings.value}` } });
    await writeSetting(tx, CONFIG_KEY, ciphertext, now);
    await tx.delete(settings).where(eq(settings.key, ERROR_KEY));
  });
}

export async function removeTelegramConfig(db: AppDb) {
  await db.transaction(async (tx) => {
    await tx.select({ key: settings.key }).from(settings).where(eq(settings.key, CURSOR_KEY)).for('update');
    await tx.delete(settings).where(inArray(settings.key, [CONFIG_KEY, CURSOR_KEY, ERROR_KEY]));
  });
}

export async function latestEventId(db: Pick<AppDb, 'select'>) {
  const [row] = await db.select({ id: max(events.id) }).from(events);
  return Number(row?.id ?? 0);
}

export type DispatchOutcome = { status: 'idle' | 'sent' } | { status: 'failed'; config: string; error: string; retryAfterMs?: number };

// 发送 (游标, uptoId] 之间的事件，合并成一条消息。游标行加锁（SKIP LOCKED），
// 更新面板时新旧两个进程同时运行也不会重复发送。
export async function dispatchNotifications(db: AppDb, uptoId: number, now = new Date(), blockedConfig?: string): Promise<DispatchOutcome> {
  return db.transaction(async (tx): Promise<DispatchOutcome> => {
    const [cursor] = await tx.select({ value: settings.value }).from(settings).where(eq(settings.key, CURSOR_KEY)).limit(1).for('update', { skipLocked: true });
    if (!cursor || Number(cursor.value) >= uptoId) return { status: 'idle' };
    // 拿到锁之后再读配置：保存和关闭都要等这把锁，不会用旧配置发送或留下旧错误。
    const stored = await readSetting(tx, CONFIG_KEY);
    if (!stored || stored.value === blockedConfig) return { status: 'idle' };
    const config = await decryptTelegramConfig(stored.value);
    if (!config) return { status: 'idle' };
    const pending = await tx.select({ id: events.id, kind: events.kind, message: events.message, nodeName: nodes.name })
      .from(events).innerJoin(nodes, eq(events.nodeId, nodes.id))
      .where(and(gt(events.id, Number(cursor.value)), lte(events.id, uptoId), inArray(events.kind, Object.keys(NOTIFY_ICONS)), gte(events.createdAt, new Date(now.getTime() - MAX_AGE_MS))))
      .orderBy(asc(events.id)).limit(BATCH_SIZE);
    const { text, lastId } = composeMessage(pending);
    if (text) {
      const result: TelegramResult = await sendTelegram(config, text);
      if (!result.ok) {
        await writeSetting(tx, ERROR_KEY, result.error.slice(0, 255), now);
        return { status: 'failed', config: stored.value, error: result.error, retryAfterMs: result.retryAfterMs };
      }
      await tx.delete(settings).where(eq(settings.key, ERROR_KEY));
    }
    // 这一批没有取完时，只前移到已发送的最后一条，剩下的下一轮继续发。
    const finished = pending.length < BATCH_SIZE && lastId === (pending.at(-1)?.id ?? 0);
    await tx.update(settings).set({ value: String(finished ? uptoId : lastId), updatedAt: now }).where(eq(settings.key, CURSOR_KEY));
    return { status: text ? 'sent' : 'idle' };
  });
}

function composeMessage(pending: Array<{ id: number; kind: string; message: string; nodeName: string }>) {
  let text = '';
  let lastId = 0;
  for (const event of pending) {
    const message = Array.from(event.message);
    const entry = `${NOTIFY_ICONS[event.kind]} ${event.nodeName}\n${message.length > LINE_LIMIT ? `${message.slice(0, LINE_LIMIT).join('')}…` : event.message}`;
    const next = text ? `${text}\n\n${entry}` : entry;
    if (next.length > TELEGRAM_MESSAGE_LIMIT) break;
    text = next;
    lastId = event.id;
  }
  return { text, lastId };
}
