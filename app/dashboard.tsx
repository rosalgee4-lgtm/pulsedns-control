'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import { copyText } from '@/lib/copy-text';
import { filterEvents } from '@/lib/event-filter';
import { buildAgentUpgradeCommand, PROBE_AGENT_VERSION } from '@/lib/install-command';
import { compareVersions, supportsRemoteUpgrade } from '@/lib/agent-version';

type ViewId = 'overview' | 'nodes' | 'records' | 'domains' | 'nyanpass' | 'activity' | 'settings';

const navigation: Array<{ id: ViewId; label: string; group?: string }> = [
  { id: 'overview', label: '控制面板' },
  { id: 'nodes', label: '节点', group: '探针' },
  { id: 'records', label: 'DNS 记录', group: 'DNS' },
  { id: 'domains', label: '阿里云主域名', group: 'DNS' },
  { id: 'nyanpass', label: '添加Nyanpass实例', group: 'Nyanpass' },
  { id: 'activity', label: '事件日志', group: '审计' },
  { id: 'settings', label: '设置', group: '设置' },
];
const navigationGroups = Array.from(new Set(navigation.map((item) => item.group).filter((group): group is string => Boolean(group))));

const viewDescriptions: Record<ViewId, string> = {
  overview: '查看探针节点、阿里云 DNS 记录和最近的变更。',
  nodes: '查看公网地址、阿里云 DNS 映射和最近一次地址上报。原脚本只在地址首次出现或变化时上报。',
  records: '每个探针上报地址后，主控会把 A 与 AAAA 记录同步到阿里云 DNS。',
  domains: '先添加阿里云账号（AccessKey），再添加主域名并选择它属于哪个账号；添加或修改节点时从下拉框中选择主域名。',
  nyanpass: '保存新的官方命令后，点击同步到机器；探针只会领取固定类型的 Nyanpass 安装任务，不接受任意 Shell。',
  activity: '查看探针注册、IP 变化、DNS 同步和 Nyanpass 实例登记记录。',
  settings: '修改自己的登录密码；管理员还可以开关多用户模式并管理用户。',
};

const viewTitles: Record<ViewId, string> = {
  overview: '控制面板',
  nodes: '探针节点',
  records: 'DNS 记录',
  domains: '阿里云主域名',
  nyanpass: '添加Nyanpass实例',
  activity: '事件日志',
  settings: '设置',
};

function isViewId(value: string): value is ViewId {
  return navigation.some((item) => item.id === value);
}

type ShareRow = { userId: string; username: string; expiresAt: string | null };
type NodeRow = {
  id: string; name: string; region: string; ipv4: string | null; ipv6: string | null;
  recordV4: string | null; recordV6: string | null; lastSeenAt: string | null;
  createdAt: string; updatedAt: string;
  provider: string; domainName: string | null; syncEnabled: boolean;
  agentVersion: string | null; lastTaskPollAt: string | null; nyanpassStatus: string;
  provisionLastCompletedStep: string | null;
  // 离线时为最后一次联系面板的时间，在线为空（由主控判定）。
  offlineSince: string | null;
  installationAvailable: boolean;
  ownerId: string; ownerName?: string;
  // 机器分享：sharedWithMe 表示这台机器是分享给当前用户的；sharedWith 只有管理员能看到。
  sharedWithMe?: boolean; sharedWith?: ShareRow[];
  agentUpgradeStatus?: 'queued' | 'running' | null; agentUpgradeTargetVersion?: string | null;
};
type EventRow = { id: number; nodeId: string; nodeName: string; level: string; kind: string; message: string; createdAt: string };
type DnsRecordRow = { id: string; nodeId: string; nodeName: string; ownerId: string; ownerName: string; domainName: string; recordV4: string | null; recordV6: string | null; assigned?: boolean; createdAt: string };
type NyanpassStatusValue = 'ready' | 'pending' | 'running' | 'success' | 'failed' | 'uncertain' | 'bootstrap' | 'legacy' | '等待安装';
type NyanpassRow = {
  id: string; nodeId: string; nodeName: string; name: string; role: 'inbound' | 'outbound'; panelUrl: string;
  optimize: boolean;
  status: NyanpassStatusValue; lastReportedAt: string | null; syncError: string | null; activeTaskId: string | null; configRevision: number;
  hasCredential: boolean;
  ownerId: string; ownerName?: string | null;
  taskStatus: string | null; taskCreatedAt: string | null; taskClaimedAt: string | null; taskLeaseExpiresAt: string | null;
  // 探针上报的服务运行状态；为空表示未知（旧探针或机器离线）。
  serviceState: 'running' | 'suspect' | 'stopped' | null; serviceChangedAt: string | null;
};
type NyanpassDraft = { name: string; command: string };
type DomainRow = { name: string; ownerId: string; ownerName: string; accountId: string; createdAt: string };
type AliyunAccountRow = { id: string; ownerId: string; ownerName: string; name: string; accessKeyId: string; accessKeySecret: string; createdAt: string };
type SessionUser = { id: string; name: string; role: 'admin' | 'user' };
type AdminUserRow = { id: string; username: string; role: string; nodeCount: number; createdAt: string };
type TelegramState = { configured: boolean; botToken: string; chatId: string; error: string | null; errorAt: string | null };
type AdminState = { multiUserEnabled: boolean; telegram: TelegramState; users: AdminUserRow[] };
type InstallationCommands = { installUrl: string; connectCommand: string; startupScript: string; expiresAt: string | null; node: { id: string; name: string; region: string } };
type CreatedNode = InstallationCommands & { instances: NyanpassRow[]; dnsRecords?: DnsRecordRow[] };
type ExtraDnsDraft = { domainName: string; recordV4: string; recordV6: string };
type CreatedNyanpass = { instance: NyanpassRow };
type DeletedNode = { error?: string; requiresUncertainConfirmation?: boolean; pausedRecords?: number; warnings?: string[] };
type UpdatedNode = { node: NodeRow; events: EventRow[]; warnings: string[] };
type UpdatedNyanpass = { instance: NyanpassRow; event: EventRow };

function emptyNyanpassDraft(): NyanpassDraft {
  return { name: '', command: '' };
}

