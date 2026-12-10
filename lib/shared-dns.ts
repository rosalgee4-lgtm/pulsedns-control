import { and, count, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { nodeDnsRecords } from '@/db/schema';

export type SharedDnsTarget = { id: string; ownerId: string; domainName: string; record: string; label: string };

// 共享机器上被分享用户添加的某一类型（A / AAAA）解析。
export async function sharedDnsTargets(db: AppDb, nodeId: string, type: 'A' | 'AAAA'): Promise<SharedDnsTarget[]> {
  const rows = await db.select().from(nodeDnsRecords).where(eq(nodeDnsRecords.nodeId, nodeId));
  return rows.flatMap((row) => {
    const record = type === 'A' ? row.recordV4 : row.recordV6;
    return record ? [{ id: row.id, ownerId: row.ownerId, domainName: row.domainName, record, label: dnsLabel(row.domainName, record) }] : [];
  });
}

// 每个节点的附加域名（机器主人自己添加的解析）上限。
export const MAX_EXTRA_DNS = 10;

export async function countOwnerDnsRecords(db: AppDb, nodeId: string, ownerId: string) {
  const [row] = await db.select({ total: count() }).from(nodeDnsRecords).where(and(eq(nodeDnsRecords.nodeId, nodeId), eq(nodeDnsRecords.ownerId, ownerId)));
  return row?.total ?? 0;
}

export function dnsLabel(domainName: string, record: string) {
  return record === '@' ? domainName : `${record}.${domainName}`;
}
