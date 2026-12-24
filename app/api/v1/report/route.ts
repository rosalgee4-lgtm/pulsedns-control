import { and, desc, eq, gte, inArray, like, or } from 'drizzle-orm';
import { getDb } from '@/db';
import { ensureSchema } from '@/db/init';
import { events, nodes } from '@/db/schema';
import { syncAliDnsRecord } from '@/lib/alidns';
import { acquireNodeOperationLock, releaseNodeOperationLock } from '@/lib/node-operation-lock';
import { bearerToken, sha256 } from '@/lib/security';
import { cleanText, validIPv4, validIPv6 } from '@/lib/validation';
import { pruneEventsAfterInsert } from '@/lib/event-retention';
import { clearDnsResume, dnsLabel, sharedDnsTargets } from '@/lib/shared-dns';

type AddressType = 'A' | 'AAAA';
type ReportBody = {
  ip?: unknown;
  type?: unknown;
  ipv4?: unknown;
  ipv6?: unknown;
  agentVersion?: unknown;
};

type AddressReport = { type: AddressType; ip: string };
type AppDb = Awaited<ReturnType<typeof getDb>>;

const dnsFailureDedupeMs = 60 * 60 * 1000;

export async function GET(request: Request) {
  const token = request.headers.get('x-secret-token')?.trim() || bearerToken(request.headers.get('authorization'));
  if (!token) return Response.json({ status: 'error', error: '无效的探针凭据' }, { status: 401 });

  await ensureSchema();
  const db = await getDb();
  const [node] = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.tokenHash, await sha256(token))).limit(1);
  if (!node) return Response.json({ status: 'error', error: '未知探针' }, { status: 401 });
  return Response.json({ status: 'ok' });
}

