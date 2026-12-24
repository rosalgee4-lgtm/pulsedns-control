import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { api, setupTestApp } from './test-app.mjs';

process.env.PULSEDNS_TRUST_PROXY = '1';

// 有状态的阿里云 DNS 模拟：保存记录值与启用状态；failPause 里的主机记录暂停失败。
const records = new Map();
const failPause = new Set();
const failResume = new Set();
let nextRecordId = 1;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.host !== 'alidns.aliyuncs.com') return realFetch(input, init);
  const action = init.headers['x-acs-action'];
  const p = (name) => url.searchParams.get(name);
  if (action === 'DescribeDomains') return Response.json({ Domains: { Domain: [] } });
  if (action === 'DescribeDomainRecords') {
    const rows = [...records.values()].filter((row) => row.domain === p('DomainName') && (!p('RRKeyWord') || row.RR === p('RRKeyWord')) && (!p('TypeKeyWord') || row.Type === p('TypeKeyWord')));
    return Response.json({ DomainRecords: { Record: rows.map((row) => { const copy = { ...row }; delete copy.domain; return copy; }) } });
  }
  if (action === 'AddDomainRecord') {
    const RecordId = String(nextRecordId++);
    records.set(RecordId, { RecordId, domain: p('DomainName'), RR: p('RR'), Type: p('Type'), Value: p('Value'), Line: 'default', Status: 'ENABLE' });
    return Response.json({ RecordId });
  }
  const row = records.get(p('RecordId'));
  if (action === 'UpdateDomainRecord') row.Value = p('Value');
  if (action === 'SetDomainRecordStatus') {
    if (p('Status') === 'Disable' && failPause.has(row.RR) || p('Status') === 'Enable' && failResume.has(row.RR)) return Response.json({ Code: 'Forbidden.RAM', Message: 'denied' }, { status: 403 });
    row.Status = p('Status') === 'Disable' ? 'DISABLE' : 'ENABLE';
  }
  return Response.json({ RecordId: p('RecordId') });
};
const lookup = (rr, type = 'A') => [...records.values()].find((row) => row.RR === rr && row.Type === type);

const { database, db, adminCookie, createUser, sessionFor } = await setupTestApp('cleanup');
const nodesRoute = await import('../app/api/admin/nodes/route.ts');
const sharesRoute = await import('../app/api/admin/node-shares/route.ts');
const dnsRoute = await import('../app/api/admin/node-dns/route.ts');
const settingsRoute = await import('../app/api/admin/settings/route.ts');
const accountsRoute = await import('../app/api/admin/aliyun-accounts/route.ts');
const domainsRoute = await import('../app/api/admin/domains/route.ts');
const nyanpassRoute = await import('../app/api/admin/nyanpass/route.ts');
const tasksRoute = await import('../app/api/v1/tasks/route.ts');
const reportRoute = await import('../app/api/v1/report/route.ts');
const { createMonitor } = await import('../lib/background-monitor.ts');
const { parseServiceStates, recordNyanpassServices } = await import('../lib/nyanpass-service.ts');
const { listInstances, listNodes } = await import('../lib/dashboard-data.ts');

const url = 'https://panel.test/api/x';
const DAY = 24 * 60 * 60 * 1000;
const json = async (response) => ({ status: response.status, body: await response.json() });
const ny = 'bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "-t aaaaaaaa-1111 -u https://ny.example.test"';
const events = (nodeId, kind) => database.query('SELECT message, level FROM events WHERE node_id = ? AND kind = ? ORDER BY id', [nodeId, kind]);

await settingsRoute.PATCH(api(url, 'PATCH', { multiUserEnabled: true }, adminCookie));
const tenantUser = await createUser('tenant', 'tenant-password-123');
const tenant = await sessionFor('tenant');
for (const [cookie, key, domain] of [[adminCookie, 'ADMINKEY0001', 'admin.example'], [tenant, 'TENANTKEY001', 'tenant.example']]) {
  const account = await json(await accountsRoute.POST(api(url, 'POST', { name: `${domain}-key`, accessKeyId: key, accessKeySecret: `${key}-secret` }, cookie)));
  assert.equal(account.status, 201, JSON.stringify(account.body));
  assert.equal((await domainsRoute.POST(api(url, 'POST', { name: domain, accountId: account.body.account.id }, cookie))).status, 201);
}

