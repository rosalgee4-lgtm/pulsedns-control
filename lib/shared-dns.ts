import { and, count, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { nodeDnsRecords, nodes } from '@/db/schema';
import { pauseAliDnsRecord } from '@/lib/alidns';

export type SharedDnsTarget = { id: string; ownerId: string; domainName: string; record: string; label: string; resume: boolean };

// 共享机器上被分享用户添加的某一类型（A / AAAA）解析。
export async function sharedDnsTargets(db: AppDb, nodeId: string, type: 'A' | 'AAAA'): Promise<SharedDnsTarget[]> {
  const rows = await db.select().from(nodeDnsRecords).where(eq(nodeDnsRecords.nodeId, nodeId));
  return rows.flatMap((row) => {
    const record = type === 'A' ? row.recordV4 : row.recordV6;
    return record ? [{ id: row.id, ownerId: row.ownerId, domainName: row.domainName, record, label: dnsLabel(row.domainName, record), resume: type === 'A' ? row.resumeV4 : row.resumeV6 }] : [];
  });
}

// 每个节点的附加域名（机器主人自己添加的解析）上限。
export const MAX_EXTRA_DNS = 10;

export async function countOwnerDnsRecords(db: AppDb, nodeId: string, ownerId: string) {
  const [row] = await db.select({ total: count() }).from(nodeDnsRecords).where(and(eq(nodeDnsRecords.nodeId, nodeId), eq(nodeDnsRecords.ownerId, ownerId)));
  return row?.total ?? 0;
}

// 首次同步成功后清除「待恢复解析」标记，之后的校对不再改动启用状态，保留在阿里云上手动暂停的记录。
export async function clearDnsResume(db: AppDb, target: { nodeId: string } | { recordId: string }, type: 'A' | 'AAAA') {
  const cleared = type === 'A' ? { resumeV4: false } : { resumeV6: false };
  if ('nodeId' in target) await db.update(nodes).set(cleared).where(eq(nodes.id, target.nodeId));
  else await db.update(nodeDnsRecords).set(cleared).where(eq(nodeDnsRecords.id, target.recordId));
}

// 在阿里云上暂停一台机器的一组解析，返回每条的结果。
// 机器从没上报过某类地址时，面板没有同步过对应的记录，不去动它。
// onlyIfCurrent：只暂停仍指向这台机器当前地址的记录。
export async function pauseDnsRecords(machine: { ipv4: string | null; ipv6: string | null }, records: Array<{ domainName: string; recordV4: string | null; recordV6: string | null; onlyIfCurrent?: boolean }>) {
  const results: Array<{ type: 'A' | 'AAAA'; label: string; paused: number; error: string | null }> = [];
  for (const { domainName, recordV4, recordV6, onlyIfCurrent } of records) {
    for (const [type, rr, ip] of [['A', recordV4, machine.ipv4], ['AAAA', recordV6, machine.ipv6]] as const) {
      if (!rr || !ip) continue;
      const result = await pauseAliDnsRecord(domainName, rr, type, onlyIfCurrent ? { onlyValue: ip } : {});
      results.push({ type, label: dnsLabel(domainName, rr), paused: result.ok ? result.paused : 0, error: result.ok ? null : result.error });
    }
  }
  return results;
}

export function dnsLabel(domainName: string, record: string) {
  return record === '@' ? domainName : `${record}.${domainName}`;
}