export default function Dashboard({ basePath, user, initialNodes, initialDomains, initialAliyun, initialEvents, initialNyanpass, initialDnsRecords, initialAdmin }: { basePath: string; user: SessionUser; initialNodes: NodeRow[]; initialDomains: DomainRow[]; initialAliyun: AliyunAccountRow[]; initialEvents: EventRow[]; initialNyanpass: NyanpassRow[]; initialDnsRecords: DnsRecordRow[]; initialAdmin: AdminState | null }) {
  const apiPath = (path: string) => `${basePath}${path}`;
  const [activeView, setActiveView] = useState<ViewId>('overview');
  const [navOpen, setNavOpen] = useState(true);
  const [nodes, setNodes] = useState(initialNodes);
  const [domainList, setDomainList] = useState(initialDomains);
  const [aliyun, setAliyun] = useState(initialAliyun);
  const [adminState, setAdminState] = useState(initialAdmin);
  // 节点只能使用其所属用户自己的主域名。
  const domainsOwnedBy = (ownerId: string) => domainList.filter((domain) => domain.ownerId === ownerId);
  const [events, setEvents] = useState(initialEvents);
  // 事件记录页「加载更多」取回的更早事件；自动刷新只替换最新一页，不影响这里。
  const [olderEvents, setOlderEvents] = useState<{ events: EventRow[]; hasMore: boolean } | null>(null);
  const [loadingOlderEvents, setLoadingOlderEvents] = useState(false);
  const [olderEventsError, setOlderEventsError] = useState('');
  const allEvents = olderEvents ? [...events, ...olderEvents.events.filter((older) => !events.some((event) => event.id === older.id))].sort((a, b) => b.id - a.id) : events;
  const canLoadOlderEvents = olderEvents ? olderEvents.hasMore : events.length >= 100;
  const loadOlderEvents = async () => {
    if (loadingOlderEvents || !allEvents.length) return;
    setLoadingOlderEvents(true);
    setOlderEventsError('');
    try {
      const before = Math.min(...allEvents.map((event) => event.id));
      const response = await fetch(`${basePath}/api/admin/events?before=${before}`, { cache: 'no-store' });
      const result = await response.json().catch(() => ({})) as { events?: EventRow[]; hasMore?: boolean; error?: string };
      if (!response.ok || !Array.isArray(result.events)) throw new Error(result.error ?? `管理接口返回 HTTP ${response.status}`);
      const loaded = result.events;
      setOlderEvents((current) => ({ events: [...(current?.events ?? []), ...loaded], hasMore: Boolean(result.hasMore) }));
    } catch (cause) {
      setOlderEventsError(cause instanceof Error ? cause.message : '无法加载更早的事件');
    } finally {
      setLoadingOlderEvents(false);
    }
  };
  const [nyanpass, setNyanpass] = useState(initialNyanpass);
  const [dnsRecords, setDnsRecords] = useState(initialDnsRecords);
  const [sharingNodeId, setSharingNodeId] = useState<string | null>(null);
  // 从某台机器的「添加实例」打开时，弹窗里预先选好这台机器。
  const [nyanpassPresetNodeId, setNyanpassPresetNodeId] = useState('');
  const sharingNode = nodes.find((node) => node.id === sharingNodeId) ?? null;
  const [showCreate, setShowCreate] = useState(false);
  const [showNyanpass, setShowNyanpass] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeRow | null>(null);
  const [editingNyanpass, setEditingNyanpass] = useState<NyanpassRow | null>(null);
  const [created, setCreated] = useState<InstallationCommands | null>(null);
  const [installationTab, setInstallationTab] = useState<'startup' | 'download'>('startup');
  const [loadingInstallationId, setLoadingInstallationId] = useState<string | null>(null);
  const installationRequest = useRef(0);
  const [createdNyanpass, setCreatedNyanpass] = useState<CreatedNyanpass | null>(null);
  const [nodeNyanpass, setNodeNyanpass] = useState<NyanpassDraft[]>([emptyNyanpassDraft()]);
  const [nodeExtraDns, setNodeExtraDns] = useState<ExtraDnsDraft[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [removingNodeId, setRemovingNodeId] = useState<string | null>(null);
  const [nodeDeleteError, setNodeDeleteError] = useState('');
  const [nodeEditNotice, setNodeEditNotice] = useState('');
  const [deletingNode, setDeletingNode] = useState<NodeRow | null>(null);
  const [editError, setEditError] = useState('');
  const [syncingNyanpassIds, setSyncingNyanpassIds] = useState<Set<string>>(new Set());
  const [nyanpassErrors, setNyanpassErrors] = useState<Record<string, string>>({});
  const [agentUpgrade, setAgentUpgrade] = useState<{ nodeId: string; nodeName: string; command: string } | null>(null);
  const [remoteUpgradeError, setRemoteUpgradeError] = useState('');
  const [restoringNode, setRestoringNode] = useState<NodeRow | null>(null);
  const [restoreError, setRestoreError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copying' | 'success' | 'error'>('idle');
  const [startupCopyFeedback, setStartupCopyFeedback] = useState<'idle' | 'copying' | 'success' | 'error'>('idle');
  const [now, setNow] = useState(0);
  const [insecureTransport, setInsecureTransport] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [lastSuccessfulRefresh, setLastSuccessfulRefresh] = useState(0);
  const refreshSequence = useRef(0);
  const nyanpassRef = useRef(initialNyanpass);
  const reported = nodes.filter((node) => Boolean(node.lastSeenAt)).length;
  const offline = nodes.filter((node) => Boolean(node.offlineSince)).length;
  const online = nodes.filter((node) => Boolean(node.lastSeenAt) && !node.offlineSince).length;
  const records = nodes.reduce((sum, node) => sum + Number(Boolean(node.recordV4)) + Number(Boolean(node.recordV6)), 0);
  const hasActiveNyanpassSync = nyanpass.some((instance) => instance.status === 'pending' || instance.status === 'running');

  useEffect(() => {
    nyanpassRef.current = nyanpass;
  }, [nyanpass]);

  useEffect(() => {
    const syncViewFromUrl = () => {
      const requestedView = window.location.hash.slice(1);
      setActiveView(isViewId(requestedView) ? requestedView : 'overview');
    };

    syncViewFromUrl();
    window.addEventListener('hashchange', syncViewFromUrl);
    return () => {
      window.removeEventListener('hashchange', syncViewFromUrl);
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    let activeController: AbortController | null = null;
    const refresh = async () => {
      if (document.hidden) return;
      activeController?.abort();
      activeController = new AbortController();
      const sequence = ++refreshSequence.current;
      try {
        const response = await fetch(`${basePath}/api/admin/nyanpass`, { cache: 'no-store', signal: activeController.signal });
        if (response.status === 401) { window.location.assign(`${basePath}/login`); return; }
        if (!response.ok) throw new Error(`管理接口返回 HTTP ${response.status}`);
        const result = await response.json() as { instances?: NyanpassRow[]; nodes?: NodeRow[]; events?: EventRow[]; dnsRecords?: DnsRecordRow[] };
        if (!Array.isArray(result.instances) || !Array.isArray(result.nodes) || !Array.isArray(result.events)) throw new Error('管理接口返回内容不完整');
        if (stopped || sequence !== refreshSequence.current) return;
        const refreshedInstances = result.instances;
        const refreshedNodes = result.nodes;
        const previousInstances = nyanpassRef.current;
        nyanpassRef.current = refreshedInstances;
        setRefreshError('');
        setLastSuccessfulRefresh(Date.now());
        setNyanpass(refreshedInstances);
        setCreatedNyanpass((current) => {
          if (!current) return null;
          const updated = refreshedInstances.find((instance) => instance.id === current.instance.id);
          return updated ? { instance: updated } : null;
        });
        setNodes(refreshedNodes);
        setNyanpassErrors((current) => {
          const next = { ...current };
          const refreshTime = Date.now();
          const refreshedIds = new Set(refreshedInstances.map((instance) => instance.id));
          for (const instanceId of Object.keys(next)) {
            if (!refreshedIds.has(instanceId)) delete next[instanceId];
          }
          for (const instance of refreshedInstances) {
            const message = next[instance.id];
            const node = refreshedNodes.find((item) => item.id === instance.nodeId);
            const previous = previousInstances.find((item) => item.id === instance.id);
            const authoritativeStateChanged = Boolean(previous && (
              previous.status !== instance.status
              || previous.activeTaskId !== instance.activeTaskId
              || previous.configRevision !== instance.configRevision
              || previous.syncError !== instance.syncError
            ));
            if (message && authoritativeStateChanged) delete next[instance.id];
            else if (message?.startsWith('探针最近 2 分钟') && node && nodeCanQueueTasks(node, refreshedInstances, refreshTime)) delete next[instance.id];
          }
          return next;
        });
        setEvents(result.events);
        if (Array.isArray(result.dnsRecords)) setDnsRecords(result.dnsRecords);
      } catch (cause) {
        if (stopped || sequence !== refreshSequence.current || (cause instanceof DOMException && cause.name === 'AbortError')) return;
        setRefreshError(cause instanceof Error ? cause.message : '无法连接管理接口');
      }
    };
    const timer = window.setInterval(refresh, hasActiveNyanpassSync || agentUpgrade ? 4_000 : 30_000);
    const refreshWhenVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    void refresh();
    return () => { stopped = true; activeController?.abort(); document.removeEventListener('visibilitychange', refreshWhenVisible); window.clearInterval(timer); };
  }, [basePath, hasActiveNyanpassSync, agentUpgrade]);

  useEffect(() => {
    const updateClock = () => setNow(Date.now());
    const transportTimer = window.setTimeout(() => setInsecureTransport(window.location.protocol === 'http:'), 0);
    const initialTimer = window.setTimeout(updateClock, 0);
    const interval = window.setInterval(updateClock, 30_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearTimeout(transportTimer);
      window.clearInterval(interval);
    };
  }, []);

  async function logout() {
    await fetch(apiPath('/api/auth/logout'), { method: 'POST' }).catch(() => undefined);
    window.location.assign(`${basePath}/login`);
  }

  async function createNode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nodes'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...Object.fromEntries(form), nyanpass: nodeNyanpass, extraDns: nodeExtraDns }) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as CreatedNode & { error?: string };
      if (!response.ok) { setError(result.error ?? '创建失败'); return; }
      refreshSequence.current += 1;
      setCreated(result);
      setInstallationTab('startup');
      setCopyFeedback('idle');
      setStartupCopyFeedback('idle');
      setNyanpass((current) => [...result.instances, ...current]);
      setDnsRecords((current) => [...current, ...(result.dnsRecords ?? [])]);
      setNodes((current) => [{
        id: result.node.id, ownerId: user.id, ownerName: user.name, name: result.node.name, region: result.node.region, ipv4: null, ipv6: null,
        recordV4: String(form.get('recordV4') || '') || null, recordV6: String(form.get('recordV6') || '') || null,
        lastSeenAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        provider: 'alidns', domainName: String(form.get('domainName') || '') || null,
        syncEnabled: true, agentVersion: null, lastTaskPollAt: null, offlineSince: null, nyanpassStatus: 'awaiting', provisionLastCompletedStep: null, installationAvailable: true,
      }, ...current]);
    } catch {
      setError('无法确认节点是否创建成功，请刷新页面核对后再操作。');
    } finally {
      setSaving(false);
    }
  }

  async function createNyanpassInstance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nyanpass'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(form)) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as CreatedNyanpass & { error?: string };
      if (!response.ok) { setError(result.error ?? '创建失败'); return; }
      refreshSequence.current += 1;
      setCreatedNyanpass(result);
      setNyanpass((current) => [result.instance, ...current]);
    } catch {
      setError('无法确认实例是否保存成功，请刷新页面核对后再操作。');
    } finally {
      setSaving(false);
    }
  }

  async function removeNyanpassInstance(instance: NyanpassRow) {
    const confirmation = instance.status === 'uncertain'
      ? `实例 ${instance.name} 的上次执行结果未知，原探针仍可能回传。请先到 VPS 确认安装进程已结束；移除后会失去晚到回执关联，也不会卸载机器上的服务。确认已经核查并继续吗？`
      : `只从控制台移除 ${instance.name} 的登记，不会卸载 VPS 上的服务。继续吗？`;
    if (!window.confirm(confirmation)) return;
    setSyncingNyanpassIds((current) => new Set(current).add(instance.id));
    try {
      const uncertainConfirmation = instance.status === 'uncertain' ? '&confirmUncertain=checked' : '';
      const response = await fetchWithTimeout(apiPath(`/api/admin/nyanpass?id=${encodeURIComponent(instance.id)}${uncertainConfirmation}`), { method: 'DELETE' });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string };
      if (!response.ok) { setNyanpassErrors((current) => ({ ...current, [instance.id]: result.error ?? '移除失败' })); return; }
      refreshSequence.current += 1;
      setNyanpass((current) => current.filter((item) => item.id !== instance.id));
    } catch {
      setNyanpassErrors((current) => ({ ...current, [instance.id]: '无法确认是否已移除，请刷新页面核对。' }));
    } finally {
      setSyncingNyanpassIds((current) => { const next = new Set(current); next.delete(instance.id); return next; });
    }
  }

  async function syncNyanpassInstance(instance: NyanpassRow) {
    const node = nodes.find((item) => item.id === instance.nodeId);
    if (node && isBootstrapLockedStatus(node.nyanpassStatus)) {
      setNyanpassErrors((current) => ({ ...current, [instance.id]: '节点的首次预配尚未安全完成，请先执行或按日志恢复同一条探针对接命令。' }));
      return;
    }
    if (!node || !supportsRemoteSync(node.agentVersion)) {
      if (node) showAgentUpgrade(node);
      return;
    }
    if (!nodeCanQueueTasks(node, nyanpass, now)) {
      setNyanpassErrors((current) => ({ ...current, [instance.id]: '探针最近 2 分钟没有任务心跳，也没有正在执行的有效任务，请检查 VPS 上的 ddns-monitor 服务和网络。' }));
      return;
    }
    setSyncingNyanpassIds((current) => new Set(current).add(instance.id));
    setNyanpassErrors((current) => ({ ...current, [instance.id]: '' }));
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nyanpass/sync'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: instance.id }) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as CreatedNyanpass & { error?: string };
      if (!response.ok) {
        setNyanpassErrors((current) => ({ ...current, [instance.id]: result.error ?? '同步下发失败' }));
        return;
      }
      refreshSequence.current += 1;
      setNyanpass((current) => current.map((item) => item.id === result.instance.id ? result.instance : item));
      setCreatedNyanpass((current) => current?.instance.id === result.instance.id ? result : current);
    } catch {
      setNyanpassErrors((current) => ({ ...current, [instance.id]: '无法连接主控，任务没有确认下发，请稍后重试。' }));
    } finally {
      setSyncingNyanpassIds((current) => { const next = new Set(current); next.delete(instance.id); return next; });
    }
  }

  async function cancelNyanpassSync(instance: NyanpassRow) {
    if (!window.confirm(`取消 ${instance.name} 尚未领取的排队任务？已保存的配置会保留。`)) return;
    setSyncingNyanpassIds((current) => new Set(current).add(instance.id));
    setNyanpassErrors((current) => ({ ...current, [instance.id]: '' }));
    try {
      const response = await fetchWithTimeout(apiPath(`/api/admin/nyanpass/sync?id=${encodeURIComponent(instance.id)}`), { method: 'DELETE' });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string };
      if (!response.ok) {
        setNyanpassErrors((current) => ({ ...current, [instance.id]: result.error ?? '取消排队失败' }));
        return;
      }
      refreshSequence.current += 1;
      setNyanpass((current) => current.map((item) => item.id === instance.id ? { ...item, status: 'ready', activeTaskId: null, taskStatus: null, taskCreatedAt: null, taskClaimedAt: null, taskLeaseExpiresAt: null, syncError: '排队已取消，配置仍可再次同步' } : item));
      setCreatedNyanpass((current) => current?.instance.id === instance.id ? { instance: { ...current.instance, status: 'ready', activeTaskId: null, taskStatus: null, taskCreatedAt: null, taskClaimedAt: null, taskLeaseExpiresAt: null, syncError: '排队已取消，配置仍可再次同步' } } : current);
    } catch {
      setNyanpassErrors((current) => ({ ...current, [instance.id]: '无法连接主控，无法确认是否已经取消。' }));
    } finally {
      setSyncingNyanpassIds((current) => { const next = new Set(current); next.delete(instance.id); return next; });
    }
  }

  function showAgentUpgrade(node: NodeRow) {
    if (saving) return;
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    const resumeCreatedInstance = Boolean(showNyanpass && createdNyanpass?.instance.nodeId === node.id);
    setShowCreate(false); setShowNyanpass(false); setEditingNode(null); setEditingNyanpass(null);
    setCreated(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]);
    if (!resumeCreatedInstance) setCreatedNyanpass(null);
    setError(''); setEditError('');
    setAgentUpgrade({ nodeId: node.id, nodeName: node.name, command: buildAgentUpgradeCommand() });
    setRemoteUpgradeError('');
    setCopyFeedback('idle');
  }

  const hasUncertainInstall = (node: NodeRow) => node.nyanpassStatus === 'failed'
    || nyanpass.some((instance) => instance.nodeId === node.id && instance.status === 'uncertain');

  // 由删除确认弹窗调用；pauseDns 表示同时在阿里云上暂停这台机器的解析。
  async function removeNode(node: NodeRow, pauseDns: boolean) {
    const hasKnownUncertain = hasUncertainInstall(node);
    setDeletingNode(null);
    setRemovingNodeId(node.id);
    setNodeDeleteError(''); setNodeEditNotice('');
    try {
      const provisionConfirmation = isBootstrapLockedStatus(node.nyanpassStatus) ? '&confirmProvisioning=checked' : '';
      const uncertainConfirmation = hasKnownUncertain ? '&confirmUncertain=checked' : '';
      const deleteRequest = (extraConfirmation = '') => fetchWithTimeout(apiPath(`/api/admin/nodes?id=${encodeURIComponent(node.id)}${pauseDns ? '&pauseDns=1' : ''}${provisionConfirmation}${uncertainConfirmation}${extraConfirmation}`), { method: 'DELETE' });
      let response = await deleteRequest();
      let result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as DeletedNode;
      if (!response.ok && result.requiresUncertainConfirmation && !hasKnownUncertain) {
        const verified = window.confirm(`主控检测到节点“${node.name}”还有旧的结果未知任务。请先到 VPS 确认安装进程已经结束；删除后无法再接收回执。确认已经核查并继续吗？`);
        if (!verified) { setNodeDeleteError(result.error ?? '已取消删除'); return; }
        response = await deleteRequest('&confirmUncertain=checked');
        result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as DeletedNode;
      }
      if (!response.ok) { setNodeDeleteError(result.error ?? '删除节点失败'); return; }
      if (result.warnings?.length) setNodeDeleteError(`节点 ${node.name} 已删除，但下面的解析没能在阿里云上暂停，请到阿里云控制台手动处理：${result.warnings.join('；')}`);
      else if (result.pausedRecords) setNodeEditNotice(`节点 ${node.name} 已删除，${result.pausedRecords} 条解析已在阿里云上暂停`);
      refreshSequence.current += 1;
      setNodes((current) => current.filter((item) => item.id !== node.id));
      setNyanpass((current) => current.filter((instance) => instance.nodeId !== node.id));
      setDnsRecords((current) => current.filter((record) => record.nodeId !== node.id));
      setEvents((current) => current.filter((event) => event.nodeId !== node.id));
      setOlderEvents((current) => current && { ...current, events: current.events.filter((event) => event.nodeId !== node.id) });
    } catch {
      setNodeDeleteError('无法确认节点是否已经删除，请刷新页面核对。');
    } finally {
      setRemovingNodeId(null);
    }
  }

  async function updateNode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingNode) return;
    setSaving(true); setEditError(''); setNodeEditNotice('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nodes'), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editingNode.id, name: form.get('name'), domainName: form.get('domainName'), recordV4: form.get('recordV4'), recordV6: form.get('recordV6'), syncEnabled: form.get('syncEnabled') === 'on' }),
      });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as UpdatedNode & { error?: string };
      if (!response.ok) { setEditError(result.error ?? '修改失败'); return; }
      refreshSequence.current += 1;
      setNodes((current) => current.map((node) => node.id === result.node.id ? result.node : node));
      setNyanpass((current) => current.map((instance) => instance.nodeId === result.node.id ? { ...instance, nodeName: result.node.name } : instance));
      setEvents((current) => [...result.events, ...current.map((item) => item.nodeId === result.node.id ? { ...item, nodeName: result.node.name } : item)].slice(0, 100));
      setOlderEvents((current) => current && { ...current, events: current.events.map((item) => item.nodeId === result.node.id ? { ...item, nodeName: result.node.name } : item) });
      setNodeEditNotice(result.warnings.length ? `配置已保存；${result.warnings.join('；')}` : '节点配置已保存；已有地址且启用同步时，DNS 已立即刷新。');
      setEditingNode(null);
    } catch {
      setEditError('无法确认修改是否保存成功，请刷新页面核对后再操作。');
    } finally {
      setSaving(false);
    }
  }

  async function updateNyanpassInstance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingNyanpass) return;
    setSaving(true); setEditError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nyanpass'), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingNyanpass.id,
          name: editingNyanpass.name,
          command: form.get('command'),
          confirmUncertain: editingNyanpass.status === 'uncertain' ? 'checked' : undefined,
        }),
      });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as UpdatedNyanpass & { error?: string };
      if (!response.ok) { setEditError(result.error ?? '修改失败'); return; }
      refreshSequence.current += 1;
      setNyanpass((current) => current.map((instance) => instance.id === result.instance.id ? result.instance : instance));
      setNyanpassErrors((current) => { const next = { ...current }; delete next[result.instance.id]; return next; });
      setEvents((current) => [result.event, ...current].slice(0, 100));
      setEditingNyanpass(null);
    } catch {
      setEditError('无法确认修改是否保存成功，请刷新页面核对后再操作。');
    } finally {
      setSaving(false);
    }
  }

  function updateNodeExtraDns(index: number, field: keyof ExtraDnsDraft, value: string) {
    setNodeExtraDns((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: value } : item));
  }
  // 附加域名：记录的拥有者就是机器主人（被分享用户添加或被分配的解析不算）。
  const extraDnsRecords = dnsRecords.filter((record) => nodes.some((node) => node.id === record.nodeId && node.ownerId === record.ownerId));
  function updateNodeNyanpass(index: number, field: keyof NyanpassDraft, value: string | boolean) {
    setNodeNyanpass((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: value } : item));
  }

  async function openNodeInstallation(node: NodeRow) {
    if (!node.installationAvailable) { setRestoreError(''); setRestoringNode(node); return; }
    const requestId = ++installationRequest.current;
    setLoadingInstallationId(node.id);
    setNodeDeleteError('');
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nodes'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'installation', id: node.id }),
      });
      const result = await response.json() as InstallationCommands & { error?: string };
      if (requestId !== installationRequest.current) return;
      if (!response.ok) { setNodeDeleteError(result.error ?? '无法取得安装命令'); return; }
      setCreated(result);
      setInstallationTab('startup');
      setCopyFeedback('idle');
      setStartupCopyFeedback('idle');
      setShowCreate(true);
    } catch {
      if (requestId === installationRequest.current) setNodeDeleteError('安装命令读取失败，请重试');
    } finally {
      if (requestId === installationRequest.current) setLoadingInstallationId(null);
    }
  }

  async function restoreInstallation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!restoringNode) return;
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setRestoreError('');
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nodes'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'restoreInstallation', id: restoringNode.id, agentToken: form.get('agentToken'), rootPassword: form.get('rootPassword'), bbrProfile: form.get('bbrProfile'),
          instances: nyanpass.filter((instance) => instance.nodeId === restoringNode.id).map((instance) => ({ id: instance.id, command: form.get(`command-${instance.id}`) ?? '' })),
        }),
      });
      const result = await response.json() as InstallationCommands & { error?: string };
      if (!response.ok) { setRestoreError(result.error ?? '补存安装命令失败'); return; }
      const nodeId = restoringNode.id;
      setNodes((current) => current.map((node) => node.id === nodeId ? { ...node, installationAvailable: true } : node));
      setRestoringNode(null);
      setCreated(result);
      setInstallationTab('startup');
      setCopyFeedback('idle');
      setStartupCopyFeedback('idle');
      setShowCreate(true);
    } catch {
      setRestoreError('补存安装命令失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  async function copyInstallCommand(command: string) {
    setCopyFeedback('copying');
    setCopyFeedback(await copyText(command) ? 'success' : 'error');
  }

  async function copyStartupScript(script: string) {
    setStartupCopyFeedback('copying');
    setStartupCopyFeedback(await copyText(script) ? 'success' : 'error');
  }

  function closeModal() {
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    if (saving) return;
    setShowCreate(false); setCreated(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]); setError(''); setCopyFeedback('idle'); setStartupCopyFeedback('idle');
  }
  function closeNyanpassModal() {
    if (saving) return;
    setShowNyanpass(false); setCreatedNyanpass(null); setError(''); setCopyFeedback('idle');
  }
  function closeNodeEditModal() {
    if (saving) return;
    setEditingNode(null); setEditError('');
  }
  function closeNyanpassEditModal() {
    if (saving) return;
    setEditingNyanpass(null); setEditError('');
  }
  function openCreateModal() {
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    if (saving) return;
    setShowNyanpass(false); setEditingNode(null); setEditingNyanpass(null); setAgentUpgrade(null);
    setCreated(null); setCreatedNyanpass(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]);
    setError(''); setEditError(''); setCopyFeedback('idle'); setStartupCopyFeedback('idle'); setShowCreate(true);
  }
  function openNyanpassModal(nodeId = '') {
    if (saving) return;
    setNyanpassPresetNodeId(nodeId);
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    setShowCreate(false); setEditingNode(null); setEditingNyanpass(null); setAgentUpgrade(null);
    setCreated(null); setCreatedNyanpass(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]);
    setError(''); setEditError(''); setCopyFeedback('idle'); setShowNyanpass(true);
  }
  function beginNodeEdit(node: NodeRow) {
    if (saving) return;
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    setShowCreate(false); setShowNyanpass(false); setEditingNyanpass(null); setAgentUpgrade(null);
    setCreated(null); setCreatedNyanpass(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]);
    setError(''); setCopyFeedback('idle'); setEditingNode(node); setEditError('');
  }
  function beginNyanpassEdit(instance: NyanpassRow) {
    if (saving) return;
    if (instance.status === 'uncertain' && !window.confirm('请先到 VPS 确认旧任务已停止。结果未知时重新同步可能重复安装；确认已经检查并继续修改吗？')) return;
    installationRequest.current += 1;
    setLoadingInstallationId(null);
    setShowCreate(false); setShowNyanpass(false); setEditingNode(null); setAgentUpgrade(null);
    setCreated(null); setCreatedNyanpass(null); setNodeNyanpass([emptyNyanpassDraft()]); setNodeExtraDns([]);
    setError(''); setCopyFeedback('idle'); setEditingNyanpass(instance); setEditError('');
  }
  const upgradedAgentNode = agentUpgrade ? nodes.find((node) => node.id === agentUpgrade.nodeId) : null;
  const agentUpgradeReady = Boolean(upgradedAgentNode && supportsRemoteSync(upgradedAgentNode.agentVersion) && hasRecentTaskPoll(upgradedAgentNode, now));
  // 0.9.0 起的探针支持在面板上直接升级（被分享的用户不能升级机器上的探针）。
  const canRemoteUpgrade = Boolean(upgradedAgentNode && !upgradedAgentNode.sharedWithMe && supportsRemoteUpgrade(upgradedAgentNode.agentVersion));
  const agentIsLatest = Boolean(upgradedAgentNode && compareVersions(upgradedAgentNode.agentVersion, PROBE_AGENT_VERSION) >= 0);

  async function startRemoteUpgrade() {
    if (!upgradedAgentNode) return;
    setSaving(true); setRemoteUpgradeError('');
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/nodes'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'agentUpgrade', id: upgradedAgentNode.id }) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { node?: NodeRow; error?: string };
      if (!response.ok || !result.node) { setRemoteUpgradeError(result.error ?? '无法开始升级'); return; }
      const updated = result.node;
      setNodes((current) => current.map((node) => node.id === updated.id ? { ...node, ...updated } : node));
    } catch {
      setRemoteUpgradeError('无法确认是否已开始升级，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }
  const createdNyanpassNode = createdNyanpass ? nodes.find((node) => node.id === createdNyanpass.instance.nodeId) : null;
  const createdNyanpassNodeReady = Boolean(createdNyanpassNode && supportsRemoteSync(createdNyanpassNode.agentVersion) && nodeCanQueueTasks(createdNyanpassNode, nyanpass, now));
  const editingNyanpassRequiresCommand = Boolean(editingNyanpass && requiresFreshNyanpassCommand(editingNyanpass));
  const hasModal = showCreate || showNyanpass || Boolean(editingNode) || Boolean(editingNyanpass) || Boolean(agentUpgrade) || Boolean(sharingNode) || Boolean(deletingNode);

  return (
    <main className={`app-shell${navOpen ? '' : ' nav-collapsed'}`}>
      <header className="console-topbar" inert={hasModal}>
        <div className="console-brand"><span className="brand-word">Pulse<b>DNS</b></span><span className="console-service">DDNS 控制台</span></div>
        <div className="top-actions"><span className={`sync-state${refreshError ? ' error' : ''}`} title={refreshError || (lastSuccessfulRefresh ? `上次刷新：${new Date(lastSuccessfulRefresh).toLocaleTimeString()}` : '页面已由主控加载')}><i /> {refreshError ? '状态刷新失败' : '主控在线'}</span><span className="user-chip" title={user.role === 'admin' ? '管理员' : '普通用户'}>{user.name.slice(0, 1).toUpperCase()}</span><span className="user-name">{user.name}</span><button type="button" className="logout-button" onClick={() => void logout()}>退出</button></div>
      </header>
      <nav className="console-breadcrumb" aria-label="当前位置" inert={hasModal}>
        <button type="button" className="console-nav-toggle" aria-label={navOpen ? '收起导航' : '展开导航'} aria-expanded={navOpen} onClick={() => setNavOpen((open) => !open)}><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M6 3v10" stroke="currentColor" strokeWidth="1.5" /></svg></button>
        <a href="#overview" onClick={() => setActiveView('overview')}>PulseDNS</a><span className="crumb-sep" aria-hidden="true">/</span><span aria-current="page">{viewTitles[activeView]}</span>
      </nav>

      <div className="console-body">
        <aside className="sidebar" inert={hasModal}>
          <div className="sidebar-head"><span>PulseDNS</span><button type="button" className="sidebar-collapse" aria-label="收起导航" onClick={() => setNavOpen(false)}>‹</button></div>
          <nav aria-label="主导航">
            {navigation.filter((item) => !item.group).map((item) => <NavLink key={item.id} item={item} active={activeView === item.id} onSelect={setActiveView} />)}
            {navigationGroups.map((group) => <div className="nav-group" key={group}>
              <p className="nav-group-title">{group}</p>
              {navigation.filter((item) => item.group === group).map((item) => <NavLink key={item.id} item={item} active={activeView === item.id} onSelect={setActiveView} />)}
            </div>)}
          </nav>
          <div className="sidebar-foot"><span className="health-dot" /> 主控运行正常<small>v0.9.3 · {nodes.length} 个探针</small></div>
        </aside>

        <section className="workspace" inert={hasModal}>
          <header className="page-header">
            <div><h1 aria-live="polite">{viewTitles[activeView]}</h1><p>{viewDescriptions[activeView]}</p></div>
            <div className="page-actions"><button className="primary-button" onClick={openCreateModal}>添加节点</button></div>
          </header>

          <div className="content" data-view={activeView}>
            {refreshError && <p className="transport-warning" role="alert"><strong>状态刷新中断：</strong>{refreshError}。当前状态可能已过期，系统会自动重试{lastSuccessfulRefresh ? `；上次成功刷新于 ${new Date(lastSuccessfulRefresh).toLocaleTimeString()}` : ''}。</p>}
            {activeView === 'overview' && <>
              <section className="panel" aria-label="资源概况">
                <div className="panel-heading"><h3>资源概况</h3></div>
                <div className="summary-grid">
                  <div className="summary-item"><span>已登记节点</span><strong>{nodes.length}</strong><small>DDNS 探针</small></div>
                  <div className="summary-item"><span>托管记录</span><strong>{records}</strong><small>阿里云 DNS</small></div>
                  <div className="summary-item"><span>最近事件</span><strong>{events.length}</strong><small>已审计</small></div>
                  <div className="summary-item"><span>在线机器</span><strong>{online} <em>/ {nodes.length}</em></strong><small className={offline || nodes.length - reported ? 'warning' : ''}>{!nodes.length ? '暂无节点' : offline ? `${offline} 台离线` : nodes.length - reported ? '等待首次上报' : '全部在线'}</small></div>
                </div>
              </section>
              <NodesPanel nodes={nodes} user={user} instances={nyanpass} onCreateInstance={openNyanpassModal} onShare={(node) => setSharingNodeId(node.id)} now={now} onCreate={openCreateModal} onEdit={beginNodeEdit} onRemove={setDeletingNode} onInstall={openNodeInstallation} onUpgrade={showAgentUpgrade} loadingInstallationId={loadingInstallationId} removingNodeId={removingNodeId} deleteError={nodeDeleteError} notice={nodeEditNotice} />
              <ActivityPanel events={events} now={now} limit={5} />
            </>}

            {activeView === 'nodes' && <section className="view-page" aria-label={viewTitles.nodes}>
              <NodesPanel nodes={nodes} user={user} instances={nyanpass} onCreateInstance={openNyanpassModal} onShare={(node) => setSharingNodeId(node.id)} now={now} onCreate={openCreateModal} onEdit={beginNodeEdit} onRemove={setDeletingNode} onInstall={openNodeInstallation} onUpgrade={showAgentUpgrade} loadingInstallationId={loadingInstallationId} removingNodeId={removingNodeId} deleteError={nodeDeleteError} notice={nodeEditNotice} />
            </section>}
  
            {activeView === 'records' && <section className="view-page" aria-label={viewTitles.records}>
              <DnsPanel nodes={nodes.filter((node) => !node.sharedWithMe)} extras={extraDnsRecords} onCreate={openCreateModal} onEdit={beginNodeEdit} notice={nodeEditNotice} />
              <SharedDnsPanel apiPath={apiPath} user={user} nodes={nodes} records={dnsRecords.filter((record) => !extraDnsRecords.includes(record))} domains={domainsOwnedBy(user.id)} onRecordsChange={setDnsRecords} onEvents={(added) => setEvents((current) => [...added, ...current].slice(0, 100))} />
            </section>}
  
            {activeView === 'domains' && <section className="view-page" aria-label={viewTitles.domains}>
              <AliyunDomainsPanel apiPath={apiPath} user={user} domains={domainList} onDomainsChange={setDomainList} accounts={aliyun} onAccountsChange={setAliyun} nodes={nodes} />
            </section>}
  
            {activeView === 'nyanpass' && <section className="view-page" aria-label={viewTitles.nyanpass}>
              {insecureTransport && <p className="transport-warning" role="alert"><strong>当前是 HTTP：</strong>这是本机演示模式（PULSEDNS_ALLOW_HTTP=1），链路没有加密。正式部署请按 README 用宝塔反向代理开启 HTTPS，未经 HTTPS 的登录会被拒绝。</p>}
              <NyanpassPanel user={user} instances={nyanpass} nodes={nodes} hasNodes={Boolean(nodes.length)} syncingIds={syncingNyanpassIds} errors={nyanpassErrors} now={now} onCreate={openNyanpassModal} onEdit={beginNyanpassEdit} onRemove={removeNyanpassInstance} onSync={syncNyanpassInstance} onCancel={cancelNyanpassSync} onUpgrade={showAgentUpgrade} />
            </section>}
  
            {activeView === 'settings' && <section className="view-page" aria-label={viewTitles.settings}>
              <SettingsPanel apiPath={apiPath} user={user} admin={adminState} onAdminChange={setAdminState} />
            </section>}

            {activeView === 'activity' && <section className="view-page" aria-label={viewTitles.activity}>
              <ActivityPanel events={allEvents} now={now} expanded loadMore={{ canLoad: canLoadOlderEvents, loading: loadingOlderEvents, error: olderEventsError, onLoad: loadOlderEvents }} />
            </section>}
          </div>
        </section>
      </div>

      {showCreate && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeModal()}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="create-title">
          <button className="modal-close" onClick={closeModal} aria-label="关闭" disabled={saving}>×</button>
          {!created ? <><p className="eyebrow cyan">探针对接</p><h2 id="create-title">添加一个探针节点</h2><p className="modal-intro">先填好 SSH 密码和全部 Nyanpass 实例。创建后会生成一条“公共安装脚本 + 节点专属参数”的对接命令，执行后按 DDNS 验收 → 全部 Nyanpass → BBR → SSH 自动完成安装。</p>
            <form onSubmit={createNode} className="node-form">
              <label>节点名称<input name="name" required placeholder="例如：东京 · jp-01" /></label>
              <label>root 密码<input name="rootPassword" type="password" required minLength={8} maxLength={128} autoComplete="new-password" placeholder="8-128 个字符" /></label>
              <p className="form-hint">root 密码只会随开机安装凭据加密保存，不会进入节点列表、事件或日志；Spot 换机重装时沿用同一密码。</p>
              <label>BBR 优化<select name="bbrProfile" defaultValue="c6in"><option value="c6in">使用 c6in BBR 优化（10MB 缓冲）</option><option value="c5in">使用 c5in BBR 优化（50MB 缓冲）</option><option value="none">不优化</option></select></label>
              <p className="form-hint">BBR + fq 和 sysctl 参数作用于整台机器，覆盖 /etc/sysctl.conf 前会先备份。选不优化时不改系统参数。</p>
              <label>阿里云主域名<select name="domainName" defaultValue=""><option value="">不配置 DNS</option>{domainsOwnedBy(user.id).map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>)}</select></label>
              {!domainsOwnedBy(user.id).length && <p className="form-hint">还没有主域名，请先到「阿里云主域名」页面添加。</p>}
              <div className="form-grid"><label>IPv4 主机记录<input name="recordV4" placeholder="home 或 @" /></label><label>IPv6 主机记录<input name="recordV6" placeholder="home 或 @" /></label></div>
              <p className="form-hint">例如 home.example.com：主域名填 example.com，主机记录填 home；根域名填 @。</p>
              <fieldset className="nyanpass-batch"><legend>附加域名（可选）</legend>{nodeExtraDns.map((extra, index) => <div className="nyanpass-draft" key={index}>
                <div className="nyanpass-draft-head"><strong>附加域名 {index + 1}</strong><button type="button" className="inline-remove" onClick={() => setNodeExtraDns((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</button></div>
                <label>阿里云主域名<select required value={extra.domainName} onChange={(event) => updateNodeExtraDns(index, 'domainName', event.target.value)}><option value="">请选择主域名</option>{domainsOwnedBy(user.id).map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>)}</select></label>
                <div className="form-grid"><label>IPv4 主机记录<input value={extra.recordV4} onChange={(event) => updateNodeExtraDns(index, 'recordV4', event.target.value)} placeholder="留空则不解析 IPv4" autoComplete="off" spellCheck={false} /></label><label>IPv6 主机记录<input value={extra.recordV6} onChange={(event) => updateNodeExtraDns(index, 'recordV6', event.target.value)} placeholder="留空则不解析 IPv6" autoComplete="off" spellCheck={false} /></label></div>
              </div>)}<button type="button" className="ghost-button" disabled={nodeExtraDns.length >= 10 || !domainsOwnedBy(user.id).length} onClick={() => setNodeExtraDns((current) => [...current, { domainName: '', recordV4: '', recordV6: '' }])}>＋ 添加附加域名</button>
              <p className="form-hint">除了上面的主记录，还可以把其他主域名下的记录也指向这台机器，换 IP 时一起同步。IPv4、IPv6 主机记录至少填一个，没填的那一项不解析。</p></fieldset>
              <fieldset className="nyanpass-batch"><legend>Nyanpass 实例（可添加多个）</legend>{nodeNyanpass.map((instance, index) => <div className="nyanpass-draft" key={index}>
                <div className="nyanpass-draft-head"><strong>实例 {index + 1}</strong>{nodeNyanpass.length > 1 && <button type="button" className="inline-remove" onClick={() => setNodeNyanpass((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</button>}</div>
                <label>服务名称<input required value={instance.name} onChange={(event) => updateNodeNyanpass(index, 'name', event.target.value)} placeholder="例如：tenant-a-out" /></label>
                <label>官方安装命令<textarea required rows={3} autoComplete="off" spellCheck={false} value={instance.command} onChange={(event) => updateNodeNyanpass(index, 'command', event.target.value)} placeholder={'bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "-o -t … -u https://…"'} /></label>
              </div>)}<button type="button" className="ghost-button" disabled={nodeNyanpass.length >= 16} onClick={() => setNodeNyanpass((current) => [...current, emptyNyanpassDraft()])}>＋ 添加另一个实例</button></fieldset>
              <p className="form-hint">只用独立 <code>-o</code> 识别出口，没有 <code>-o</code> 就是入口；命令中的其他官方安全参数会原样带入。原始凭据仅以密文暂存，对接命令中的节点参数是长期有效的 Bearer 凭据，请勿公开或转发。</p>
              <p className="form-hint">开机脚本可以写入 AWS 启动模板：Spot 实例被替换后，新机器会自动重装并更新解析。同一时间只能有一台机器使用这个节点，不要在 ASG 中同时运行多台。</p>
              {error && <p className="form-error">{error}</p>}<button className="primary-button wide" disabled={saving}>{saving ? '创建中…' : '创建节点并生成对接命令'}</button>
            </form></>
          : <>
            <p className="eyebrow cyan">{created.node.name}</p>
            <h2 id="create-title">安装命令</h2>
            <p className="installation-expiry" role="status">安装链接长期有效：同一份开机脚本可写入 AWS 启动模板，Spot 实例被替换后新机器会自动无人值守重装并更新解析。删除节点即撤销。</p>
            <div className="installation-tabs" role="tablist" aria-label="安装方式" onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === 'Home' ? 'startup' : event.key === 'End' ? 'download' : installationTab === 'startup' ? 'download' : 'startup';
              setInstallationTab(next);
              event.currentTarget.querySelector<HTMLButtonElement>(`#${next}-tab`)?.focus();
            }}>
              <button type="button" role="tab" id="startup-tab" tabIndex={installationTab === 'startup' ? 0 : -1} aria-selected={installationTab === 'startup'} aria-controls="installation-content" onClick={() => setInstallationTab('startup')}>开机脚本 · User data</button>
              <button type="button" role="tab" id="download-tab" tabIndex={installationTab === 'download' ? 0 : -1} aria-selected={installationTab === 'download'} aria-controls="installation-content" onClick={() => setInstallationTab('download')}>下载并运行 · 一键命令</button>
            </div>
            <div id="installation-content" role="tabpanel" aria-labelledby={installationTab === 'startup' ? 'startup-tab' : 'download-tab'}>
              <pre className="install-command installation-preview" tabIndex={0}>{installationTab === 'startup' ? created.startupScript : created.connectCommand}</pre>
              {installationTab === 'startup' ? <>
                <button type="button" className="primary-button wide" disabled={startupCopyFeedback === 'copying'} onClick={() => copyStartupScript(created.startupScript)}>{startupCopyFeedback === 'copying' ? '正在复制…' : startupCopyFeedback === 'success' ? '已复制开机脚本' : '复制开机脚本'}</button>
                {startupCopyFeedback === 'success' && <p className="form-success" role="status">已复制完整 User data（LF 换行）</p>}
                {startupCopyFeedback === 'error' && <p className="form-error" role="alert">复制失败，剪贴板内容没有更新</p>}
              </> : <>
                <button type="button" className="primary-button wide" disabled={copyFeedback === 'copying'} onClick={() => copyInstallCommand(created.connectCommand)}>{copyFeedback === 'copying' ? '正在复制…' : copyFeedback === 'success' ? '已复制一键命令' : '复制下载并运行命令'}</button>
                {copyFeedback === 'success' && <p className="form-success" role="status">已复制完整下载、校验和执行命令</p>}
                {copyFeedback === 'error' && <p className="form-error" role="alert">复制失败，剪贴板内容没有更新</p>}
              </>}
            </div>
            <button type="button" className="ghost-button wide" onClick={closeModal} disabled={saving}>完成</button>
          </>}
        </section>
      </div>}

      {showNyanpass && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeNyanpassModal()}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="nyanpass-title">
          <button className="modal-close" onClick={closeNyanpassModal} aria-label="关闭" disabled={saving}>×</button>
          {!createdNyanpass ? <><p className="eyebrow cyan">多实例远程同步</p><h2 id="nyanpass-title">添加 Nyanpass 实例</h2><p className="modal-intro">直接粘贴官方完整命令。主控只加密保存其中的 Nyanpass Token，安装成功后立即清除；命令不会作为 Shell 下发。</p>
            <form onSubmit={createNyanpassInstance} className="node-form"><label>所属探针节点<select name="nodeId" required defaultValue={nyanpassPresetNodeId} key={nyanpassPresetNodeId}><option value="" disabled>选择节点</option>{nodes.map((node) => <option key={node.id} value={node.id} disabled={isBootstrapLockedStatus(node.nyanpassStatus)}>{node.name} · {node.id.slice(0, 6)}{isBootstrapLockedStatus(node.nyanpassStatus) ? ` · ${bootstrapStatusLabel(node.nyanpassStatus)}` : ''}</option>)}</select></label><label>实例 / 服务名称<input name="name" required placeholder="例如：tenant-a-out" /></label><label>Nyanpass 官方安装命令<textarea name="command" required rows={4} autoComplete="off" spellCheck={false} placeholder={'bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "-o -t … -u https://…"'} /></label><p className="form-hint">独立 -o 表示出口，无 -o 表示入口。开机脚本完成预配安装前不能追加远程实例。</p>{error && <p className="form-error">{error}</p>}<button className="primary-button wide" disabled={saving}>{saving ? '加密保存中…' : '保存实例'}</button></form></>
          : <><p className="eyebrow cyan">实例已保存</p><h2 id="nyanpass-title">同步到 {createdNyanpass.instance.nodeName}</h2><p className="modal-intro">已识别为{nyanpassRoleLabel(createdNyanpass.instance.role)}。点击后任务进入队列，探针会自行领取、安装并回传结果。面板中的“成功”表示官方安装器执行成功。</p>{nyanpassErrors[createdNyanpass.instance.id] && <p className="form-error" role="alert">{nyanpassErrors[createdNyanpass.instance.id]}</p>}{createdNyanpass.instance.syncError && <p className="form-hint" role="status">{createdNyanpass.instance.syncError}</p>}<button type="button" className="primary-button wide" disabled={createdNyanpass.instance.status === 'running' || createdNyanpass.instance.status === 'success' || syncingNyanpassIds.has(createdNyanpass.instance.id)} onClick={() => createdNyanpass.instance.status === 'pending' ? cancelNyanpassSync(createdNyanpass.instance) : requiresFreshNyanpassCommand(createdNyanpass.instance) ? beginNyanpassEdit(createdNyanpass.instance) : syncNyanpassInstance(createdNyanpass.instance)}>{createdNyanpass.instance.status === 'pending' ? '取消尚未领取的排队' : createdNyanpass.instance.status === 'running' ? '机器正在安装，不能取消' : createdNyanpass.instance.status === 'success' ? '安装器执行成功' : requiresFreshNyanpassCommand(createdNyanpass.instance) ? '检查 VPS 后重新配置' : syncingNyanpassIds.has(createdNyanpass.instance.id) ? '正在处理…' : !supportsRemoteSync(createdNyanpassNode?.agentVersion) ? '先升级探针' : !createdNyanpassNodeReady ? '探针未在线' : createdNyanpass.instance.status === 'failed' ? '重试同步' : '同步到机器'}</button><button type="button" className="ghost-button wide" onClick={() => { setCreatedNyanpass(null); setError(''); setCopyFeedback('idle'); }} disabled={saving}>继续添加一个</button><button type="button" className="ghost-button wide" onClick={closeNyanpassModal} disabled={saving}>完成</button></>}
        </section>
      </div>}

      {editingNode && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeNodeEditModal()}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="edit-node-title">
          <button className="modal-close" onClick={closeNodeEditModal} aria-label="关闭" disabled={saving}>×</button>
          <p className="eyebrow cyan">修改节点</p><h2 id="edit-node-title">编辑 {editingNode.name}</h2><p className="modal-intro">修改名称和阿里云 DNS 映射。探针令牌、公网地址及安装状态不会改变，也不需要重新安装探针。</p>
          <form key={editingNode.id} onSubmit={updateNode} className="node-form">
            <label>节点名称<input name="name" required defaultValue={editingNode.name} /></label>
            <label>阿里云主域名<select name="domainName" defaultValue={editingNode.domainName ?? ''}><option value="">不配置 DNS</option>{editingNode.domainName && !domainsOwnedBy(editingNode.ownerId).some((domain) => domain.name === editingNode.domainName) && <option value={editingNode.domainName}>{editingNode.domainName}</option>}{domainsOwnedBy(editingNode.ownerId).map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>)}</select></label>
            <div className="form-grid"><label>IPv4 主机记录<input name="recordV4" defaultValue={editingNode.recordV4 ?? ''} placeholder="home 或 @" /></label><label>IPv6 主机记录<input name="recordV6" defaultValue={editingNode.recordV6 ?? ''} placeholder="home 或 @" /></label></div>
            <label className="nyanpass-check"><input name="syncEnabled" type="checkbox" defaultChecked={editingNode.syncEnabled} />启用阿里云 DNS 自动同步</label>
            <p className="form-hint">保存后会用当前已上报的 IP 立即刷新新记录。修改或清空映射不会自动删除旧的阿里云记录。</p>
            {editError && <p className="form-error" role="alert">{editError}</p>}
            <button className="primary-button wide" disabled={saving}>{saving ? '保存中…' : '保存修改'}</button>
          </form>
          <ExtraDnsEditor key={`extra-${editingNode.id}`} apiPath={apiPath} node={editingNode} domains={domainsOwnedBy(editingNode.ownerId)} records={extraDnsRecords.filter((record) => record.nodeId === editingNode.id)} onRecordsChange={setDnsRecords} onEvents={(added) => setEvents((current) => [...added, ...current].slice(0, 100))} />
        </section>
      </div>}

      {editingNyanpass && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeNyanpassEditModal()}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="edit-nyanpass-title">
          <button className="modal-close" onClick={closeNyanpassEditModal} aria-label="关闭" disabled={saving}>×</button>
          <><p className="eyebrow cyan">修改与重新同步</p><h2 id="edit-nyanpass-title">编辑 {editingNyanpass.name}</h2><p className="modal-intro">实例名同时作为机器上的 Nyanpass 服务名，创建后不可修改，避免旧服务残留。可重新粘贴官方命令修改入口/出口、面板或 Token；保存后仍需点击“同步到机器”。</p>
            <form key={editingNyanpass.id} onSubmit={updateNyanpassInstance} className="node-form">
              <label>所属探针节点<input value={editingNyanpass.nodeName} disabled /></label>
              <label>实例 / 机器服务名<input name="name" value={editingNyanpass.name} disabled /></label>
              <p className="form-hint">服务名不能直接改名；如需换名，请新增实例，确认新服务正常后再移除旧登记。</p>
              <label>新的官方安装命令（{editingNyanpassRequiresCommand ? '本次必填' : '不修改时可留空'}）<textarea name="command" required={editingNyanpassRequiresCommand} rows={4} autoComplete="off" spellCheck={false} placeholder={editingNyanpassRequiresCommand ? '请重新粘贴官方完整命令，保存后再点击同步到机器' : '要修改入口/出口、面板或 Token 时粘贴新命令'} /></label>
              <p className="form-hint">所属节点不能迁移。控制台不会远程停止、卸载或执行任意命令；正在同步时禁止修改。</p>
              {editError && <p className="form-error" role="alert">{editError}</p>}
              <button className="primary-button wide" disabled={saving}>{saving ? '保存中…' : '保存修改'}</button>
            </form></>
        </section>
      </div>}

      {agentUpgrade && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setAgentUpgrade(null); }}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="agent-upgrade-title">
          <button className="modal-close" onClick={() => setAgentUpgrade(null)} aria-label="关闭" disabled={saving}>×</button>
          <p className="eyebrow cyan">探针升级</p><h2 id="agent-upgrade-title">升级 {agentUpgrade.nodeName} 的探针</h2>
          {agentUpgradeReady && <p className="form-success" role="status">当前 v{upgradedAgentNode?.agentVersion} 探针正在领取任务。</p>}
          <p className="modal-intro">原节点令牌和 DDNS 配置会保留，不会重新安装 Nyanpass。</p>
          {canRemoteUpgrade && upgradedAgentNode && (upgradedAgentNode.agentUpgradeStatus
            ? <p className="form-success" role="status">正在远程升级到 v{upgradedAgentNode.agentUpgradeTargetVersion ?? PROBE_AGENT_VERSION}：{upgradedAgentNode.agentUpgradeStatus === 'queued' ? '等待探针领取任务…' : '探针正在升级，完成后会以新版本重新上线…'}结果会写入事件记录。</p>
            : agentIsLatest
              ? <p className="form-hint">探针已经是最新版本 v{upgradedAgentNode.agentVersion}，无需升级。</p>
              : <><button type="button" className="primary-button wide" disabled={saving} onClick={startRemoteUpgrade}>{saving ? '正在下发…' : `直接升级到 v${PROBE_AGENT_VERSION}`}</button>
                <p className="form-hint">探针会在下次轮询时领取升级任务：先等正在进行的 Nyanpass 同步结束，再校验并运行固定版本的公共安装器，完成后自动以新版本上线。也可以复制下面的命令到机器上手动执行。</p></>)}
          {!canRemoteUpgrade && upgradedAgentNode?.agentVersion && !upgradedAgentNode.sharedWithMe && <p className="form-hint">这台机器的探针 v{upgradedAgentNode.agentVersion} 还不支持在面板上直接升级，需要先把下面的命令复制到机器上执行一次；升级到 v{PROBE_AGENT_VERSION} 后，以后就能在这里直接升级。</p>}
          {remoteUpgradeError && <p className="form-error" role="alert">{remoteUpgradeError}</p>}
          <pre className="install-command">{agentUpgrade.command}</pre>
          <button type="button" className="primary-button wide" disabled={copyFeedback === 'copying'} onClick={() => copyInstallCommand(agentUpgrade.command)}>{copyFeedback === 'copying' ? '正在复制…' : copyFeedback === 'success' ? '已复制升级命令' : '复制探针升级命令'}</button>
          {copyFeedback === 'success' && <p className="form-success" role="status">复制成功</p>}
          {copyFeedback === 'error' && <p className="form-error" role="alert">复制失败，剪贴板内容没有更新</p>}
          {agentUpgradeReady && createdNyanpass && <button type="button" className="primary-button wide" onClick={() => { setAgentUpgrade(null); setShowNyanpass(true); }}>返回同步</button>}
          <button type="button" className="ghost-button wide" onClick={() => { if (!agentUpgradeReady) setCreatedNyanpass(null); setAgentUpgrade(null); }} disabled={saving}>关闭</button>
        </section>
      </div>}

      {restoringNode && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setRestoringNode(null); }}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="restore-install-title">
          <button className="modal-close" onClick={() => setRestoringNode(null)} aria-label="关闭" disabled={saving}>×</button>
          <p className="eyebrow cyan">安装命令</p><h2 id="restore-install-title">补存 {restoringNode.name} 的安装命令</h2>
          <p className="modal-intro">这个节点由旧版本创建，首次安装后面板没有保留安装凭据。补存一次后，安装命令和开机脚本会长期固定，以后复制多少次都一样。机器上正在运行的探针沿用原令牌，不受影响，也不用重装。</p>
          <form onSubmit={restoreInstallation} className="node-form">
            <label>探针令牌<input name="agentToken" required autoComplete="off" spellCheck={false} placeholder="pd_…" /></label>
            <p className="form-hint">在这台机器上执行 <code>{"grep '^TOKEN=' /etc/ddns-monitor.conf"}</code>，复制 TOKEN= 后面的内容。</p>
            <label>root 密码<input name="rootPassword" type="password" required minLength={8} maxLength={128} autoComplete="new-password" /></label>
            <p className="form-hint">Spot 换机后新机器会用这个密码设置 SSH root 登录。</p>
            <label>BBR 优化<select name="bbrProfile" defaultValue="c6in"><option value="c6in">使用 c6in BBR 优化（10MB 缓冲）</option><option value="c5in">使用 c5in BBR 优化（50MB 缓冲）</option><option value="none">不优化</option></select></label>
            {nyanpass.filter((instance) => instance.nodeId === restoringNode.id).map((instance) => <label key={instance.id}>{instance.name}（{instance.role === 'outbound' ? '出口' : '入口'}）的 Nyanpass 官方安装命令<textarea name={`command-${instance.id}`} rows={3} autoComplete="off" spellCheck={false} placeholder={instance.hasCredential ? '面板仍保存着这个实例的同步凭据，可以留空' : 'bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "…"'} /></label>)}
            <p className="form-hint">从 Nyanpass 面板复制每个实例的对接命令粘贴进来，Spot 换机后新机器会自动重装这些实例。留空的实例不会加入换机重装，至少需要一个。</p>
            {restoreError && <p className="form-error" role="alert">{restoreError}</p>}
            <button className="primary-button wide" disabled={saving}>{saving ? '加密保存中…' : '补存并显示安装命令'}</button>
          </form>
        </section>
      </div>}

      {deletingNode && <DeleteNodeModal node={deletingNode} uncertain={hasUncertainInstall(deletingNode)} records={[...machineRecords(deletingNode), ...dnsRecords.filter((record) => record.nodeId === deletingNode.id).flatMap((record) => [record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)))]} onCancel={() => setDeletingNode(null)} onConfirm={(pauseDns) => void removeNode(deletingNode, pauseDns)} />}
      {sharingNode && adminState && <ShareModal apiPath={apiPath} node={sharingNode} users={adminState.users} multiUserEnabled={adminState.multiUserEnabled} domains={domainsOwnedBy(user.id)} records={dnsRecords.filter((record) => record.nodeId === sharingNode.id && record.assigned)} onRecordsChange={setDnsRecords} onEvents={(added) => setEvents((current) => [...added, ...current].slice(0, 100))} onClose={() => setSharingNodeId(null)}
        onShared={(share) => setNodes((current) => current.map((node) => node.id === share.nodeId ? { ...node, sharedWith: [...(node.sharedWith ?? []), { userId: share.userId, username: share.username, expiresAt: share.expiresAt }] } : node))}
        onExpiryChange={(share) => setNodes((current) => current.map((node) => node.id === share.nodeId ? { ...node, sharedWith: node.sharedWith?.map((item) => item.userId === share.userId ? { ...item, expiresAt: share.expiresAt } : item) } : node))}
        onUnshared={(nodeId, userId) => {
          setNodes((current) => current.map((node) => node.id === nodeId ? { ...node, sharedWith: (node.sharedWith ?? []).filter((share) => share.userId !== userId) } : node));
          setNyanpass((current) => current.filter((instance) => !(instance.nodeId === nodeId && instance.ownerId === userId)));
          setDnsRecords((current) => current.filter((record) => !(record.nodeId === nodeId && record.ownerId === userId)));
        }} />}
    </main>
  );
}