async function createNode(name, body = {}) {
  const created = await json(await nodesRoute.POST(api(url, 'POST', { name, rootPassword: 'test-password-123', nyanpass: [{ name: `in-${name}`, command: ny }], ...body }, adminCookie)));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.node.id;
  const token = `pd_cleanup_${name}`;
  await database.query("UPDATE nodes SET token_hash = ?, nyanpass_status = 'ready' WHERE id = ?", [createHash('sha256').update(token).digest('hex'), id]);
  await database.query("UPDATE nyanpass_instances SET status = 'success' WHERE node_id = ?", [id]);
  return { id, token };
}
const report = (token, ip, type = 'A') => reportRoute.POST(new Request('https://panel.test/api/v1/report', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Secret-Token': token }, body: JSON.stringify({ ip, type }) }));
const share = (body, cookie = adminCookie) => sharesRoute.POST(api(url, 'POST', { userId: tenantUser.id, ...body }, cookie));
const shares = (nodeId) => database.query('SELECT user_id, expires_at FROM node_shares WHERE node_id = ?', [nodeId]);
const remove = (id, query = '') => nodesRoute.DELETE(api(`${url}?id=${id}${query}`, 'DELETE', undefined, adminCookie));

test('a share can expire: the monitor cancels it, removes registrations and pauses the user\'s records', async () => {
  const { id, token } = await createNode('jp', { domainName: 'admin.example', recordV4: 'jp1' });
  assert.equal((await report(token, '198.51.100.1')).status, 200);
  for (const expiresAt of ['not a date', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 4000 * DAY).toISOString(), 12345]) {
    assert.equal((await share({ nodeId: id, expiresAt })).status, 400, String(expiresAt));
  }
  const soon = new Date(Date.now() + 2 * DAY);
  const created = await json(await share({ nodeId: id, expiresAt: soon.toISOString() }));
  assert.equal(created.status, 201);
  assert.equal(created.body.share.expiresAt, soon.toISOString());
  const [node] = await listNodes(db, { id: 'x', username: 'admin', role: 'admin' });
  assert.deepEqual(node.sharedWith, [{ userId: tenantUser.id, username: 'tenant', expiresAt: soon.toISOString() }]);
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId: id, userId: tenantUser.id, domainName: 'admin.example', recordV4: 'jp2' }, adminCookie))).status, 201);
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId: id, domainName: 'tenant.example', recordV4: 'mine' }, tenant))).status, 201);
  const instance = await json(await nyanpassRoute.POST(api(url, 'POST', { nodeId: id, name: 'tenant-in', command: ny }, tenant)));
  assert.equal(instance.status, 201, JSON.stringify(instance.body));

  // 只有管理员能改到期日；可以延长、清空。
  const patch = (body, cookie = adminCookie) => sharesRoute.PATCH(api(url, 'PATCH', { nodeId: id, userId: tenantUser.id, ...body }, cookie));
  assert.equal((await patch({ expiresAt: null }, tenant)).status, 403);
  assert.equal((await patch({ expiresAt: 'x' })).status, 400);
  assert.equal((await patch({ userId: 'nobody', expiresAt: null })).status, 404);
  assert.equal((await json(await patch({ expiresAt: null }))).body.share.expiresAt, null);

  const tick = createMonitor();
  const now = Date.now();
  await tick(new Date(now + 30 * DAY));
  assert.equal((await shares(id)).length, 1, 'no expiry means unlimited');
  assert.equal((await patch({ expiresAt: soon.toISOString() })).status, 200);
  await tick(new Date(soon.getTime() - 1000));
  assert.equal((await shares(id)).length, 1, 'still valid until the expiry');

  // 对方的实例正在同步时不打断，下一轮再取消。
  await database.query("UPDATE nyanpass_instances SET status = 'running' WHERE name = 'tenant-in'");
  await tick(new Date(soon.getTime() + 1000));
  assert.equal((await shares(id)).length, 1);
  assert.equal(lookup('jp2').Status, 'ENABLE');
  await database.query("UPDATE nyanpass_instances SET status = 'success' WHERE name = 'tenant-in'");
  await tick(new Date(soon.getTime() + 16_000));
  assert.equal((await shares(id)).length, 0);
  assert.equal(lookup('jp2').Status, 'DISABLE');
  assert.equal(lookup('mine').Status, 'DISABLE');
  assert.equal(lookup('jp1').Status, 'ENABLE', 'the owner\'s record is untouched');
  assert.equal((await database.query("SELECT COUNT(*) AS n FROM nyanpass_instances WHERE name = 'tenant-in'"))[0].n, 0);
  assert.equal((await database.query('SELECT COUNT(*) AS n FROM node_dns_records WHERE node_id = ?', [id]))[0].n, 0);
  assert.match((await events(id, 'node_unshared'))[0].message, /^分享到期，已自动取消 tenant 对机器 jp 的分享，移除了 1 个实例登记和 2 组解析$/);
  assert.equal((await events(id, 'dns_paused')).length, 2);
  await tick(new Date(soon.getTime() + 32_000));
  assert.equal((await events(id, 'node_unshared')).length, 1);
  assert.equal((await remove(id)).status, 200);
});

