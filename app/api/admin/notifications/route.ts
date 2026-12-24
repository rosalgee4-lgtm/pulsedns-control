import { ensureSchema } from '@/db/init';
import { requireApiUser } from '@/lib/auth';
import { removeTelegramConfig, savedTelegramConfig, saveTelegramConfig, telegramStatus } from '@/lib/notifications';
import { sendTelegram, validBotToken, validChatId } from '@/lib/telegram';

// Telegram 通知设置（仅管理员）。Token 加密保存，接口只返回打码后的内容。

export async function GET(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  return Response.json({ telegram: await telegramStatus(auth.db) }, { headers: { 'Cache-Control': 'no-store' } });
}

// 先用新配置发一条测试消息，收到 Telegram 的成功回应才保存。Token 留空表示沿用已保存的。
export async function PUT(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const enteredToken = typeof body?.botToken === 'string' ? body.botToken.trim() : '';
  const chatId = typeof body?.chatId === 'string' ? body.chatId.trim() : '';
  const botToken = enteredToken || (await savedTelegramConfig(auth.db))?.botToken;
  if (!botToken) return Response.json({ error: '请填写机器人 Token' }, { status: 400 });
  if (!validBotToken(botToken)) return Response.json({ error: '机器人 Token 格式无效，应为 @BotFather 给出的「数字:字母」形式' }, { status: 400 });
  if (!validChatId(chatId)) return Response.json({ error: '聊天 ID 格式无效：私聊是一串数字，群是负数' }, { status: 400 });
  const tested = await sendTelegram({ botToken, chatId }, '✅ PulseDNS 通知已开启\n机器离线与恢复、换 IP、解析失败与恢复、开机安装失败时会发到这里。');
  if (!tested.ok) return Response.json({ error: tested.error }, { status: 400 });
  await saveTelegramConfig(auth.db, { botToken, chatId });
  return Response.json({ telegram: await telegramStatus(auth.db) });
}

export async function DELETE(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  await removeTelegramConfig(auth.db);
  return Response.json({ telegram: await telegramStatus(auth.db) });
}