export async function POST(request: Request) {
  const token = request.headers.get('x-secret-token')?.trim() || bearerToken(request.headers.get('authorization'));
  if (!token) return Response.json({ status: 'error', error: '无效的探针凭据' }, { status: 401 });

  await ensureSchema();
  const db = await getDb();
  const [authenticatedNode] = await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.tokenHash, await sha256(token))).limit(1);
  if (!authenticatedNode) return Response.json({ status: 'error', error: '未知探针' }, { status: 401 });

  const body = await request.json().catch(() => null) as ReportBody | null;
  if (!body) return Response.json({ status: 'error', error: 'JSON 请求无效' }, { status: 400 });

  const parsed = parseReports(body);
  if ('error' in parsed) return Response.json({ status: 'error', error: parsed.error }, { status: 400 });

  const operationId = await acquireNodeOperationLock(db, authenticatedNode.id);
  if (operationId === undefined) return Response.json({ status: 'error', error: '未知探针' }, { status: 401 });
  if (operationId === null) return Response.json({ status: 'error', error: '节点正在处理其他操作，请稍后重试' }, { status: 409 });
  try {
    const [node] = await db.select().from(nodes).where(eq(nodes.id, authenticatedNode.id)).limit(1);
    if (!node) return Response.json({ status: 'error', error: '未知探针' }, { status: 401 });
    const now = new Date();
    const failures: string[] = [];
    for (const report of parsed.reports) {
      const [snapshot] = await db.select().from(nodes).where(eq(nodes.id, node.id)).limit(1);
      if (!snapshot) return Response.json({ status: 'error', error: '未知探针' }, { status: 401 });
      const previous = report.type === 'A' ? snapshot.ipv4 : snapshot.ipv6;
      const record = report.type === 'A' ? snapshot.recordV4 : snapshot.recordV6;
      const hasDnsMapping = Boolean(snapshot.syncEnabled && snapshot.domainName && record);

      // 机器分享后，被分享用户的解析与节点自己的记录一起按上报的地址同步。
      // 节点暂停自动同步时，机器主人的附加域名和主记录一起暂停；被分享用户的解析不受影响。
      const sharedTargets = (await sharedDnsTargets(db, node.id, report.type))
        .filter((target) => snapshot.syncEnabled || target.ownerId !== snapshot.ownerId);
      for (const target of sharedTargets) {
        const result = await syncAliDnsRecord(target.domainName, target.record, report.type, report.ip, { enable: target.resume });
        if (!result.ok) {
          failures.push(`${report.type} ${target.label}: ${result.error}`);
          await logDnsFailure(db, { nodeId: node.id, dnsOwnerId: target.ownerId, type: report.type, ip: report.ip, recordLabel: target.label, error: result.error, now });
          continue;
        }
        if (target.resume) await clearDnsResume(db, { recordId: target.id }, report.type);
        if (previous !== report.ip || !('unchanged' in result)) {
          await insertReportEvent(db, {
            nodeId: node.id,
            kind: await dnsSuccessKind(db, { nodeId: node.id, type: report.type, label: target.label }),
            message: previous === report.ip ? `${report.type} 记录 ${target.label} 已重新校准` : `${report.type} 记录 ${target.label} 已同步`,
            dnsOwnerId: target.ownerId,
            ipType: report.type,
            ip: report.ip,
            createdAt: now,
          });
        } else {
          await logDnsRecovery(db, { nodeId: node.id, dnsOwnerId: target.ownerId, type: report.type, ip: report.ip, label: target.label, now });
        }
      }

      if (previous === report.ip && !hasDnsMapping) continue;

      if (hasDnsMapping && snapshot.domainName && record) {
        const resume = report.type === 'A' ? snapshot.resumeV4 : snapshot.resumeV6;
        const result = await syncAliDnsRecord(snapshot.domainName, record, report.type, report.ip, { enable: resume });
        if (!result.ok) {
          if (previous !== report.ip) await updateReportedIp(db, node.id, report, previous, now);
          failures.push(`${report.type}: ${result.error}`);
          await logDnsFailure(db, {
            nodeId: node.id,
            dnsOwnerId: snapshot.ownerId,
            type: report.type,
            ip: report.ip,
            recordLabel: dnsLabel(snapshot.domainName, record),
            shortRecord: record,
            error: result.error,
            now,
          });
          continue;
        }

        if (resume) await clearDnsResume(db, { nodeId: node.id }, report.type);
        const repairedExistingAddress = previous === report.ip && !('unchanged' in result);
        if (previous !== report.ip) await updateReportedIp(db, node.id, report, previous, now);
        if (previous !== report.ip || repairedExistingAddress) {
          await insertReportEvent(db, {
            nodeId: node.id,
            kind: await dnsSuccessKind(db, {
              nodeId: node.id,
              type: report.type,
              label: dnsLabel(snapshot.domainName, record),
              shortRecord: record,
            }),
            message: previous === report.ip
              ? `${report.type} 记录 ${record} 已重新校准`
              : `${report.type} 记录 ${record} 已同步`,
            dnsOwnerId: snapshot.ownerId,
            ipType: report.type,
            ip: report.ip,
            createdAt: now,
          });
        } else {
          await logDnsRecovery(db, {
            nodeId: node.id,
            dnsOwnerId: snapshot.ownerId,
            type: report.type,
            ip: report.ip,
            label: dnsLabel(snapshot.domainName, record),
            shortRecord: record,
            now,
          });
        }
        continue;
      }

      await updateReportedIp(db, node.id, report, previous, now);
      if (previous || sharedTargets.length) continue;
      await insertReportEvent(db, {
        nodeId: node.id,
        kind: 'ip_reported',
        message: `${ipLabel(report.type)} 首次上报：${report.ip}，未绑定 DNS 记录`,
        ipType: report.type,
        ip: report.ip,
        createdAt: now,
      });
    }

    await db.update(nodes).set({
      agentVersion: cleanText(body.agentVersion, 30) || node.agentVersion,
      lastSeenAt: now,
      updatedAt: now,
    }).where(eq(nodes.id, node.id));

    if (failures.length) {
      return Response.json({ status: 'error', reportAccepted: true, error: failures.join('；') }, { status: 502 });
    }
    return Response.json({ status: 'ok' });
  } finally {
    await releaseNodeOperationLock(db, authenticatedNode.id, operationId);
  }
}

// 保存新地址；机器原来有地址时（换 IP）记一条变化事件，首次上报不算变化。
async function updateReportedIp(db: AppDb, nodeId: string, report: AddressReport, previous: string | null, now: Date) {
  await db.update(nodes).set({
    ...(report.type === 'A' ? { ipv4: report.ip } : { ipv6: report.ip }),
    updatedAt: now,
  }).where(eq(nodes.id, nodeId));
  if (!previous) return;
  await insertReportEvent(db, {
    nodeId,
    kind: 'ip_changed',
    message: `${ipLabel(report.type)} 已变化：${previous} → ${report.ip}`,
    ipType: report.type,
    ip: report.ip,
    createdAt: now,
  });
}

function ipLabel(type: AddressType) {
  return type === 'A' ? 'IPv4' : 'IPv6';
}