test('the panel shows whether Nyanpass is still running, tolerating short restarts', async () => {
  const { id, token } = await createNode('svc');
  const poll = (services) => tasksRoute.GET(new Request('https://panel.test/api/v1/tasks', { headers: { 'X-Secret-Token': token, 'X-Agent-Version': '0.9.3', ...(services ? { 'X-Nyanpass-Services': services } : {}) } }));
  const viewer = { id: 'x', username: 'admin', role: 'admin' };
  const state = async () => (await listInstances(db, viewer)).find((row) => row.nodeId === id).serviceState;
  assert.equal((await poll()).status, 200);
  assert.equal(await state(), null, 'older probes report nothing');
  assert.equal((await poll('v1;in-svc=running;other=stopped')).status, 200);
  assert.equal(await state(), 'running');

  const start = new Date();
  const at = (seconds) => new Date(start.getTime() + seconds * 1000);
  const record = (value, seconds, lastPoll = seconds - 10) => recordNyanpassServices(db, id, value, at(seconds), at(lastPoll));
  await record('v1;in-svc=stopped', 0);
  await record('v1;in-svc=starting', 10);
  await record('v1;in-svc=running', 30);
  await record('v1;in-svc=running', 100);
  assert.equal((await events(id, 'nyanpass_service_stopped')).length, 0, 'a quick restart is not an outage');

  // 刚发现没有运行机器就关机了：重新开机后重新观察，不会一上来就判停止。
  await record('v1;in-svc=stopped', 110);
  await record('v1;in-svc=starting', 900, 110);
  assert.equal(await state(), 'suspect');
  await record('v1;in-svc=running', 920);
  assert.equal((await events(id, 'nyanpass_service_stopped')).length, 0);

  // 反复崩溃重启：每次轮询看到的都是刚启动，超过一分钟算停止；服务被删掉同样算。
  await record('v1;in-svc=starting', 1000);
  await record('garbage', 1020);
  await record('v1;in-svc=starting', 1059);
  assert.equal(await state(), 'suspect');
  await record('v1', 1061);
  await record('v1;in-svc=stopped', 1100);
  assert.equal(await state(), 'stopped');
  const stopped = await events(id, 'nyanpass_service_stopped');
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].level, 'error');
  assert.match(stopped[0].message, /in-svc 已停止运行/);

  await database.query('UPDATE nodes SET offline_since = ? WHERE id = ?', [start, id]);
  assert.equal(await state(), null, 'unknown while the machine is offline');
  await database.query('UPDATE nodes SET offline_since = NULL WHERE id = ?', [id]);
  await record('v1;in-svc=running', 1061 + 600);
  assert.deepEqual((await events(id, 'nyanpass_service_recovered')).map((event) => event.message), ['Nyanpass 实例 in-svc 已恢复运行，停止约 10 分钟']);

  assert.equal(parseServiceStates(null), null);
  assert.equal(parseServiceStates('v2;a=running'), null);
  assert.equal(parseServiceStates('v1;a=weird'), null);
  assert.deepEqual([...parseServiceStates('v1')], []);
  assert.equal((await remove(id)).status, 200);
});

