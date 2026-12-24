import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { affectedRows, type AppDb } from '@/db';
import { agentTasks, events, nodes } from '@/db/schema';

// 机器在线判定：探针约每 10 秒领取一次任务，超过 10 分钟没有任何联系算离线。
// 先超过 8 分钟列为可疑，再由面板连续观察 2 分钟确认。这样面板重启、数据库中断之后，
// 探针有时间重新联系，不会把全部机器误报为离线。
const MINUTE = 60_000;
const CONFIRM_MS = 2 * MINUTE;
const OFFLINE_MINUTES = 10;
// v0.7 及更早的探针不领取任务，只有约 10 分钟一次的地址上报。
const LEGACY_OFFLINE_MINUTES = 30;
// 开机安装期间的心跳租约长度，与 api/v1/provision 一致：租约到期时间减去它就是最近一次心跳。
const PROVISION_LEASE_MS = 2 * MINUTE;

type PresenceNode = Pick<typeof nodes.$inferSelect, 'lastSeenAt' | 'lastTaskPollAt' | 'provisionLeaseExpiresAt'>;

// 可疑机器第一次被观察到的时间；只存在内存里，面板重启后重新观察。
export type PresenceSuspects = Map<string, number>;

function lastContact(node: PresenceNode) {
  // 租约只由机器的安装心跳写入，安装结束后保留，仍代表最后一次心跳的时间。
  const heartbeat = node.provisionLeaseExpiresAt ? node.provisionLeaseExpiresAt.getTime() - PROVISION_LEASE_MS : 0;
  return Math.max(node.lastSeenAt?.getTime() ?? 0, node.lastTaskPollAt?.getTime() ?? 0, heartbeat);
}

function offlineMinutes(node: PresenceNode) {
  return node.lastTaskPollAt ? OFFLINE_MINUTES : LEGACY_OFFLINE_MINUTES;
}

export async function sweepNodePresence(db: AppDb, suspects: PresenceSuspects, now = new Date()) {
  const rows = await db.select({
    id: nodes.id,
    lastSeenAt: nodes.lastSeenAt,
    lastTaskPollAt: nodes.lastTaskPollAt,
    provisionLeaseExpiresAt: nodes.provisionLeaseExpiresAt,
    offlineSince: nodes.offlineSince,
  }).from(nodes).where(or(isNotNull(nodes.lastSeenAt), isNotNull(nodes.lastTaskPollAt)));
  // 探针安装 Nyanpass 时会停止领取任务，最长约 10 分钟；任务租约有效期内视为在线。
  const busy = new Set((await db.select({ nodeId: agentTasks.nodeId }).from(agentTasks)
    .where(and(eq(agentTasks.status, 'running'), gt(agentTasks.leaseExpiresAt, now)))).map((task) => task.nodeId));

  const stale = new Set<string>();
  for (const node of rows) {
    const contact = lastContact(node);
    const minutes = offlineMinutes(node);
    if (busy.has(node.id) || now.getTime() - contact < minutes * MINUTE - CONFIRM_MS) {
      if (node.offlineSince) await markOnline(db, node.id, node.offlineSince, now);
      continue;
    }
    if (node.offlineSince) continue;
    stale.add(node.id);
    const firstObserved = suspects.get(node.id) ?? now.getTime();
    suspects.set(node.id, firstObserved);
    if (now.getTime() - firstObserved < CONFIRM_MS) continue;
    await markOffline(db, node.id, new Date(contact), minutes, now);
  }
  for (const id of suspects.keys()) if (!stale.has(id)) suspects.delete(id);
}

// 状态与事件写在同一个事务里；条件更新保证多个面板进程同时运行时只记录一次。
async function markOffline(db: AppDb, nodeId: string, contact: Date, minutes: number, now: Date) {
  await db.transaction(async (tx) => {
    const changed = await tx.update(nodes).set({ offlineSince: contact }).where(and(
      eq(nodes.id, nodeId),
      isNull(nodes.offlineSince),
      or(isNull(nodes.lastSeenAt), lte(nodes.lastSeenAt, contact)),
      or(isNull(nodes.lastTaskPollAt), lte(nodes.lastTaskPollAt, contact)),
      or(isNull(nodes.provisionLeaseExpiresAt), lte(nodes.provisionLeaseExpiresAt, new Date(contact.getTime() + PROVISION_LEASE_MS))),
    ));
    if (!affectedRows(changed)) return;
    await tx.insert(events).values({ nodeId, level: 'error', kind: 'node_offline', message: `机器离线：已超过 ${minutes} 分钟没有联系面板，可能停机、断网或探针停止运行`, createdAt: now });
  });
}

async function markOnline(db: AppDb, nodeId: string, offlineSince: Date, now: Date) {
  await db.transaction(async (tx) => {
    const changed = await tx.update(nodes).set({ offlineSince: null }).where(and(eq(nodes.id, nodeId), eq(nodes.offlineSince, offlineSince)));
    if (!affectedRows(changed)) return;
    await tx.insert(events).values({ nodeId, kind: 'node_online', message: `机器恢复在线，失联约 ${durationLabel(now.getTime() - offlineSince.getTime())}`, createdAt: now });
  });
}

export function durationLabel(ms: number) {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分钟` : `${hours} 小时`;
  return hours % 24 ? `${Math.floor(hours / 24)} 天 ${hours % 24} 小时` : `${Math.floor(hours / 24)} 天`;
}
