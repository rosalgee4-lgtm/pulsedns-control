import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { events, nyanpassInstances } from '@/db/schema';
import { durationLabel } from '@/lib/node-presence';

// 探针每次轮询上报本机 Nyanpass 服务是否在运行（v0.9.3 起）。只看服务进程，不检查 Nyanpass 面板那边是否在线。

const CONFIRM_MS = 60_000;
// 轮询中断超过这个时间（关机、断网）后重新开始观察。
const MAX_POLL_GAP_MS = 3 * 60_000;

type ReportedState = 'running' | 'starting' | 'stopped';

// 格式：v1;名称=状态;名称=状态。旧探针没有这个请求头，格式不认识时同样返回 null（不改变现有状态）。
export function parseServiceStates(header: string | null) {
  const [version, ...entries] = header?.split(';') ?? [];
  if (version !== 'v1') return null;
  const states = new Map<string, ReportedState>();
  for (const entry of entries) {
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,47})=(running|starting|stopped)$/.exec(entry);
    if (!match) return null;
    states.set(match[1], match[2] as ReportedState);
  }
  return states;
}

// 只看已经安装成功的实例。第一次发现没有稳定运行先记为 suspect，一分钟后仍没有恢复才算停止，
// 避免重装、更新时的短暂重启被当成停止；starting 也算没有稳定运行，反复崩溃重启的服务同样会被发现。
// 调用方（api/v1/tasks 的 GET）持有节点操作锁，取消分享和删除节点也要这把锁，不会同时改同一个实例。
export async function recordNyanpassServices(db: AppDb, nodeId: string, header: string | null, now: Date, lastPollAt: Date | null) {
  const states = parseServiceStates(header);
  if (!states) return;
  const interrupted = !lastPollAt || now.getTime() - lastPollAt.getTime() > MAX_POLL_GAP_MS;
  const instances = await db.select({
    id: nyanpassInstances.id,
    name: nyanpassInstances.name,
    state: nyanpassInstances.serviceState,
    changedAt: nyanpassInstances.serviceChangedAt,
  }).from(nyanpassInstances).where(and(eq(nyanpassInstances.nodeId, nodeId), eq(nyanpassInstances.status, 'success')));

  for (const instance of instances) {
    // 机器上没有这个服务，同样算没有运行。
    const running = states.get(instance.name) === 'running';
    if (instance.state === (running ? 'running' : 'stopped')) continue;
    const change = (state: 'running' | 'suspect' | 'stopped') => db.update(nyanpassInstances)
      .set({ serviceState: state, serviceChangedAt: now }).where(eq(nyanpassInstances.id, instance.id));
    if (running) {
      await change('running');
      if (instance.state !== 'stopped') continue;
      const duration = instance.changedAt ? `，停止约 ${durationLabel(now.getTime() - instance.changedAt.getTime())}` : '';
      await db.insert(events).values({ nodeId, kind: 'nyanpass_service_recovered', message: `Nyanpass 实例 ${instance.name} 已恢复运行${duration}`, createdAt: now });
    } else if (instance.state !== 'suspect' || !instance.changedAt || interrupted) {
      await change('suspect');
    } else if (now.getTime() - instance.changedAt.getTime() >= CONFIRM_MS) {
      await change('stopped');
      await db.insert(events).values({ nodeId, level: 'error', kind: 'nyanpass_service_stopped', message: `Nyanpass 实例 ${instance.name} 已停止运行，请到机器上查看 systemctl status ${instance.name}`, createdAt: now });
    }
  }
}