test('deleting a node pauses its records on Aliyun when asked, and reusing a record resumes it', async () => {
  const first = await createNode('del-a', { domainName: 'admin.example', recordV4: 'da', recordV6: 'da6', extraDns: [{ domainName: 'admin.example', recordV4: 'da-extra' }] });
  assert.equal((await report(first.token, '198.51.100.10')).status, 200);
  assert.equal((await report(first.token, '2001:db8::10', 'AAAA')).status, 200);
  assert.equal((await share({ nodeId: first.id })).status, 201);
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId: first.id, domainName: 'tenant.example', recordV4: 'guest' }, tenant))).status, 201);

  const deleted = await json(await remove(first.id, '&pauseDns=1'));
  assert.deepEqual(deleted, { status: 200, body: { status: 'ok', pausedRecords: 4, warnings: [] } });
  for (const [rr, type] of [['da', 'A'], ['da6', 'AAAA'], ['da-extra', 'A'], ['guest', 'A']]) assert.equal(lookup(rr, type).Status, 'DISABLE', rr);

  // 同一条记录用在新节点上：首次上报时恢复解析；之后手动暂停的不会被校对打开。
  const second = await createNode('del-b', { domainName: 'admin.example', recordV4: 'da', extraDns: [{ domainName: 'admin.example', recordV4: 'da-extra' }] });
  assert.equal((await report(second.token, '198.51.100.11')).status, 200);
  assert.deepEqual([lookup('da').Status, lookup('da').Value, lookup('da-extra').Status], ['ENABLE', '198.51.100.11', 'ENABLE']);
  lookup('da').Status = 'DISABLE';
  assert.equal((await report(second.token, '198.51.100.11')).status, 200);
  assert.equal((await report(second.token, '198.51.100.12')).status, 200);
  assert.equal(lookup('da').Status, 'DISABLE', 'a record paused by hand stays paused');
  lookup('da').Status = 'ENABLE';
  // 编辑节点换成之前暂停过的记录，同样恢复。
  const patched = await nodesRoute.PATCH(api(url, 'PATCH', { id: second.id, name: 'del-b', domainName: 'admin.example', recordV4: 'da', recordV6: 'da6', syncEnabled: true }, adminCookie));
  assert.equal(patched.status, 200);
  assert.equal((await report(second.token, '2001:db8::11', 'AAAA')).status, 200);
  assert.equal(lookup('da6', 'AAAA').Status, 'ENABLE');

  // 只改 IPv6 记录时，不会顺带打开手动暂停的 IPv4 记录。
  lookup('da').Status = 'DISABLE';
  lookup('da6', 'AAAA').Status = 'DISABLE';
  const edit = (recordV6) => nodesRoute.PATCH(api(url, 'PATCH', { id: second.id, name: 'del-b', domainName: 'admin.example', recordV4: 'da', recordV6, syncEnabled: true }, adminCookie));
  assert.equal((await edit('')).status, 200);
  assert.equal((await edit('da6')).status, 200);
  assert.deepEqual([lookup('da').Status, lookup('da6', 'AAAA').Status], ['DISABLE', 'ENABLE']);
  lookup('da').Status = 'ENABLE';

  // 不勾选时保持原来的行为。
  assert.deepEqual((await json(await remove(second.id))).body, { status: 'ok', pausedRecords: 0, warnings: [] });
  assert.equal(lookup('da').Status, 'ENABLE');
});

test('a failed resume is retried until it succeeds and never exposes the old address', async () => {
  records.set('90', { RecordId: '90', domain: 'admin.example', RR: 'retry', Type: 'A', Value: '203.0.113.1', Line: 'default', Status: 'DISABLE' });
  records.set('91', { RecordId: '91', domain: 'admin.example', RR: 'retry-extra', Type: 'A', Value: '203.0.113.1', Line: 'default', Status: 'DISABLE' });
  const { id, token } = await createNode('retry', { domainName: 'admin.example', recordV4: 'retry', extraDns: [{ domainName: 'admin.example', recordV4: 'retry-extra' }] });
  failResume.add('retry').add('retry-extra');
  assert.equal((await report(token, '198.51.100.70')).status, 502);
  assert.deepEqual([lookup('retry').Status, lookup('retry').Value], ['DISABLE', '198.51.100.70'], 'the address is corrected before resuming');
  failResume.delete('retry');
  assert.equal((await report(token, '198.51.100.70')).status, 502);
  assert.deepEqual([lookup('retry').Status, lookup('retry-extra').Status], ['ENABLE', 'DISABLE']);
  failResume.clear();
  assert.equal((await report(token, '198.51.100.70')).status, 200);
  assert.equal(lookup('retry-extra').Status, 'ENABLE');
  lookup('retry').Status = 'DISABLE';
  assert.equal((await report(token, '198.51.100.70')).status, 200);
  assert.equal(lookup('retry').Status, 'DISABLE', 'only until the first success');
  assert.equal((await remove(id)).status, 200);
});

