import { and, eq } from 'drizzle-orm';
import { affectedRows, isDuplicateKeyError, type AppDb } from '@/db';
import { ensureSchema } from '@/db/init';
import { events, nodes, nodeShares, users } from '@/db/schema';
import { requireApiUser } from '@/lib/auth';
import { endNodeShare, parseShareExpiry } from '@/lib/node-shares';
import { cleanText } from '@/lib/validation';

// 机器分享：只有管理员可以把机器分享给普通用户、设置到期日或取消分享。
// 被分享的用户可以在机器上添加自己的解析与 Nyanpass 实例，看不到安装命令、开机脚本与 root 密码。

async function locate(db: AppDb, nodeId: string, userId: string) {
  const [node] = await db.select({ id: nodes.id, name: nodes.name, ownerId: nodes.ownerId }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  const [target] = await db.select({ id: users.id, username: users.username, role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  return { node, target };
}

export async function POST(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  const { db, user } = auth;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const nodeId = cleanText(body?.nodeId, 64);
  const userId = cleanText(body?.userId, 64);
  if (!nodeId || !userId) return Response.json({ error: '请选择机器和要分享的用户' }, { status: 400 });
  const expiry = parseShareExpiry(body?.expiresAt);
  if ('error' in expiry) return Response.json({ error: expiry.error }, { status: 400 });
  const { node, target } = await locate(db, nodeId, userId);
  if (!node) return Response.json({ error: '节点不存在' }, { status: 404 });
  if (!target || target.role !== 'user') return Response.json({ error: '只能分享给普通用户' }, { status: 400 });
  if (target.id === node.ownerId) return Response.json({ error: '该用户已经是这台机器的所属用户' }, { status: 409 });
  const now = new Date();
  try {
    await db.insert(nodeShares).values({ nodeId, userId, expiresAt: expiry.expiresAt, createdAt: now });
  } catch (error) {
    if (isDuplicateKeyError(error)) return Response.json({ error: `已经分享给 ${target.username}` }, { status: 409 });
    throw error;
  }
  await db.insert(events).values({ nodeId, kind: 'node_shared', message: `${user.username} 把机器 ${node.name} 分享给了 ${target.username}`, createdAt: now });
  return Response.json({ share: { nodeId, userId, username: target.username, expiresAt: expiry.expiresAt?.toISOString() ?? null } }, { status: 201 });
}

// 修改或清除到期日。
export async function PATCH(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const nodeId = cleanText(body?.nodeId, 64);
  const userId = cleanText(body?.userId, 64);
  if (!nodeId || !userId) return Response.json({ error: '缺少机器或用户' }, { status: 400 });
  const expiry = parseShareExpiry(body?.expiresAt);
  if ('error' in expiry) return Response.json({ error: expiry.error }, { status: 400 });
  const updated = await auth.db.update(nodeShares).set({ expiresAt: expiry.expiresAt }).where(and(eq(nodeShares.nodeId, nodeId), eq(nodeShares.userId, userId)));
  if (!affectedRows(updated)) return Response.json({ error: '分享不存在，可能已经到期取消' }, { status: 404 });
  return Response.json({ share: { nodeId, userId, expiresAt: expiry.expiresAt?.toISOString() ?? null } });
}

export async function DELETE(request: Request) {
  await ensureSchema();
  const auth = await requireApiUser(request, { admin: true });
  if ('response' in auth) return auth.response;
  const searchParams = new URL(request.url).searchParams;
  const nodeId = cleanText(searchParams.get('nodeId'), 64);
  const userId = cleanText(searchParams.get('userId'), 64);
  if (!nodeId || !userId) return Response.json({ error: '缺少机器或用户' }, { status: 400 });
  const outcome = await endNodeShare(auth.db, { nodeId, userId, reason: { by: auth.user.username } });
  if ('error' in outcome) return Response.json({ error: outcome.error }, { status: outcome.status });
  return Response.json({ status: 'ok', ...outcome });
}