function NavLink({ item, active, onSelect }: { item: { id: ViewId; label: string }; active: boolean; onSelect: (id: ViewId) => void }) {
  return <a href={`#${item.id}`} className={`nav-item${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined} onClick={() => onSelect(item.id)}>{item.label}</a>;
}

function NodesPanel({ nodes, user, instances, onCreateInstance, onShare, now, onCreate, onEdit, onRemove, onInstall, onUpgrade, loadingInstallationId, removingNodeId, deleteError, notice }: { nodes: NodeRow[]; user: SessionUser; instances: NyanpassRow[]; onCreateInstance: (nodeId: string) => void; onShare: (node: NodeRow) => void; now: number; onCreate: () => void; onEdit: (node: NodeRow) => void; onRemove: (node: NodeRow) => void; onInstall: (node: NodeRow) => void; onUpgrade: (node: NodeRow) => void; loadingInstallationId: string | null; removingNodeId: string | null; deleteError: string; notice: string }) {
  return <article className="panel nodes-panel">
    <div className="panel-heading"><div><h3>地址上报</h3><p>原探针仅在公网地址首次出现或变化时发送</p></div><button type="button" className="text-button" onClick={onCreate}>添加探针 →</button></div>
    {deleteError && <p className="panel-error" role="alert">{deleteError}</p>}
    {notice && <p className="panel-notice" role="status">{notice}</p>}
    <div className="table-wrap">
      {nodes.length ? <table><thead><tr><th>节点</th><th>公网地址 / DNS</th><th>最近地址上报</th><th>状态</th><th>操作</th></tr></thead><tbody>{nodes.map((node) => {
        const hasReported = Boolean(node.lastSeenAt);
        const bootstrapStalled = isAwaitingBootstrapStalled(node, now);
        const bootstrapLocked = isBootstrapLockedStatus(node.nyanpassStatus);
        const sshChanged = ['failed', 'uncertain'].includes(node.nyanpassStatus) && node.provisionLastCompletedStep === 'ssh';
        const removing = removingNodeId === node.id;
        const statusLabel = bootstrapStalled ? 'User data 未执行' : bootstrapLocked ? bootstrapStatusLabel(node.nyanpassStatus) : node.offlineSince ? '离线' : hasReported ? '在线' : '等待首次上报';
        const statusClass = bootstrapLocked ? 'warning' : node.offlineSince ? 'failed' : hasReported ? 'online' : 'warning';
        return [<tr key={node.id} className="machine-main-row"><td><span className="node-name"><i className={node.offlineSince ? 'off' : hasReported ? '' : 'warn'} />{node.name}{node.sharedWithMe && <b className="share-badge">共享</b>}</span>{node.sharedWith?.length ? <small>已分享给 {node.sharedWith.map((share) => shareLabel(share, now)).join('、')}</small> : null}</td><td><code>{node.ipv4 ?? '等待 IPv4 上报'}{node.recordV4 ? ` → ${fqdn(node.domainName, node.recordV4)}` : ''}</code><code>{node.ipv6 ?? '等待 IPv6 上报'}{node.recordV6 ? ` → ${fqdn(node.domainName, node.recordV6)}` : ''}</code></td><td>{relativeTime(node.lastSeenAt, now)}</td><td><span className={`badge ${statusClass}`}>{statusLabel}</span>{node.offlineSince && <small className="sync-error">{bootstrapLocked ? '离线，' : ''}最后联系 {relativeTime(node.offlineSince, now)}</small>}{bootstrapStalled && <small className="sync-error" role="alert">检查 User data、CRLF 和出站网络</small>}{node.provisionLastCompletedStep && bootstrapLocked && <small>最后完成：{provisionStepLabel(node.provisionLastCompletedStep)}</small>}{sshChanged && <small className="sync-error" role="alert">SSH 凭据已变更，请使用新密码核查</small>}{node.agentUpgradeStatus && <small>探针升级中 → v{node.agentUpgradeTargetVersion}</small>}</td><td>{node.sharedWithMe ? <button type="button" className="edit-link" disabled={bootstrapLocked} onClick={() => onCreateInstance(node.id)}>添加实例</button> : <div className="row-actions">
          <button type="button" className="edit-link" disabled={removing || loadingInstallationId !== null} onClick={() => onInstall(node)}>{loadingInstallationId === node.id ? '读取中…' : '安装命令'}</button>
          {(!node.installationAvailable || node.nyanpassStatus === 'ready') && <button type="button" className="edit-link" disabled={removing} onClick={() => onUpgrade(node)}>升级命令</button>}
          {user.role === 'admin' && <button type="button" className="edit-link" disabled={removing} onClick={() => onShare(node)}>分享</button>}
          <button type="button" className="edit-link" disabled={removing} onClick={() => onEdit(node)}>修改</button><button type="button" className="danger-link" disabled={removing || loadingInstallationId === node.id} onClick={() => onRemove(node)}>{removing ? '删除中…' : '删除节点'}</button></div>}</td></tr>,
          <MachineInstancesRow key={`${node.id}-instances`} node={node} user={user} instances={instances.filter((instance) => instance.nodeId === node.id)} now={now} onCreateInstance={onCreateInstance} />];
      })}</tbody></table> : <EmptyState onCreate={onCreate} />}
    </div>
  </article>;
}

function AliyunDomainsPanel({ apiPath, user, domains, onDomainsChange, accounts, onAccountsChange, nodes }: { apiPath: (path: string) => string; user: SessionUser; domains: DomainRow[]; onDomainsChange: (update: (current: DomainRow[]) => DomainRow[]) => void; accounts: AliyunAccountRow[]; onAccountsChange: (update: (current: AliyunAccountRow[]) => AliyunAccountRow[]) => void; nodes: NodeRow[] }) {
  const [saving, setSaving] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [domainError, setDomainError] = useState('');
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const isAdmin = user.role === 'admin';
  // 主域名只能绑定同一用户的阿里云账号；管理员添加的主域名属于管理员自己。
  const myAccounts = accounts.filter((account) => account.ownerId === user.id);

  async function send(method: string, path: string, body?: unknown) {
    const response = await fetchWithTimeout(apiPath(path), { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as Record<string, unknown> & { error?: string };
    return { ok: response.ok, result };
  }

  async function run(setError: (message: string) => void, unknownMessage: string, action: () => Promise<void>) {
    setSaving(true); setAccountError(''); setDomainError('');
    try { await action(); } catch { setError(unknownMessage); } finally { setSaving(false); }
  }

  function addAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    void run(setAccountError, '无法确认账号是否添加成功，请刷新页面核对。', async () => {
      const { ok, result } = await send('POST', '/api/admin/aliyun-accounts', { name: form.get('name'), accessKeyId: form.get('accessKeyId'), accessKeySecret: form.get('accessKeySecret') });
      const account = result.account as AliyunAccountRow | undefined;
      if (!ok || !account) { setAccountError(result.error ?? '添加失败'); return; }
      onAccountsChange((current) => [...current, account].sort((a, b) => a.name.localeCompare(b.name)));
      formElement.reset();
    });
  }

  function rotateKey(event: FormEvent<HTMLFormElement>, account: AliyunAccountRow) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(setAccountError, '无法确认新 Key 是否保存成功，请刷新页面核对。', async () => {
      const { ok, result } = await send('PATCH', '/api/admin/aliyun-accounts', { id: account.id, accessKeyId: form.get('accessKeyId'), accessKeySecret: form.get('accessKeySecret') });
      if (!ok) { setAccountError(result.error ?? '更换失败'); return; }
      onAccountsChange((current) => current.map((item) => item.id === account.id ? { ...item, accessKeyId: String(result.accessKeyId ?? item.accessKeyId), accessKeySecret: String(result.accessKeySecret ?? item.accessKeySecret) } : item));
      setRotatingId(null);
    });
  }

  function removeAccount(account: AliyunAccountRow) {
    if (!window.confirm(`确定删除阿里云账号 ${account.name} 吗？只会从主控中删除这份 Key，不会改动阿里云。`)) return;
    void run(setAccountError, '无法确认账号是否已经删除，请刷新页面核对。', async () => {
      const { ok, result } = await send('DELETE', `/api/admin/aliyun-accounts?id=${encodeURIComponent(account.id)}`);
      if (!ok) { setAccountError(result.error ?? '删除失败'); return; }
      onAccountsChange((current) => current.filter((item) => item.id !== account.id));
    });
  }

  function addDomain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    void run(setDomainError, '无法确认主域名是否添加成功，请刷新页面核对。', async () => {
      const { ok, result } = await send('POST', '/api/admin/domains', { name: String(form.get('domain') ?? '').trim(), accountId: form.get('accountId') });
      const domain = result.domain as DomainRow | undefined;
      if (!ok || !domain) { setDomainError(result.error ?? '添加失败'); return; }
      onDomainsChange((current) => [...current, domain].sort((a, b) => a.name.localeCompare(b.name)));
      formElement.reset();
    });
  }

  function changeDomainAccount(domain: DomainRow, accountId: string) {
    void run(setDomainError, '无法确认主域名的账号是否修改成功，请刷新页面核对。', async () => {
      const { ok, result } = await send('PATCH', '/api/admin/domains', { name: domain.name, accountId });
      if (!ok) { setDomainError(result.error ?? '修改失败'); return; }
      onDomainsChange((current) => current.map((item) => item.name === domain.name ? { ...item, accountId } : item));
    });
  }

  function removeDomain(name: string) {
    if (!window.confirm(`确定删除主域名 ${name} 吗？这只会从列表中移除，不会改动阿里云上的任何记录。`)) return;
    void run(setDomainError, '无法确认主域名是否已经删除，请刷新页面核对。', async () => {
      const { ok, result } = await send('DELETE', `/api/admin/domains?name=${encodeURIComponent(name)}`);
      if (!ok) { setDomainError(result.error ?? '删除失败'); return; }
      onDomainsChange((current) => current.filter((domain) => domain.name !== name));
    });
  }

  const domainsOf = (accountId: string) => domains.filter((domain) => domain.accountId === accountId).map((domain) => domain.name);

  return <>
    <article className="panel dns-panel">
      <div className="panel-heading"><div><h3>阿里云账号</h3><p>AccessKey ID 与 Secret 加密保存在数据库，输入之后页面只显示头尾几位；保存时会向阿里云校验 Key</p></div></div>
      <form className="node-form domain-form" onSubmit={addAccount} autoComplete="off">
        <label>账号名称<input name="name" required maxLength={40} placeholder="例如：主账号" /></label>
        <label>AccessKey ID<input name="accessKeyId" required spellCheck={false} placeholder="LTAI…" /></label>
        <label>AccessKey Secret<input name="accessKeySecret" type="password" required autoComplete="new-password" spellCheck={false} /></label>
        <button className="primary-button" disabled={saving}>{saving ? '校验中…' : '添加账号'}</button>
      </form>
      {accountError && <p className="panel-error" role="alert">{accountError}</p>}
      <div className="table-wrap">
        {accounts.length ? <table><thead><tr><th>账号</th>{isAdmin && <th>所属用户</th>}<th>AccessKey ID</th><th>AccessKey Secret</th><th>使用的主域名</th><th>操作</th></tr></thead><tbody>
          {accounts.map((account) => {
            const used = domainsOf(account.id);
            return [<tr key={account.id}>
              <td>{account.name}</td>
              {isAdmin && <td>{account.ownerName}</td>}
              <td><code>{account.accessKeyId}</code></td>
              <td><code>{account.accessKeySecret}</code></td>
              <td>{used.join('、') || <span className="muted-value">未使用</span>}</td>
              <td><div className="row-actions">
                <button type="button" className="edit-link" disabled={saving} onClick={() => setRotatingId(rotatingId === account.id ? null : account.id)}>{rotatingId === account.id ? '取消' : '更换 Key'}</button>
                <button type="button" className="danger-link" disabled={saving || used.length > 0} title={used.length ? '有主域名正在使用，不能删除' : undefined} onClick={() => removeAccount(account)}>删除</button>
              </div></td>
            </tr>, rotatingId === account.id && <tr key={`${account.id}-rotate`} className="account-rotate"><td colSpan={isAdmin ? 6 : 5}>
              <form className="node-form domain-form" onSubmit={(event) => rotateKey(event, account)} autoComplete="off">
                <label>新 AccessKey ID<input name="accessKeyId" required spellCheck={false} /></label>
                <label>新 AccessKey Secret<input name="accessKeySecret" type="password" required autoComplete="new-password" spellCheck={false} /></label>
                <button className="primary-button" disabled={saving}>{saving ? '校验中…' : '保存'}</button>
              </form>
              <p className="form-hint account-rotate-hint">新 Key 必须能管理 {used.length ? used.join('、') : '该账号'}，校验通过后才会替换旧 Key。</p>
            </td></tr>];
          })}
        </tbody></table> : <div className="empty-state compact-empty"><span>◇</span><h4>还没有阿里云账号</h4><p>先添加一个阿里云账号（建议使用只授权解析权限的 RAM 子账号），再添加主域名。</p></div>}
      </div>
    </article>

    <article className="panel dns-panel">
      <div className="panel-heading"><div><h3>主域名</h3><p>保存时会用所选账号的 Key 读取一次该域名的解析记录，读不到就不保存；不会改动阿里云上的记录</p></div></div>
      <form className="node-form domain-form" onSubmit={addDomain}>
        <label>主域名<input name="domain" required placeholder="example.com" autoComplete="off" spellCheck={false} /></label>
        <label>阿里云账号<select name="accountId" required defaultValue={myAccounts[0]?.id ?? ''}>{myAccounts.length ? myAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>) : <option value="">请先添加阿里云账号</option>}</select></label>
        <button className="primary-button" disabled={saving || !myAccounts.length}>{saving ? '校验中…' : '添加主域名'}</button>
      </form>
      {domainError && <p className="panel-error" role="alert">{domainError}</p>}
      <div className="table-wrap">
        {domains.length ? <table><thead><tr><th>主域名</th>{isAdmin && <th>所属用户</th>}<th>阿里云账号</th><th>使用中的节点</th><th>操作</th></tr></thead><tbody>{domains.map((domain) => {
          const users = nodes.filter((node) => node.domainName === domain.name);
          const ownerAccounts = accounts.filter((account) => account.ownerId === domain.ownerId);
          return <tr key={domain.name}>
            <td><code>{domain.name}</code></td>
            {isAdmin && <td>{domain.ownerName}</td>}
            <td><select className="table-select" aria-label={`${domain.name} 的阿里云账号`} value={domain.accountId} disabled={saving} onChange={(event) => changeDomainAccount(domain, event.target.value)}>{ownerAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select></td>
            <td>{users.length ? users.map((node) => node.name).join('、') : <span className="muted-value">未使用</span>}</td>
            <td><button type="button" className="danger-link" disabled={saving || users.length > 0} title={users.length ? '有节点正在使用，不能删除' : undefined} onClick={() => removeDomain(domain.name)}>删除</button></td>
          </tr>;
        })}</tbody></table> : <div className="empty-state compact-empty"><span>◇</span><h4>还没有主域名</h4><p>添加主域名并选择它所属的阿里云账号后，就能在添加节点时选择。</p></div>}
      </div>
    </article>
  </>;
}

type SettingsScope = 'password' | 'admin' | 'telegram';

function SettingsPanel({ apiPath, user, admin, onAdminChange }: { apiPath: (path: string) => string; user: SessionUser; admin: AdminState | null; onAdminChange: (update: (current: AdminState | null) => AdminState | null) => void }) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string; scope: SettingsScope } | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);

  async function send(method: string, path: string, body?: unknown) {
    const response = await fetchWithTimeout(apiPath(path), { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as Record<string, unknown> & { error?: string };
    return { ok: response.ok, result };
  }

  async function run(scope: SettingsScope, action: () => Promise<string | void>) {
    setSaving(true); setMessage(null);
    try {
      const done = await action();
      if (done) setMessage({ kind: 'success', text: done, scope });
    } catch {
      setMessage({ kind: 'error', text: '无法确认操作是否成功，请刷新页面核对。', scope });
    } finally {
      setSaving(false);
    }
  }

  function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    if (form.get('newPassword') !== form.get('confirmPassword')) { setMessage({ kind: 'error', text: '两次输入的新密码不一致', scope: 'password' }); return; }
    void run('password', async () => {
      const { ok, result } = await send('POST', '/api/account/password', { currentPassword: form.get('currentPassword'), newPassword: form.get('newPassword') });
      if (!ok) { setMessage({ kind: 'error', text: result.error ?? '修改失败', scope: 'password' }); return; }
      formElement.reset();
      return '密码已修改，其他设备上的登录已失效';
    });
  }

  function toggleMultiUser(enabled: boolean) {
    if (!enabled && !window.confirm('关闭多用户模式后，只有管理员能登录；普通用户会被立即退出（他们的节点照常运行）。确定关闭吗？')) return;
    void run('admin', async () => {
      const { ok, result } = await send('PATCH', '/api/admin/settings', { multiUserEnabled: enabled });
      if (!ok) { setMessage({ kind: 'error', text: result.error ?? '保存失败', scope: 'admin' }); return; }
      onAdminChange((current) => current && { ...current, multiUserEnabled: enabled });
      return enabled ? '已开启多用户模式' : '已关闭多用户模式，只允许管理员登录';
    });
  }

  function addUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    void run('admin', async () => {
      const { ok, result } = await send('POST', '/api/admin/users', { username: form.get('username'), password: form.get('password') });
      const created = result.user as AdminUserRow | undefined;
      if (!ok || !created) { setMessage({ kind: 'error', text: result.error ?? '添加失败', scope: 'admin' }); return; }
      onAdminChange((current) => current && { ...current, users: [...current.users, created] });
      formElement.reset();
      return `已添加用户 ${created.username}`;
    });
  }

  function resetPassword(event: FormEvent<HTMLFormElement>, target: AdminUserRow) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run('admin', async () => {
      const { ok, result } = await send('PATCH', '/api/admin/users', { id: target.id, password: form.get('password') });
      if (!ok) { setMessage({ kind: 'error', text: result.error ?? '重置失败', scope: 'admin' }); return; }
      setResettingId(null);
      return `已重置 ${target.username} 的密码，该用户需要重新登录`;
    });
  }

  function renameUser(event: FormEvent<HTMLFormElement>, target: AdminUserRow) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run('admin', async () => {
      const { ok, result } = await send('PATCH', '/api/admin/users', { id: target.id, username: form.get('username') });
      const username = typeof result.username === 'string' ? result.username : '';
      if (!ok || !username) { setMessage({ kind: 'error', text: result.error ?? '改名失败', scope: 'admin' }); return; }
      onAdminChange((current) => current && { ...current, users: current.users.map((item) => item.id === target.id ? { ...item, username } : item) });
      setRenamingId(null);
      if (target.id === user.id) window.location.reload();
      return `已把 ${target.username} 改名为 ${username}`;
    });
  }

  function removeUser(target: AdminUserRow) {
    if (!window.confirm(`确定删除用户 ${target.username} 吗？`)) return;
    void run('admin', async () => {
      const { ok, result } = await send('DELETE', `/api/admin/users?id=${encodeURIComponent(target.id)}`);
      if (!ok) { setMessage({ kind: 'error', text: result.error ?? '删除失败', scope: 'admin' }); return; }
      onAdminChange((current) => current && { ...current, users: current.users.filter((item) => item.id !== target.id) });
      return `已删除用户 ${target.username}`;
    });
  }

  function saveTelegram(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    void run('telegram', async () => {
      const { ok, result } = await send('PUT', '/api/admin/notifications', { botToken: form.get('botToken'), chatId: form.get('chatId') });
      const telegram = result.telegram as TelegramState | undefined;
      if (!ok || !telegram) { setMessage({ kind: 'error', text: result.error ?? '保存失败', scope: 'telegram' }); return; }
      onAdminChange((current) => current && { ...current, telegram });
      formElement.reset();
      return '已保存，测试消息已发到 Telegram';
    });
  }

  function disableTelegram() {
    if (!window.confirm('关闭 Telegram 通知并删除已保存的机器人 Token？')) return;
    void run('telegram', async () => {
      const { ok, result } = await send('DELETE', '/api/admin/notifications');
      const telegram = result.telegram as TelegramState | undefined;
      if (!ok || !telegram) { setMessage({ kind: 'error', text: result.error ?? '关闭失败', scope: 'telegram' }); return; }
      onAdminChange((current) => current && { ...current, telegram });
      return '已关闭 Telegram 通知';
    });
  }

  const notice = (scope: SettingsScope) => message?.scope === scope && <p className={message.kind === 'error' ? 'panel-error' : 'panel-notice'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>;

  return <>
    <article className="panel dns-panel">
      <div className="panel-heading"><div><h3>修改密码</h3><p>当前账号：{user.name}（{user.role === 'admin' ? '管理员' : '普通用户'}）。密码只保存单向哈希</p></div></div>
      <form className="node-form domain-form" onSubmit={changePassword} autoComplete="off">
        <label>当前密码<input name="currentPassword" type="password" required autoComplete="current-password" /></label>
        <label>新密码<input name="newPassword" type="password" required minLength={12} maxLength={128} autoComplete="new-password" placeholder="12-128 位" /></label>
        <label>再次输入新密码<input name="confirmPassword" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
        <button className="primary-button" disabled={saving}>修改密码</button>
      </form>
      {notice('password')}
    </article>

    {admin && <article className="panel dns-panel">
      <div className="panel-heading"><div><h3>Telegram 通知</h3><p>机器离线与恢复、换 IP、解析失败与恢复、开机安装失败时发消息给你，包含面板上的所有机器</p></div></div>
      <div className="setting-row">
        <div><strong>{admin.telegram.configured ? '已开启' : '未开启'}</strong><small>{admin.telegram.configured ? admin.telegram.chatId ? `机器人 ${admin.telegram.botToken}，聊天 ID ${admin.telegram.chatId}` : '配置无法读取' : '填写下面两项后开启'}</small>{admin.telegram.error && <small className="sync-error" role="alert">{admin.telegram.errorAt ? `${new Date(admin.telegram.errorAt).toLocaleString()} 发送失败，会自动重试：` : ''}{admin.telegram.error}</small>}</div>
        {admin.telegram.configured && <button type="button" className="danger-link" disabled={saving} onClick={disableTelegram}>关闭通知</button>}
      </div>
      <form key={admin.telegram.chatId} className="node-form domain-form" onSubmit={saveTelegram} autoComplete="off">
        <label>机器人 Token<input name="botToken" type="password" autoComplete="new-password" spellCheck={false} required={!admin.telegram.chatId} placeholder={admin.telegram.chatId ? '留空则沿用已保存的' : '@BotFather 给出的 Token'} /></label>
        <label>聊天 ID<input name="chatId" required autoComplete="off" spellCheck={false} defaultValue={admin.telegram.chatId} placeholder="例如：123456789，群为负数" /></label>
        <button className="primary-button" disabled={saving}>{saving ? '发送中…' : '保存并发送测试消息'}</button>
      </form>
      {notice('telegram')}
      <p className="form-hint shared-dns-hint">在 Telegram 里找 @BotFather 发送 /newbot 建一个机器人，拿到 Token；再给你的机器人随便发一条消息，然后找 @userinfobot 查看自己的 ID，填到聊天 ID。</p>
    </article>}

    {admin && <article className="panel dns-panel">
      <div className="panel-heading"><div><h3>管理员设置</h3><p>多用户模式关闭时只允许管理员登录；开启后，普通用户只能看到和管理自己的节点、主域名与阿里云账号</p></div></div>
      <div className="setting-row">
        <div><strong>多用户模式</strong><small>{admin.multiUserEnabled ? '已开启：普通用户可以登录' : '已关闭：只允许管理员登录'}</small></div>
        <label className="switch"><input type="checkbox" role="switch" checked={admin.multiUserEnabled} disabled={saving} onChange={(event) => toggleMultiUser(event.target.checked)} /><span aria-hidden="true" />{admin.multiUserEnabled ? '开启' : '关闭'}</label>
      </div>
      <form className="node-form domain-form" onSubmit={addUser} autoComplete="off">
        <label>新用户名<input name="username" required minLength={3} maxLength={32} pattern="[A-Za-z0-9_.\-]{3,32}" placeholder="3-32 位字母、数字、点、下划线或短横线" /></label>
        <label>初始密码<input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" placeholder="12-128 位" /></label>
        <button className="primary-button" disabled={saving}>添加用户</button>
      </form>
      {notice('admin')}
      <div className="table-wrap">
        <table><thead><tr><th>用户名</th><th>角色</th><th>节点数</th><th>创建时间</th><th>操作</th></tr></thead><tbody>
          {admin.users.map((member) => [<tr key={member.id}>
            <td>{member.username}</td>
            <td>{member.role === 'admin' ? '管理员' : '普通用户'}</td>
            <td>{member.nodeCount}</td>
            <td>{new Date(member.createdAt).toLocaleString()}</td>
            <td><div className="row-actions">
              <button type="button" className="edit-link" disabled={saving} onClick={() => { setResettingId(null); setRenamingId(renamingId === member.id ? null : member.id); }}>{renamingId === member.id ? '取消' : '改名'}</button>
              {member.role !== 'admin' && <><button type="button" className="edit-link" disabled={saving} onClick={() => { setRenamingId(null); setResettingId(resettingId === member.id ? null : member.id); }}>{resettingId === member.id ? '取消' : '重置密码'}</button>
              <button type="button" className="danger-link" disabled={saving || member.nodeCount > 0} title={member.nodeCount ? '该用户还有节点，不能删除' : undefined} onClick={() => removeUser(member)}>删除</button></>}
            </div></td>
          </tr>, renamingId === member.id && <tr key={`${member.id}-rename`} className="account-rotate"><td colSpan={5}>
            <form className="node-form domain-form" onSubmit={(event) => renameUser(event, member)} autoComplete="off">
              <label>{member.username} 的新用户名<input name="username" required minLength={3} maxLength={32} pattern="[A-Za-z0-9_.\-]{3,32}" defaultValue={member.username} placeholder="3-32 位字母、数字、点、下划线或短横线" /></label>
              <button className="primary-button" disabled={saving}>保存</button>
            </form>
          </td></tr>, resettingId === member.id && <tr key={`${member.id}-reset`} className="account-rotate"><td colSpan={5}>
            <form className="node-form domain-form" onSubmit={(event) => resetPassword(event, member)} autoComplete="off">
              <label>{member.username} 的新密码<input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" placeholder="12-128 位" /></label>
              <button className="primary-button" disabled={saving}>保存</button>
            </form>
          </td></tr>])}
        </tbody></table>
      </div>
    </article>}
  </>;
}

function DnsPanel({ nodes, extras, onCreate, onEdit, notice }: { nodes: NodeRow[]; extras: DnsRecordRow[]; onCreate: () => void; onEdit: (node: NodeRow) => void; notice: string }) {
  return <article className="panel dns-panel">
    <div className="panel-heading"><div><h3>托管记录</h3><p>Provider：阿里云 DNS（AliDNS）</p></div><button type="button" className="text-button" onClick={onCreate}>添加记录所属节点 →</button></div>
    {notice && <p className="panel-notice" role="status">{notice}</p>}
    <div className="table-wrap">
      {nodes.length ? <table><thead><tr><th>节点 / 主域名</th><th>A 记录</th><th>AAAA 记录</th><th>同步</th><th>操作</th></tr></thead><tbody>{nodes.flatMap((node) => [<tr key={node.id}>
        <td><span className="node-name"><i className={node.syncEnabled ? '' : 'warn'} />{node.name}</span><small>{node.domainName ?? '未配置主域名'}</small></td>
        <td>{node.recordV4 ? <><code>{fqdn(node.domainName, node.recordV4)}</code><small>{node.ipv4 ?? '等待 IPv4 上报'}</small></> : <span className="muted-value">未配置</span>}</td>
        <td>{node.recordV6 ? <><code>{fqdn(node.domainName, node.recordV6)}</code><small>{node.ipv6 ?? '等待 IPv6 上报'}</small></> : <span className="muted-value">未配置</span>}</td>
        <td><span className={node.syncEnabled ? 'badge online' : 'badge warning'}>{node.syncEnabled ? '自动同步' : '已暂停'}</span></td>
        <td>{node.sharedWithMe ? null : <button type="button" className="edit-link" onClick={() => onEdit(node)}>修改记录</button>}</td>
      </tr>, ...extras.filter((record) => record.nodeId === node.id).map((record) => <tr key={record.id}>
        <td><span className="node-name">↳ 附加域名</span><small>{record.domainName}</small></td>
        <td>{record.recordV4 ? <><code>{fqdn(record.domainName, record.recordV4)}</code><small>{node.ipv4 ?? '等待 IPv4 上报'}</small></> : <span className="muted-value">不解析</span>}</td>
        <td>{record.recordV6 ? <><code>{fqdn(record.domainName, record.recordV6)}</code><small>{node.ipv6 ?? '等待 IPv6 上报'}</small></> : <span className="muted-value">不解析</span>}</td>
        <td><span className={node.syncEnabled ? 'badge online' : 'badge warning'}>{node.syncEnabled ? '自动同步' : '已暂停'}</span></td>
        <td><button type="button" className="edit-link" onClick={() => onEdit(node)}>管理附加域名</button></td>
      </tr>)])}</tbody></table> : <EmptyState onCreate={onCreate} />}
    </div>
  </article>;
}

// 节点的附加域名：机器主人把其他主域名下的记录也指向这台机器，随机器地址一起同步。
function ExtraDnsEditor({ apiPath, node, domains, records, onRecordsChange, onEvents }: { apiPath: (path: string) => string; node: NodeRow; domains: DomainRow[]; records: DnsRecordRow[]; onRecordsChange: (update: (current: DnsRecordRow[]) => DnsRecordRow[]) => void; onEvents: (events: EventRow[]) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaving(true); setError(''); setNotice('');
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/node-dns'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: node.id, domainName: data.get('domainName'), recordV4: data.get('recordV4'), recordV6: data.get('recordV6') }) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string; record?: DnsRecordRow; events?: EventRow[]; warnings?: string[] };
      if (!response.ok || !result.record) { setError(result.error ?? '添加附加域名失败'); return; }
      const record = result.record;
      onRecordsChange((current) => [...current, record]);
      onEvents(result.events ?? []);
      setNotice(result.warnings?.length ? result.warnings.join('；') : '附加域名已添加；机器已有地址时已立即同步');
      form.reset();
    } catch {
      setError('无法确认附加域名是否已添加，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function remove(record: DnsRecordRow) {
    if (!window.confirm(`移除附加域名 ${[record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)).join('、')}？\n\n面板将停止同步这条解析，阿里云上已有的记录不会自动删除。`)) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const response = await fetchWithTimeout(apiPath(`/api/admin/node-dns?id=${encodeURIComponent(record.id)}`), { method: 'DELETE' });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string; warnings?: string[] };
      if (!response.ok) { setError(result.error ?? '移除附加域名失败'); return; }
      onRecordsChange((current) => current.filter((item) => item.id !== record.id));
      setNotice(result.warnings?.join('；') ?? '');
    } catch {
      setError('无法确认附加域名是否已移除，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  return <fieldset className="nyanpass-batch"><legend>附加域名</legend>
    {records.map((record) => <div className="nyanpass-draft" key={record.id}>
      <div className="nyanpass-draft-head"><strong>{record.domainName}</strong><button type="button" className="inline-remove" disabled={saving} onClick={() => remove(record)}>移除</button></div>
      <p className="form-hint">IPv4：{record.recordV4 ? fqdn(record.domainName, record.recordV4) : '不解析'}　IPv6：{record.recordV6 ? fqdn(record.domainName, record.recordV6) : '不解析'}</p>
    </div>)}
    <form className="node-form" onSubmit={add}>
      <label>阿里云主域名<select name="domainName" required>{domains.length ? domains.map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>) : <option value="">请先在「阿里云主域名」添加</option>}</select></label>
      <div className="form-grid"><label>IPv4 主机记录<input name="recordV4" placeholder="留空则不解析 IPv4" autoComplete="off" spellCheck={false} /></label><label>IPv6 主机记录<input name="recordV6" placeholder="留空则不解析 IPv6" autoComplete="off" spellCheck={false} /></label></div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="panel-notice" role="status">{notice}</p>}
      <button className="ghost-button" disabled={saving || !domains.length || records.length >= 10}>{saving ? '同步中…' : '＋ 添加附加域名'}</button>
    </form>
    <p className="form-hint">除主记录外，把其他主域名下的记录也指向这台机器，换 IP 时一起同步。IPv4、IPv6 主机记录至少填一个，没填的那一项不解析。最多 10 组。添加后立即生效，不需要点「保存修改」；关闭上面的「启用阿里云 DNS 自动同步」时，附加域名也一起暂停。</p>
  </fieldset>;
}

type EventLoadMore = { canLoad: boolean; loading: boolean; error: string; onLoad: () => void };

function ActivityPanel({ events, now, limit, expanded = false, loadMore }: { events: EventRow[]; now: number; limit?: number; expanded?: boolean; loadMore?: EventLoadMore }) {
  const [nodeFilter, setNodeFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [levelFilter, setLevelFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const filter = { nodeId: nodeFilter, category: categoryFilter, level: levelFilter, query };
  const matchingEvents = filterEvents(events, filter);
  const visibleEvents = filterEvents(events, filter, limit);
  const hasFilters = nodeFilter !== 'all' || categoryFilter !== 'all' || levelFilter !== 'all' || Boolean(query.trim());
  const nodeOptions = Array.from(new Map(events.map((event) => [event.nodeId, event.nodeName])).entries());
  const nodeNameCounts = new Map<string, number>();
  nodeOptions.forEach(([, name]) => nodeNameCounts.set(name, (nodeNameCounts.get(name) ?? 0) + 1));
  const contentId = expanded ? 'activity-log-content' : 'recent-changes-content';
  const clearFilters = () => { setNodeFilter('all'); setCategoryFilter('all'); setLevelFilter('all'); setQuery(''); };
  return <article className={`panel activity-panel${expanded ? ' activity-page' : ''}`}>
    <div className="panel-heading"><div><h3>{expanded ? '事件记录' : '最近变更'}</h3><p>{expanded ? '筛选已加载的事件，列表底部可继续加载更早的记录' : '筛选主控最近处理的事件'}</p></div><div className="activity-heading-actions"><span className="live">LOG</span>{expanded && <button type="button" className="collapse-button" aria-expanded={!collapsed} aria-controls={contentId} onClick={() => setCollapsed((value) => !value)}>{collapsed ? '展开' : '折叠'}</button>}</div></div>
    <div id={contentId} hidden={collapsed}>
      <div className="activity-toolbar" aria-label={`${expanded ? '事件日志' : '最近变更'}筛选`}>
        <label><span>节点</span><select value={nodeFilter} onChange={(event) => setNodeFilter(event.target.value)}><option value="all">全部节点</option>{nodeOptions.map(([id, name]) => <option value={id} key={id}>{name}{(nodeNameCounts.get(name) ?? 0) > 1 ? ` · ${id.slice(0, 6)}` : ''}</option>)}</select></label>
        <label><span>类型</span><select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}><option value="all">全部类型</option><option value="node">节点</option><option value="ip">IP 变化</option><option value="dns">DNS</option><option value="nyanpass">Nyanpass</option><option value="other">其他</option></select></label>
        <label><span>级别</span><select value={levelFilter} onChange={(event) => setLevelFilter(event.target.value)}><option value="all">全部级别</option><option value="info">正常</option><option value="error">错误</option></select></label>
        <label className="activity-search"><span>关键词</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="消息、节点或事件类型" /></label>
        <div className="filter-summary" aria-live="polite"><span>{matchingEvents.length} 条匹配{loadMore ? ` · 已加载 ${events.length} 条` : ''}</span>{hasFilters && <button type="button" onClick={clearFilters}>清除筛选</button>}</div>
      </div>
      <div className="activity-list">{visibleEvents.length ? visibleEvents.map((item) => <div className="activity-row" key={item.id}><span className={item.level === 'error' ? 'activity-check error' : 'activity-check'}>{item.level === 'error' ? '!' : '✓'}</span><div><strong>{item.message}</strong><p>{item.nodeName} · {eventKindLabel(item.kind)}</p></div><time title={new Date(item.createdAt).toLocaleString()}>{relativeTime(item.createdAt, now)}</time></div>) : <p className="empty-activity">{events.length && hasFilters ? '没有符合当前筛选条件的事件。' : '创建第一个节点后，DNS 同步与探针事件会出现在这里。'}</p>}</div>
      {loadMore && events.length > 0 && <div className="load-more">{loadMore.canLoad ? <button type="button" className="ghost-button" disabled={loadMore.loading} onClick={loadMore.onLoad}>{loadMore.loading ? '正在加载…' : '加载更早的 100 条'}</button> : <p>已显示全部保留的事件（主控最多保留最近约 10,000 条）</p>}{loadMore.error && <p className="form-error" role="alert">{loadMore.error}</p>}</div>}
      <div className="security-note"><span>◇</span><div><strong>独立探针凭据</strong><p>安装命令长期有效，可随时重新复制；开机凭据以 AES-GCM 密文保存，Spot 换机后新机器用同一份 User data 重新安装。删除节点即撤销链接。</p></div></div>
    </div>
  </article>;
}

// 按机器分组：一台机器下面列出它的多个 Nyanpass 实例，每台机器有自己的「添加实例」。
function NyanpassPanel({ user, instances, nodes, hasNodes, syncingIds, errors, now, onCreate, onEdit, onRemove, onSync, onCancel, onUpgrade }: { user: SessionUser; instances: NyanpassRow[]; nodes: NodeRow[]; hasNodes: boolean; syncingIds: Set<string>; errors: Record<string, string>; now: number; onCreate: (nodeId?: string) => void; onEdit: (instance: NyanpassRow) => void; onRemove: (instance: NyanpassRow) => void; onSync: (instance: NyanpassRow) => void; onCancel: (instance: NyanpassRow) => void; onUpgrade: (node: NodeRow) => void }) {
  const canCreate = nodes.some((node) => !isBootstrapLockedStatus(node.nyanpassStatus));
  // 按钮禁用时悬停说明原因（用外层 span，部分浏览器不显示禁用按钮自身的 title）。
  const createBlockedReason = canCreate ? undefined : hasNodes ? '请等待节点开机安装完成后再追加实例' : '请先创建探针节点，再添加 Nyanpass 实例';
  return <article className="panel nyanpass-panel">
    <div className="panel-heading"><div><h3>实例与机器同步</h3><p>按机器分组：一台机器可安装多个实例；任务只包含经过校验的 Nyanpass 结构化参数</p></div><span className="button-reason" title={createBlockedReason}><button type="button" className="primary-button compact" onClick={() => onCreate()} disabled={!canCreate}>＋ 添加实例</button></span></div>
    <div className="table-wrap">
      {nodes.length ? <table className="grouped-table"><thead><tr><th>实例</th><th>面板</th><th>角色</th><th>同步状态</th><th>操作</th></tr></thead>{nodes.map((node) => {
        const nodeInstances = instances.filter((instance) => instance.nodeId === node.id);
        const locked = isBootstrapLockedStatus(node.nyanpassStatus);
        return <tbody key={node.id}>
          <tr className="machine-row"><td colSpan={4}><span className="node-name">{node.name}{node.sharedWithMe && <b className="share-badge">共享</b>}{node.offlineSince && <b className="share-badge offline-badge">离线</b>}</span><small>{machineSummary(node, now)}</small></td><td><span className="button-reason" title={locked ? '请等待节点开机安装完成后再追加实例' : undefined}><button type="button" className="edit-link" disabled={locked} onClick={() => onCreate(node.id)}>＋ 添加实例</button></span></td></tr>
          {nodeInstances.length ? nodeInstances.map((instance) => {
            const capable = supportsRemoteSync(node.agentVersion);
            const polling = nodeCanQueueTasks(node, instances, now);
            const provisioning = locked;
            const busy = instance.status === 'running';
            const syncing = syncingIds.has(instance.id);
            const requiresCommand = requiresFreshNyanpassCommand(instance);
            // 共享机器上每个人只能修改自己添加的实例；管理员可以修改全部。
            const canModify = user.role === 'admin' || instance.ownerId === user.id;
            const details = [instance.ownerId !== user.id && instance.ownerName ? `由 ${instance.ownerName} 添加` : '', node.agentVersion ? `探针 ${node.agentVersion}${node.lastTaskPollAt ? ` · ${relativeTime(node.lastTaskPollAt, now)}轮询` : ' · 未见任务心跳'}` : '旧探针'].filter(Boolean).join(' · ');
            const syncLabel = syncing ? '正在处理…' : provisioning ? bootstrapStatusLabel(node.nyanpassStatus) : instance.status === 'pending' ? '取消排队' : instance.status === 'running' ? '机器正在安装…' : !capable ? '先升级探针' : requiresCommand ? '配置后同步' : !polling ? '探针未在线' : instance.status === 'failed' ? '重试同步' : '同步到机器';
            const syncAction = instance.status === 'pending' ? () => onCancel(instance) : !capable ? () => onUpgrade(node) : requiresCommand ? () => onEdit(instance) : () => onSync(instance);
            return <tr key={instance.id} className="instance-row"><td><span className="node-name">{instance.name}</span><small>{details}</small></td><td><code>{displayHost(instance.panelUrl)}</code></td><td><b className={`role-badge ${instance.role}`}>{nyanpassRoleLabel(instance.role)}</b><small>{instance.role === 'outbound' ? '含独立 -o' : '不含 -o'}</small></td><td><NyanpassStatus instance={instance} now={now} />{(errors[instance.id] || instance.syncError) && <small className="sync-error" role="alert">{errors[instance.id] || instance.syncError}</small>}</td><td>{canModify && <div className="row-actions nyanpass-actions"><button type="button" className="sync-link" disabled={provisioning || busy || syncing} aria-busy={busy || syncing} onClick={syncAction}>{syncLabel}</button><button type="button" className="edit-link" disabled={provisioning || instance.status === 'pending' || busy || syncing} onClick={() => onEdit(instance)}>修改</button><button type="button" className="danger-link" disabled={provisioning || instance.status === 'pending' || busy || syncing} onClick={() => onRemove(instance)}>移除登记</button></div>}</td></tr>;
          }) : <tr className="instance-row"><td colSpan={5}><span className="muted-value">这台机器还没有实例</span></td></tr>}
        </tbody>;
      })}</table> : <div className="empty-state compact-empty"><span>⇄</span><h4>还没有 Nyanpass 实例</h4><p>{hasNodes ? canCreate ? '添加第一个 Nyanpass 实例；同一节点可以继续添加多个。' : '请等待节点开机安装完成后再追加实例。' : '请先创建探针节点，再添加 Nyanpass 合租实例。'}</p><span className="button-reason" title={createBlockedReason}><button type="button" className="ghost-button" disabled={!canCreate} onClick={() => onCreate()}>添加实例</button></span></div>}
    </div>
  </article>;
}

// 探针节点页：每台机器下面一行，列出它的 Nyanpass 实例。
function MachineInstancesRow({ node, user, instances, now, onCreateInstance }: { node: NodeRow; user: SessionUser; instances: NyanpassRow[]; now: number; onCreateInstance: (nodeId: string) => void }) {
  const locked = isBootstrapLockedStatus(node.nyanpassStatus);
  return <tr className="machine-instances"><td colSpan={5}><div className="instance-chips">
    <span className="instance-chips-label">Nyanpass 实例</span>
    {instances.length ? instances.map((instance) => <span className="instance-chip" key={instance.id}><b>{instance.name}</b><b className={`role-badge ${instance.role}`}>{nyanpassRoleLabel(instance.role)}</b><NyanpassStatus instance={instance} now={now} />{instance.ownerId !== user.id && instance.ownerName ? <small>由 {instance.ownerName} 添加</small> : null}</span>) : <span className="muted-value">还没有实例</span>}
    <span className="button-reason" title={locked ? '请等待节点开机安装完成后再追加实例' : undefined}><button type="button" className="edit-link" disabled={locked} onClick={() => onCreateInstance(node.id)}>＋ 添加实例</button></span>
  </div></td></tr>;
}

function machineRecords(node: NodeRow) {
  return Array.from(new Set([node.recordV4, node.recordV6].filter((record): record is string => Boolean(record)).map((record) => fqdn(node.domainName, record))));
}

function machineSummary(node: NodeRow, now: number) {
  const records = machineRecords(node);
  return [
    node.ipv4 ?? node.ipv6 ?? '等待地址上报',
    records.length ? `解析 ${records.join('、')}` : '',
    node.sharedWith?.length ? `已分享给 ${node.sharedWith.map((share) => shareLabel(share, now)).join('、')}` : '',
  ].filter(Boolean).join(' · ');
}

function NyanpassStatus({ instance, now }: { instance: NyanpassRow; now: number }) {
  const states: Record<NyanpassStatusValue, { label: string; className: string }> = {
    ready: { label: '已保存，待下发', className: 'warning' },
    pending: { label: '等待机器领取', className: 'pending' },
    running: { label: '机器安装中', className: 'running' },
    success: instance.serviceState === 'stopped' ? { label: '已停止运行', className: 'failed' } : { label: instance.serviceState ? '运行中' : '同步成功', className: 'online' },
    failed: { label: '同步失败', className: 'failed' },
    uncertain: { label: '结果未知', className: 'failed' },
    bootstrap: { label: '随开机脚本预配', className: 'neutral' },
    legacy: { label: '旧登记', className: 'neutral' },
    '等待安装': { label: '旧登记', className: 'neutral' },
  };
  const state = states[instance.status] ?? { label: '未知状态', className: 'failed' };
  const taskDetail = instance.status === 'pending' && instance.taskCreatedAt
    ? `${relativeTime(instance.taskCreatedAt, now)}入队`
    : instance.status === 'running' && instance.taskLeaseExpiresAt
      ? `最晚 ${new Date(instance.taskLeaseExpiresAt).toLocaleTimeString()} 回执`
      : null;
  return <><span className={`badge ${state.className}`}>{state.label}</span>{instance.status === 'success' && instance.serviceState === 'stopped' ? <small>{relativeTime(instance.serviceChangedAt, now)}停止</small> : instance.status === 'success' && instance.lastReportedAt && <small>{relativeTime(instance.lastReportedAt, now)}同步</small>}{taskDetail && <small>{taskDetail}</small>}</>;
}

function fqdn(domainName: string | null, rr: string) {
  if (!domainName) return rr;
  return rr === '@' ? domainName : `${rr}.${domainName}`;
}

function displayHost(value: string) {
  try { return new URL(value).host; } catch { return value; }
}

function nyanpassRoleLabel(role: string) {
  return role === 'inbound' ? '入口' : '出口';
}

function supportsRemoteSync(version: string | null | undefined) {
  if (!version) return false;
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 0 || minor >= 8;
}

function hasRecentTaskPoll(node: Pick<NodeRow, 'lastTaskPollAt'>, now: number) {
  if (!node.lastTaskPollAt || !now) return false;
  return now - Date.parse(node.lastTaskPollAt) <= 2 * 60 * 1000;
}

function requiresFreshNyanpassCommand(instance: Pick<NyanpassRow, 'status' | 'hasCredential'>) {
  if (!['ready', 'pending', 'running', 'failed'].includes(instance.status)) return true;
  return !['pending', 'running'].includes(instance.status) && !instance.hasCredential;
}

function isBootstrapLockedStatus(status: string) {
  return ['awaiting', 'provisioning', 'failed', 'uncertain'].includes(status);
}

function bootstrapStatusLabel(status: string) {
  if (status === 'awaiting') return '等待执行开机脚本';
  if (status === 'provisioning') return '开机安装中';
  if (status === 'failed') return '开机安装失败待恢复';
  return '开机安装结果未知';
}

function isAwaitingBootstrapStalled(node: Pick<NodeRow, 'nyanpassStatus' | 'createdAt'>, now: number) {
  return node.nyanpassStatus === 'awaiting' && Boolean(now) && now - Date.parse(node.createdAt) >= 10 * 60 * 1000;
}

function provisionStepLabel(step: string) {
  return ({ ddns: 'DDNS', nyanpass: 'Nyanpass', bbr: 'BBR', ssh: 'SSH' } as Record<string, string>)[step] ?? step;
}

async function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit, timeoutMs = 45_000) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function nodeCanQueueTasks(node: Pick<NodeRow, 'id' | 'lastTaskPollAt'>, instances: NyanpassRow[], now: number) {
  if (hasRecentTaskPoll(node, now)) return true;
  return instances.some((instance) => instance.nodeId === node.id && instance.status === 'running'
    && Boolean(instance.taskLeaseExpiresAt) && Date.parse(instance.taskLeaseExpiresAt!) > now);
}

function eventKindLabel(kind: string) {
  const labels: Record<string, string> = {
    node_created: '节点创建',
    node_updated: '节点修改',
    node_shared: '机器分享',
    dns_paused: '暂停解析',
    dns_pause_failed: '暂停解析失败',
    node_installation_restored: '补存安装命令',
    agent_upgrade_requested: '请求升级探针',
    agent_upgrade_started: '探针开始升级',
    agent_upgrade_succeeded: '探针升级成功',
    agent_upgrade_failed: '探针升级失败',
    node_unshared: '取消分享',
    dns_record_added: '添加解析',
    dns_record_removed: '移除解析',
    node_offline: '机器离线',
    node_online: '机器恢复在线',
    ip_changed: 'IP 变化',
    ip_reported: '首次上报 IP',
    dns_synced: 'DNS 同步',
    dns_recovered: 'DNS 恢复',
    dns_failed: 'DNS 失败',
    nyanpass_created: 'Nyanpass 添加',
    nyanpass_updated: 'Nyanpass 修改',
    nyanpass_sync_queued: 'Nyanpass 等待同步',
    nyanpass_sync_started: 'Nyanpass 开始同步',
    nyanpass_sync_succeeded: 'Nyanpass 同步成功',
    nyanpass_sync_failed: 'Nyanpass 同步失败',
    nyanpass_sync_uncertain: 'Nyanpass 结果未知',
    nyanpass_sync_canceled: 'Nyanpass 取消排队',
    nyanpass_service_stopped: 'Nyanpass 停止运行',
    nyanpass_service_recovered: 'Nyanpass 恢复运行',
    nyanpass_bootstrap_succeeded: '开机安装成功',
    nyanpass_bootstrap_failed: '开机安装失败',
    nyanpass_bootstrap_started: '开机安装开始',
    nyanpass_bootstrap_uncertain: '开机安装结果未知',
  };
  return labels[kind] ?? kind;
}

function relativeTime(value: string | null, now: number) {
  if (!value) return '从未';
  if (!now) return '计算中';
  const seconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}

function DeleteNodeModal({ node, uncertain, records, onCancel, onConfirm }: { node: NodeRow; uncertain: boolean; records: string[]; onCancel: () => void; onConfirm: (pauseDns: boolean) => void }) {
  const [pauseDns, setPauseDns] = useState(true);
  const labels = Array.from(new Set(records));
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <section className="modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-node-title">
      <button className="modal-close" onClick={onCancel} aria-label="关闭">×</button>
      <h2 id="delete-node-title">删除节点 {node.name}</h2>
      <p className="modal-intro">{isBootstrapLockedStatus(node.nyanpassStatus)
        ? '这个节点尚未完成开机安装。请确认还没有执行脚本，或已经在 VPS 停止安装；删除只清理控制台登记，不会停止或卸载机器上的服务。'
        : uncertain
          ? '这个节点存在结果未知的安装。请先到 VPS 确认所有安装进程已经结束；删除会失去晚到回执关联，也不会卸载机器上的服务。'
          : '会一并删除它的事件和 Nyanpass 登记，不能恢复。这不会卸载 VPS 上的 DDNS 或 Nyanpass 服务。'}</p>
      <form className="node-form" onSubmit={(event) => { event.preventDefault(); onConfirm(pauseDns && labels.length > 0); }}>
        {labels.length > 0 && <>
          <label className="nyanpass-check"><input type="checkbox" checked={pauseDns} onChange={(event) => setPauseDns(event.target.checked)} />同时在阿里云暂停这台机器的解析</label>
          <p className="form-hint">{labels.join('、')}。暂停后域名不再指向这台机器的旧 IP，记录不会被删除；以后把同一条记录用在其他节点上会自动恢复。已经由其他节点接手的记录不会暂停。</p>
        </>}
        <div className="modal-actions"><button type="button" className="ghost-button" onClick={onCancel}>取消</button><button className="primary-button danger">删除节点</button></div>
      </form>
    </section>
  </div>;
}

// 到期日按浏览器所在时区计算：选中的那一天仍然有效，当天结束时到期。
function expiryFromDate(value: FormDataEntryValue | null) {
  const [year, month, day] = String(value ?? '').split('-').map(Number);
  return year && month && day ? new Date(year, month - 1, day + 1).toISOString() : null;
}

function lastValidDay(expiresAt: string) {
  return new Date(Date.parse(expiresAt) - 1);
}

function dateInputValue(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// 日期取决于浏览器的时区和语言：首次渲染（now 为 0，与服务端一致）先不显示，避免两边内容不同。
function shareLabel(share: ShareRow, now: number) {
  return share.expiresAt && now ? `${share.username}（${lastValidDay(share.expiresAt).toLocaleDateString()} 到期）` : share.username;
}

// 机器分享（仅管理员）：把机器分享给普通用户、设置到期日，或取消分享。
function ShareModal({ apiPath, node, users, multiUserEnabled, domains, records, onRecordsChange, onEvents, onClose, onShared, onExpiryChange, onUnshared }: { apiPath: (path: string) => string; node: NodeRow; users: AdminUserRow[]; multiUserEnabled: boolean; domains: DomainRow[]; records: DnsRecordRow[]; onRecordsChange: (update: (current: DnsRecordRow[]) => DnsRecordRow[]) => void; onEvents: (events: EventRow[]) => void; onClose: () => void; onShared: (share: ShareRow & { nodeId: string }) => void; onExpiryChange: (share: { nodeId: string; userId: string; expiresAt: string | null }) => void; onUnshared: (nodeId: string, userId: string) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const shares = node.sharedWith ?? [];
  const [today] = useState(() => dateInputValue(new Date()));
  const candidates = users.filter((candidate) => candidate.role === 'user' && candidate.id !== node.ownerId && !shares.some((share) => share.userId === candidate.id));

  async function send(method: string, path: string, body?: unknown) {
    const response = await fetchWithTimeout(apiPath(path), { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as Record<string, unknown> & { error?: string };
    return { ok: response.ok, result };
  }

  // 给被分享用户分配一条用管理员主域名的解析；返回是否成功。
  async function assign(userId: string, data: FormData) {
    const recordV4 = String(data.get('recordV4') ?? '').trim();
    const recordV6 = String(data.get('recordV6') ?? '').trim();
    if (!recordV4 && !recordV6) return true;
    const { ok, result } = await send('POST', '/api/admin/node-dns', { nodeId: node.id, userId, domainName: data.get('domainName'), recordV4, recordV6 });
    if (!ok || !result.record) { setError(`解析分配失败：${result.error ?? '未知错误'}`); return false; }
    const record = result.record as DnsRecordRow;
    onRecordsChange((current) => [...current, record]);
    onEvents((result.events as EventRow[] | undefined) ?? []);
    const warnings = result.warnings as string[] | undefined;
    setNotice(warnings?.length ? warnings.join('；') : `已分配解析 ${[record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)).join('、')}；机器已有地址时已立即同步`);
    return true;
  }

  async function share(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const userId = String(data.get('userId') ?? '');
    if (!userId) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const { ok, result } = await send('POST', '/api/admin/node-shares', { nodeId: node.id, userId, expiresAt: expiryFromDate(data.get('expiresOn')) });
      if (!ok) { setError(result.error ?? '分享失败'); return; }
      onShared(result.share as ShareRow & { nodeId: string });
      if (await assign(userId, data)) form.reset();
    } catch {
      setError('无法确认是否已分享，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function changeExpiry(event: FormEvent<HTMLFormElement>, target: ShareRow) {
    event.preventDefault();
    const expiresAt = expiryFromDate(new FormData(event.currentTarget).get('expiresOn'));
    setSaving(true); setError(''); setNotice('');
    try {
      const { ok, result } = await send('PATCH', '/api/admin/node-shares', { nodeId: node.id, userId: target.userId, expiresAt });
      if (!ok) { setError(result.error ?? '修改到期日失败'); return; }
      onExpiryChange(result.share as { nodeId: string; userId: string; expiresAt: string | null });
      setNotice(expiresAt ? `${target.username} 的分享将在 ${lastValidDay(expiresAt).toLocaleDateString()} 结束时自动取消` : `${target.username} 的分享改为长期有效`);
    } catch {
      setError('无法确认到期日是否已修改，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function assignLater(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaving(true); setError(''); setNotice('');
    try {
      if (await assign(String(data.get('userId') ?? ''), data)) form.reset();
    } catch {
      setError('无法确认解析是否已分配，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function removeAssigned(record: DnsRecordRow) {
    if (!window.confirm(`移除分配给 ${record.ownerName} 的解析 ${[record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)).join('、')}？\n\n面板将停止同步这条解析，阿里云上已有的记录不会自动删除。`)) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const { ok, result } = await send('DELETE', `/api/admin/node-dns?id=${encodeURIComponent(record.id)}`);
      if (!ok) { setError(result.error ?? '移除解析失败'); return; }
      onRecordsChange((current) => current.filter((item) => item.id !== record.id));
      setNotice((result.warnings as string[] | undefined)?.join('；') ?? '');
    } catch {
      setError('无法确认解析是否已移除，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function unshare(target: { userId: string; username: string }) {
    if (!window.confirm(`取消 ${target.username} 对 ${node.name} 的分享？\n\n会一并移除 ${target.username} 在这台机器上的 Nyanpass 实例登记和全部解析（包括你分配的解析）：实例不再随换机重装；解析停止自动同步，并在阿里云上暂停解析（不删除记录）。当前机器上已安装的服务不会被卸载。`)) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const { ok, result } = await send('DELETE', `/api/admin/node-shares?nodeId=${encodeURIComponent(node.id)}&userId=${encodeURIComponent(target.userId)}`);
      if (!ok) { setError(result.error ?? '取消分享失败'); return; }
      onUnshared(node.id, target.userId);
      const warnings = result.warnings as string[] | undefined;
      if (warnings?.length) setError(`已取消分享，但部分解析没能在阿里云上暂停，请到阿里云控制台手动暂停：${warnings.join('；')}`);
      else setNotice(`已取消 ${target.username} 的分享，对方的解析已停止同步并在阿里云上暂停`);
    } catch {
      setError('无法确认是否已取消分享，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
    <section className="modal" role="dialog" aria-modal="true" aria-labelledby="share-title">
      <button className="modal-close" onClick={onClose} aria-label="关闭" disabled={saving}>×</button>
      <p className="eyebrow cyan">机器分享</p><h2 id="share-title">分享 {node.name}</h2>
      <p className="modal-intro">被分享的用户可以在这台机器上添加自己的解析和 Nyanpass 实例，并能只读查看机器状态和其他人的实例；看不到你的域名和其他人的解析，也看不到 root 密码、安装命令和开机脚本，不能修改或删除机器。机器换 IP 时，他们的解析会自动同步，实例也会随开机脚本一起重装。</p>
      {!multiUserEnabled && <p className="transport-warning" role="status">多用户模式当前关闭，被分享的用户暂时无法登录；可在「设置」中打开。</p>}
      <div className="share-list">
        {shares.length ? shares.map((target) => <div className="share-row" key={target.userId}><span>{target.username}{records.filter((record) => record.ownerId === target.userId).map((record) => <small key={record.id}>分配的解析：{[record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)).join('、')} <button type="button" className="danger-link" disabled={saving} onClick={() => removeAssigned(record)}>移除</button></small>)}</span><form key={target.expiresAt} className="share-expiry" onSubmit={(event) => changeExpiry(event, target)}><label>到期日<input type="date" name="expiresOn" min={today} defaultValue={target.expiresAt ? dateInputValue(lastValidDay(target.expiresAt)) : ''} /></label><button className="edit-link" disabled={saving}>保存</button></form><button type="button" className="danger-link" disabled={saving} onClick={() => unshare(target)}>取消分享</button></div>) : <p className="muted-value">还没有分享给任何用户。</p>}
      </div>
      <form className="node-form domain-form" onSubmit={share}>
        <label>分享给<select name="userId" required defaultValue="" key={candidates.map((candidate) => candidate.id).join()}>{candidates.length ? <><option value="" disabled>选择用户</option>{candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.username}</option>)}</> : <option value="">没有可分享的用户，请先在「设置」中添加</option>}</select></label>
        <label>到期日（可留空）<input type="date" name="expiresOn" min={today} /></label>
        <AssignFields domains={domains} />
        <button className="primary-button" disabled={saving || !candidates.length}>{saving ? '处理中…' : '分享'}</button>
      </form>
      <p className="form-hint">到期日当天仍然有效，当天结束后自动取消分享，效果和手动取消一样；留空表示长期有效。<br />分配解析可选：用你自己的主域名给对方一条解析（如 jp2.example.com），跟随这台机器的地址自动同步；对方只能查看，不能修改或删除。取消分享时会停止同步并在阿里云上暂停解析。</p>
      {shares.length > 0 && <form className="node-form domain-form" onSubmit={assignLater}>
        <label>给已分享的用户分配解析<select name="userId" required>{shares.map((target) => <option key={target.userId} value={target.userId}>{target.username}</option>)}</select></label>
        <AssignFields domains={domains} />
        <button className="primary-button" disabled={saving || !domains.length}>{saving ? '同步中…' : '分配解析'}</button>
      </form>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="form-success" role="status">{notice}</p>}
    </section>
  </div>;
}

function AssignFields({ domains }: { domains: DomainRow[] }) {
  return <>
    <label>分配解析的主域名<select name="domainName">{domains.length ? domains.map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>) : <option value="">请先在「阿里云主域名」添加</option>}</select></label>
    <label>IPv4 主机记录<input name="recordV4" placeholder="可留空，例如：jp2" autoComplete="off" spellCheck={false} /></label>
    <label>IPv6 主机记录<input name="recordV6" placeholder="可留空" autoComplete="off" spellCheck={false} /></label>
  </>;
}

// 共享机器上的解析：被分享的用户用自己的主域名把记录指向共享机器，机器换 IP 时自动同步。
function SharedDnsPanel({ apiPath, user, nodes, records, domains, onRecordsChange, onEvents }: { apiPath: (path: string) => string; user: SessionUser; nodes: NodeRow[]; records: DnsRecordRow[]; domains: DomainRow[]; onRecordsChange: (update: (current: DnsRecordRow[]) => DnsRecordRow[]) => void; onEvents: (events: EventRow[]) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const sharedNodes = nodes.filter((node) => node.sharedWithMe);
  if (!sharedNodes.length && !records.length) return null;

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaving(true); setError(''); setNotice('');
    try {
      const response = await fetchWithTimeout(apiPath('/api/admin/node-dns'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: data.get('nodeId'), domainName: data.get('domainName'), recordV4: data.get('recordV4'), recordV6: data.get('recordV6') }) });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string; record?: DnsRecordRow; events?: EventRow[]; warnings?: string[] };
      if (!response.ok || !result.record) { setError(result.error ?? '添加解析失败'); return; }
      const record = result.record;
      onRecordsChange((current) => [...current, record]);
      onEvents(result.events ?? []);
      setNotice(result.warnings?.length ? result.warnings.join('；') : '解析已添加；机器已有地址时已立即同步');
      form.reset();
    } catch {
      setError('无法确认解析是否已添加，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  async function remove(record: DnsRecordRow) {
    if (!window.confirm(`移除 ${record.nodeName} 上的解析 ${[record.recordV4, record.recordV6].filter(Boolean).map((rr) => fqdn(record.domainName, rr as string)).join('、')}？\n\n面板将停止同步这条解析，阿里云上已有的记录不会自动删除。`)) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const response = await fetchWithTimeout(apiPath(`/api/admin/node-dns?id=${encodeURIComponent(record.id)}`), { method: 'DELETE' });
      const result = await response.json().catch(() => ({ error: '主控返回了无效响应' })) as { error?: string; warnings?: string[] };
      if (!response.ok) { setError(result.error ?? '移除解析失败'); return; }
      onRecordsChange((current) => current.filter((item) => item.id !== record.id));
      setNotice(result.warnings?.join('；') ?? '');
    } catch {
      setError('无法确认解析是否已移除，请刷新页面核对。');
    } finally {
      setSaving(false);
    }
  }

  return <article className="panel dns-panel">
    <div className="panel-heading"><div><h3>共享机器上的解析</h3><p>被分享的用户用自己的主域名把记录指向共享机器；机器换 IP 时自动同步</p></div></div>
    {sharedNodes.some((node) => machineRecords(node).length) && <p className="form-hint shared-dns-hint">不添加自己的域名也可以，直接使用机器现有的解析：{sharedNodes.filter((node) => machineRecords(node).length).map((node) => `${node.name} → ${machineRecords(node).join('、')}`).join('；')}（换机后自动更新）</p>}
    {sharedNodes.length > 0 && <form className="node-form domain-form" onSubmit={add}>
      <label>共享机器<select name="nodeId" required>{sharedNodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select></label>
      <label>主域名<select name="domainName" required>{domains.length ? domains.map((domain) => <option key={domain.name} value={domain.name}>{domain.name}</option>) : <option value="">请先在「阿里云主域名」添加</option>}</select></label>
      <label>IPv4 主机记录<input name="recordV4" placeholder="例如：hk 或 @" autoComplete="off" spellCheck={false} /></label>
      <label>IPv6 主机记录<input name="recordV6" placeholder="可留空" autoComplete="off" spellCheck={false} /></label>
      <button className="primary-button" disabled={saving || !domains.length}>{saving ? '同步中…' : '添加解析'}</button>
    </form>}
    {error && <p className="panel-error" role="alert">{error}</p>}
    {notice && <p className="panel-notice" role="status">{notice}</p>}
    <div className="table-wrap">
      {records.length ? <table><thead><tr><th>机器</th><th>A 记录</th><th>AAAA 记录</th><th>添加者</th><th>操作</th></tr></thead><tbody>{records.map((record) => {
        const node = nodes.find((item) => item.id === record.nodeId);
        const canRemove = user.role === 'admin' || (record.ownerId === user.id && !record.assigned);
        return <tr key={record.id}>
          <td><span className="node-name">{record.nodeName}</span></td>
          <td>{record.recordV4 ? <><code>{fqdn(record.domainName, record.recordV4)}</code><small>{node?.ipv4 ?? '等待 IPv4 上报'}</small></> : <span className="muted-value">未配置</span>}</td>
          <td>{record.recordV6 ? <><code>{fqdn(record.domainName, record.recordV6)}</code><small>{node?.ipv6 ?? '等待 IPv6 上报'}</small></> : <span className="muted-value">未配置</span>}</td>
          <td>{record.ownerId === user.id ? '我' : record.ownerName}{record.assigned && <small>管理员分配</small>}</td>
          <td>{canRemove ? <button type="button" className="danger-link" disabled={saving} onClick={() => remove(record)}>移除</button> : null}</td>
        </tr>;
      })}</tbody></table> : <div className="empty-state compact-empty"><span>◇</span><h4>还没有解析</h4><p>选择共享机器和自己的主域名，填写主机记录后添加。</p></div>}
    </div>
  </article>;
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return <div className="empty-state"><span>⌁</span><h4>还没有探针节点</h4><p>添加节点后会获得独立令牌和一键安装命令。</p><button type="button" className="ghost-button" onClick={onCreate}>创建第一个节点</button></div>;
}