test('records the machine never synced are left alone when it is deleted or unshared', async () => {
  for (const [key, rr, type] of [['95', 'live', 'A'], ['96', 'live6', 'AAAA'], ['97', 'live-guest', 'AAAA']]) {
    records.set(key, { RecordId: key, domain: rr === 'live-guest' ? 'tenant.example' : 'admin.example', RR: rr, Type: type, Value: 'elsewhere', Line: 'default', Status: 'ENABLE' });
  }
  // 从没上线过的节点。
  const never = await createNode('never', { domainName: 'admin.example', recordV4: 'live' });
  assert.deepEqual((await json(await remove(never.id, '&pauseDns=1'))).body, { status: 'ok', pausedRecords: 0, warnings: [] });
  // 只有 IPv4 的机器填了 IPv6 记录。
  const v4only = await createNode('v4only', { domainName: 'admin.example', recordV4: 'v4', recordV6: 'live6' });
  assert.equal((await report(v4only.token, '198.51.100.80')).status, 200);
  assert.equal((await share({ nodeId: v4only.id })).status, 201);
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId: v4only.id, domainName: 'tenant.example', recordV6: 'live-guest' }, tenant))).status, 201);
  assert.equal((await sharesRoute.DELETE(api(`${url}?nodeId=${v4only.id}&userId=${tenantUser.id}`, 'DELETE', undefined, adminCookie))).status, 200);
  assert.equal((await json(await remove(v4only.id, '&pauseDns=1'))).body.pausedRecords, 1);
  for (const [rr, type] of [['live', 'A'], ['live6', 'AAAA'], ['live-guest', 'AAAA']]) assert.equal(lookup(rr, type).Status, 'ENABLE', rr);
  assert.equal(lookup('v4').Status, 'DISABLE');
});

test('deleting an old node never pauses records that point elsewhere or belong to another node', async () => {
  const old = await createNode('old', { domainName: 'admin.example', recordV4: 'moved', recordV6: 'manual6', extraDns: [{ domainName: 'admin.example', recordV4: 'manual' }, { domainName: 'admin.example', recordV4: 'still-here' }] });
  assert.equal((await report(old.token, '198.51.100.20')).status, 200);
  assert.equal((await report(old.token, '2001:db8::20', 'AAAA')).status, 200);
  // 停用旧节点的同步，由新节点接手 moved；另外两条在阿里云上手动改到了别处。
  assert.equal((await nodesRoute.PATCH(api(url, 'PATCH', { id: old.id, name: 'old', domainName: 'admin.example', recordV4: 'moved', recordV6: 'manual6', syncEnabled: false }, adminCookie))).status, 200);
  const next = await createNode('new', { domainName: 'admin.example', recordV4: 'moved' });
  assert.equal((await report(next.token, '198.51.100.20')).status, 200);
  lookup('manual').Value = '203.0.113.9';
  lookup('manual6', 'AAAA').Value = '2001:db8::99';
  const deleted = await json(await remove(old.id, '&pauseDns=1'));
  assert.deepEqual(deleted.body, { status: 'ok', pausedRecords: 1, warnings: [] });
  assert.equal(lookup('moved').Status, 'ENABLE', 'managed by the new node now');
  assert.equal(lookup('manual').Status, 'ENABLE');
  assert.equal(lookup('manual6', 'AAAA').Status, 'ENABLE');
  assert.equal(lookup('still-here').Status, 'DISABLE');

  // 暂停失败：节点照常删除，并返回需要手动处理的记录。
  failPause.add('moved');
  const failed = await json(await remove(next.id, '&pauseDns=1'));
  assert.equal(failed.status, 200);
  assert.equal(failed.body.pausedRecords, 0);
  assert.match(failed.body.warnings[0], /^A moved\.admin\.example：Forbidden\.RAM/);
  assert.equal((await database.query('SELECT COUNT(*) AS n FROM nodes WHERE id = ?', [next.id]))[0].n, 0);
});