async function logDnsFailure(db: AppDb, input: {
  nodeId: string;
  dnsOwnerId: string;
  type: AddressType;
  ip: string;
  recordLabel: string;
  shortRecord?: string;
  error: string;
  now: Date;
}) {
  const messagePrefix = `${input.type} 记录 ${input.recordLabel} 同步失败：`;
  const [recent] = await db.select({ id: events.id }).from(events).where(and(
    eq(events.nodeId, input.nodeId),
    eq(events.kind, 'dns_failed'),
    eq(events.ipType, input.type),
    eq(events.ip, input.ip),
    like(events.message, `${escapeLike(messagePrefix)}%`),
    gte(events.createdAt, new Date(input.now.getTime() - dnsFailureDedupeMs)),
  )).limit(1);
  // 一小时内同样的失败不重复记录；但中间已经记过恢复的，再次失败要重新记录。
  if (recent && await hasLatestDnsFailure(db, { nodeId: input.nodeId, type: input.type, label: input.recordLabel, shortRecord: input.shortRecord })) return;
  await insertReportEvent(db, {
    nodeId: input.nodeId,
    level: 'error',
    kind: 'dns_failed',
    message: `${messagePrefix}${input.error}`,
    dnsOwnerId: input.dnsOwnerId,
    ipType: input.type,
    ip: input.ip,
    createdAt: input.now,
  });
}

// 这条记录最近一次解析事件是否为失败。主记录的成功事件历史上只写主机记录（如 awsus），
// 失败事件写完整域名，所以两种写法都要匹配；前缀后面紧跟空格，awsus 不会误配 awsus2。
async function hasLatestDnsFailure(db: AppDb, input: { nodeId: string; type: AddressType; label: string; shortRecord?: string }) {
  const prefixes = [input.label, ...(input.shortRecord && input.shortRecord !== input.label ? [input.shortRecord] : [])]
    .map((name) => like(events.message, `${escapeLike(`${input.type} 记录 ${name} `)}%`));
  const [latest] = await db.select({ kind: events.kind }).from(events).where(and(
    eq(events.nodeId, input.nodeId),
    eq(events.ipType, input.type),
    inArray(events.kind, ['dns_synced', 'dns_recovered', 'dns_failed']),
    or(...prefixes),
  )).orderBy(desc(events.createdAt), desc(events.id)).limit(1);
  return latest?.kind === 'dns_failed';
}

// 这条记录上一次是失败时，本次成功记为「恢复」，与普通同步区分。
async function dnsSuccessKind(db: AppDb, input: { nodeId: string; type: AddressType; label: string; shortRecord?: string }) {
  return await hasLatestDnsFailure(db, input) ? 'dns_recovered' : 'dns_synced';
}

// 校对结果一致且上一条是失败时补记一条恢复事件，避免早已恢复的失败长期排在最前面。
async function logDnsRecovery(db: AppDb, input: {
  nodeId: string;
  dnsOwnerId: string;
  type: AddressType;
  ip: string;
  label: string;
  shortRecord?: string;
  now: Date;
}) {
  if (!await hasLatestDnsFailure(db, input)) return;
  await insertReportEvent(db, {
    nodeId: input.nodeId,
    kind: 'dns_recovered',
    message: `${input.type} 记录 ${input.label} 校对已恢复一致`,
    dnsOwnerId: input.dnsOwnerId,
    ipType: input.type,
    ip: input.ip,
    createdAt: input.now,
  });
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

async function insertReportEvent(db: AppDb, values: typeof events.$inferInsert) {
  const [inserted] = await db.insert(events).values(values).$returningId();
  if (inserted) await pruneEventsAfterInsert(db, inserted.id).catch(() => undefined);
}

function parseReports(body: ReportBody): { reports: AddressReport[] } | { error: string } {
  if (body.ip !== undefined || body.type !== undefined) {
    const type = typeof body.type === 'string' ? body.type.toUpperCase() : '';
    if (type !== 'A' && type !== 'AAAA') return { error: 'type 必须为 A 或 AAAA' };
    const ip = body.ip;
    if (type === 'A') {
      if (!validIPv4(ip)) return { error: 'IPv4 格式无效' };
      return { reports: [{ type: 'A', ip }] };
    }
    if (!validIPv6(ip)) return { error: 'IPv6 格式无效' };
    return { reports: [{ type: 'AAAA', ip }] };
  }

  // 兼容已部署的早期探针；新安装器使用原脚本的 {ip,type} 协议。
  const reports: AddressReport[] = [];
  if (body.ipv4 !== undefined && body.ipv4 !== null && body.ipv4 !== '') {
    if (!validIPv4(body.ipv4)) return { error: 'IPv4 格式无效' };
    reports.push({ type: 'A', ip: body.ipv4 });
  }
  if (body.ipv6 !== undefined && body.ipv6 !== null && body.ipv6 !== '') {
    if (!validIPv6(body.ipv6)) return { error: 'IPv6 格式无效' };
    reports.push({ type: 'AAAA', ip: body.ipv6 });
  }
  if (!reports.length) return { error: '至少需要一个公网地址' };
  return { reports };
}
