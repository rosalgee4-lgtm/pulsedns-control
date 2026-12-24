import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { controlPlaneEncryptionSecret } from '@/lib/control-plane-secret';

// Telegram 机器人：发送消息，以及机器人 Token 的加密保存。

export type TelegramConfig = { botToken: string; chatId: string };
export type TelegramResult = { ok: true } | { ok: false; error: string; retryAfterMs?: number };

const REQUEST_TIMEOUT_MS = 10_000;
// Telegram 单条消息上限 4096 个字符。
export const TELEGRAM_MESSAGE_LIMIT = 4096;

export function validBotToken(value: unknown): value is string {
  return typeof value === 'string' && /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(value);
}

// 私聊是正数，群和频道是负数；公开频道也可以用 @用户名。
export function validChatId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/.test(value);
}

export function maskBotToken(value: string) {
  return `${value.slice(0, value.indexOf(':') + 1)}****${value.slice(-4)}`;
}

export async function sendTelegram(config: TelegramConfig, text: string): Promise<TelegramResult> {
  let response: Response;
  let result: { ok?: boolean; description?: unknown; parameters?: { retry_after?: unknown } } | null;
  try {
    response = await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: config.chatId, text, link_preview_options: { is_disabled: true } }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    result = JSON.parse(await response.text() || 'null');
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
  if (response.ok && result?.ok === true) return { ok: true };
  const description = typeof result?.description === 'string' ? result.description.slice(0, 120) : `HTTP ${response.status}`;
  const retryAfter = Number(result?.parameters?.retry_after);
  return { ok: false, error: apiError(response.status, description), ...(retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}) };
}

function apiError(status: number, description: string) {
  if (status === 401 || status === 404) return '机器人 Token 无效，请向 @BotFather 核对';
  if (status === 403) return '机器人没有权限给这个聊天发消息：请先给机器人发一条消息，或把它加进群';
  if (/chat not found/i.test(description)) return '找不到这个聊天 ID：请先给机器人发一条消息（群里要先把机器人加进去），再核对聊天 ID';
  if (status === 429) return 'Telegram 限制了发送频率，稍后自动重试';
  return `Telegram 拒绝了消息：${description}`;
}

// 请求地址里带有机器人 Token，所以错误信息只取错误码，不带出原始内容。
function networkError(error: unknown) {
  if (error instanceof SyntaxError) return 'Telegram 返回了无效响应';
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return '连接 Telegram 超时，请确认面板服务器能访问 api.telegram.org';
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const suffix = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? `（${code}）` : '';
  return `无法连接 Telegram${suffix}，请确认面板服务器能访问 api.telegram.org`;
}

const AAD = Buffer.from('telegram_config_v1');

export async function encryptTelegramConfig(config: TelegramConfig) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await encryptionKey(), iv).setAAD(AAD);
  const sealed = Buffer.concat([cipher.update(JSON.stringify([config.botToken, config.chatId]), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `v1.${iv.toString('base64url')}.${sealed.toString('base64url')}`;
}

// 加密密钥更换过或内容损坏时返回 null，由调用方提示重新填写。
export async function decryptTelegramConfig(value: string): Promise<TelegramConfig | null> {
  try {
    const [version, iv, sealed] = value.split('.');
    if (version !== 'v1') return null;
    const bytes = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(), Buffer.from(iv, 'base64url')).setAAD(AAD).setAuthTag(bytes.subarray(-16));
    const [botToken, chatId] = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString('utf8')) as unknown[];
    return validBotToken(botToken) && validChatId(chatId) ? { botToken, chatId } : null;
  } catch {
    return null;
  }
}

async function encryptionKey() {
  const secret = await controlPlaneEncryptionSecret();
  if (!secret) throw new Error('主控缺少 PULSEDNS_TASK_ENCRYPTION_KEY，无法安全保存 Telegram 机器人 Token');
  return createHash('sha256').update(`PulseDNS:telegram:v1:${secret}`).digest();
}
