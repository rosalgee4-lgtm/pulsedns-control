import { and, eq, isNotNull, lte } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { events, nodeDnsRecords, nodes, nodeShares, nyanpassInstances, users } from '@/db/schema';
import { expireAgentTasks } from '@/lib/agent-task-lifecycle';
import { acquireNodeOperationLock, releaseNodeOperationLock } from '@/lib/node-operation-lock';
import { removeReinstallInstance } from '@/lib/reinstall-plan';
import { pauseDnsRecords } from '@/lib/shared-dns';

const busyStatuses = ['pending', 'running'];
const MAX_EXPIRY_MS = 10 * 366 * 24 * 60 * 60 * 1000;

// 到期时间：空值表示长期有效；必须是将来的时间。
export function parseShareExpiry(value: unknown, now = Date.now()): { expiresAt: Date | null } | { error: string } {
  if (value === undefined || value === null || value === '') return { expiresAt: null };
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) return { error: '到期日格式无效' };
  if (time <= now) return { error: '到期日不能早于今天' };
  if (time - now > MAX_EXPIRY_MS) return { error: '到期日最长 10 年' };
  return { expiresAt: new Date(time) };
}

// 取消分享（管理员手动，或到期自动）：一并移除该用户在这台机器上的 Nyanpass 实例登记（并从换机重装清单中去掉）
// 和解析；解析停止同步，并在阿里云上把对应记录设为暂停（不删除）。不会卸载机器上已经安装的服务。
export async function endNodeShare(db: AppDb, input: { nodeId: string; userId: string; reason: { by: string } | { expiredAt: Date } }) {
  const { nodeId, userId, reason } = input;
  const [target] = await db.select({ username: users.username }).from(users).where(eq(users.id, userId)).limit(1);
  if (!target) return { error: '分享不存在', status: 404 } as const;
  const operationId = await acquireNodeOperationLock(db, nodeId);
  if (operationId === undefined) return { error: '节点不存在', status: 404 } as const;
  if (operationId === null) return { error: '节点正在处理其他操作，请稍后重试', status: 409 } as const;
  try {
    // 拿到锁之后再读：探针可能刚刚上报了首个地址。
    const [node] = await db.select({ name: nodes.name, ipv4: nodes.ipv4, ipv6: nodes.ipv6 }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
    if (!node) return { error: '分享不存在', status: 404 } as const;
    const outcome = await db.transaction(async (tx) => {
      const [share] = await tx.select({ expiresAt: nodeShares.expiresAt }).from(nodeShares)
        .where(and(eq(nodeShares.nodeId, nodeId), eq(nodeShares.userId, userId))).for('update');
      if (!share) return { error: '分享不存在', status: 404 } as const;
      // 自动取消前再确认一次：管理员可能刚刚改过到期日。
      if ('expiredAt' in reason && !(share.expiresAt && share.expiresAt <= reason.expiredAt)) return { error: '分享还没有到期', status: 409 } as const;
      const owned = await tx.select({ name: nyanpassInstances.name, status: nyanpassInstances.status }).from(nyanpassInstances)
        .where(and(eq(nyanpassInstances.nodeId, nodeId), eq(nyanpassInstances.ownerId, userId))).for('update');
      const busy = owned.find((instance) => busyStatuses.includes(instance.status));
      if (busy) return { error: `${target.username} 的实例 ${busy.name} 正在等待或执行同步，请等它结束（或先取消排队）后再取消分享`, status: 409 } as const;
      const records = await tx.select({ domainName: nodeDnsRecords.domainName, recordV4: nodeDnsRecords.recordV4, recordV6: nodeDnsRecords.recordV6 }).from(nodeDnsRecords)
        .where(and(eq(nodeDnsRecords.nodeId, nodeId), eq(nodeDnsRecords.ownerId, userId)));
      await tx.delete(nyanpassInstances).where(and(eq(nyanpassInstances.nodeId, nodeId), eq(nyanpassInstances.ownerId, userId)));
      await tx.delete(nodeDnsRecords).where(and(eq(nodeDnsRecords.nodeId, nodeId), eq(nodeDnsRecords.ownerId, userId)));
      await tx.delete(nodeShares).where(and(eq(nodeShares.nodeId, nodeId), eq(nodeShares.userId, userId)));
      await tx.insert(events).values({
        nodeId,
        kind: 'node_unshared',
        message: `${'by' in reason ? `${reason.by} 取消了` : '分享到期，已自动取消'} ${target.username} 对机器 ${node.name} 的分享，移除了 ${owned.length} 个实例登记和 ${records.length} 组解析`,
        createdAt: new Date(),
      });
      return { instances: owned.map((instance) => instance.name), records };
    });
    if ('error' in outcome) return outcome;
    for (const name of outcome.instances) await removeReinstallInstance(db, nodeId, name).catch(() => false);
    const warnings: string[] = [];
    for (const { type, label, error } of await pauseDnsRecords(node, outcome.records)) {
      if (error) warnings.push(`${type} ${label} 暂停失败：${error}`);
      await db.insert(events).values({
        nodeId,
        level: error ? 'error' : 'info',
        kind: error ? 'dns_pause_failed' : 'dns_paused',
        message: error
          ? `${type} 记录 ${label} 已停止同步，但阿里云暂停解析失败：${error}；请到阿里云控制台手动暂停`
          : `${type} 记录 ${label} 已停止同步，并在阿里云上暂停解析`,
        ipType: type,
        dnsOwnerId: userId,
        createdAt: new Date(),
      });
    }
    return { removedInstances: outcome.instances.length, removedRecords: outcome.records.length, warnings };
  } finally {
    await releaseNodeOperationLock(db, nodeId, operationId);
  }
}

// 取消全部已到期的分享。实例正在同步或节点被占用时留到下一轮再试。
export async function expireNodeShares(db: AppDb, now: Date) {
  const expired = await db.select({ nodeId: nodeShares.nodeId, userId: nodeShares.userId }).from(nodeShares)
    .where(and(isNotNull(nodeShares.expiresAt), lte(nodeShares.expiresAt, now)));
  for (const share of expired) {
    // 离线机器上排队的任务没有人领取，先按超时结束，否则会一直挡住取消。
    await expireAgentTasks(db, now, share.nodeId);
    await endNodeShare(db, { ...share, reason: { expiredAt: now } });
  }
}
