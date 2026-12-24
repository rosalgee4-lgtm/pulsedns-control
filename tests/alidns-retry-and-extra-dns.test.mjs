import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { api, setupTestApp } from './test-app.mjs';

process.env.PULSEDNS_TRUST_PROXY = '1';

// 有状态的阿里云 DNS 模拟。faults 里的函数可以让某次请求失败（返回 Response 或抛出异常）。
const records = new Map();
const requests = [];
const faults = [];
let nextRecordId = 1;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.host !== 'alidns.aliyuncs.com') return realFetch(input, init);
  const action = init.headers['x-acs-action'];
  const p = (name) => url.searchParams.get(name);
  const rr = p('RR') ?? p('RRKeyWord') ?? records.get(p('RecordId'))?.RR ?? '';
  requests.push({ action, rr, nonce: init.headers['x-acs-signature-nonce'], date: init.headers['x-acs-date'], authorization: init.headers.Authorization });
  for (const fault of faults) {
    const outcome = fault({ action, rr });
    if (outcome) return outcome;
  }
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
  if (action === 'UpdateDomainRecord') {
    records.get(p('RecordId')).Value = p('Value');
    return Response.json({ RecordId: p('RecordId') });
  }
  return Response.json({ Code: 'UnknownAction' }, { status: 400 });
};
const lookup = (rr, domain, type = 'A') => [...records.values()].find((row) => row.RR === rr && row.domain === domain && row.Type === type);
const apiError = (Code, status = 400) => Response.json({ Code, Message: 'Request was denied due to api flow control.' }, { status });
const networkError = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }); };
// 让某个主机记录的请求失败 times 次。
function failRr(rr, times, outcome) {
  let left = times;
  const fault = (request) => (request.rr === rr && left-- > 0 ? outcome() : null);
  faults.push(fault);
  return () => faults.splice(faults.indexOf(fault), 1);
}

const { database, db, adminCookie, createUser, sessionFor } = await setupTestApp('retry');
const { syncAliDnsRecord, aliDnsRetry, isRetryableAliDnsFailure, formatAliDnsError } = await import('../lib/alidns.ts');
const sleeps = [];
aliDnsRetry.sleep = async (ms) => { sleeps.push(ms); };
const nodesRoute = await import('../app/api/admin/nodes/route.ts');
const sharesRoute = await import('../app/api/admin/node-shares/route.ts');
const dnsRoute = await import('../app/api/admin/node-dns/route.ts');
const settingsRoute = await import('../app/api/admin/settings/route.ts');
const accountsRoute = await import('../app/api/admin/aliyun-accounts/route.ts');
const domainsRoute = await import('../app/api/admin/domains/route.ts');
const reportRoute = await import('../app/api/v1/report/route.ts');
const { listDnsRecords, listEvents, listNodes } = await import('../lib/dashboard-data.ts');

const url = 'https://panel.test/api/x';
const ny = (flags) => `bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "${flags}"`;
const json = async (response) => ({ status: response.status, body: await response.json() });
const SECRET = 'ADMINKEY0001-secret';

async function addDomain(cookie, keyId, domain) {
  const account = await json(await accountsRoute.POST(api(url, 'POST', { name: `${domain}-key`, accessKeyId: keyId, accessKeySecret: `${keyId}-secret` }, cookie)));
  assert.equal(account.status, 201, JSON.stringify(account.body));
  assert.equal((await domainsRoute.POST(api(url, 'POST', { name: domain, accountId: account.body.account.id }, cookie))).status, 201);
}

await settingsRoute.PATCH(api(url, 'PATCH', { multiUserEnabled: true }, adminCookie));
const tenantUser = await createUser('tenant', 'tenant-password-123');
const tenant = await sessionFor('tenant');
await addDomain(adminCookie, 'ADMINKEY0001', 'admin.example');
await addDomain(adminCookie, 'ADMINKEY0002', 'second.example');
await addDomain(tenant, 'TENANTKEY001', 'tenant.example');

const createNode = (body, cookie = adminCookie) => nodesRoute.POST(api(url, 'POST', {
  rootPassword: 'test-password-123', nyanpass: [{ name: `in-${body.name}`, command: ny('-t aaaaaaaa-1111 -u https://ny.example.test') }], ...body,
}, cookie));
const eventCount = async (nodeId, where, params = []) => (await database.query(`SELECT COUNT(*) AS n FROM events WHERE node_id = ? AND ${where}`, [nodeId, ...params]))[0].n;

test('throttling is retried with a fresh nonce and signature each time', async () => {
  requests.length = 0; sleeps.length = 0;
  const stop = failRr('throttled', 1, () => apiError('Throttling.Api'));
  const result = await syncAliDnsRecord('admin.example', 'throttled', 'A', '198.51.100.1');
  stop();
  assert.deepEqual(result, { ok: true, created: true });
  const describes = requests.filter((request) => request.action === 'DescribeDomainRecords');
  assert.equal(describes.length, 2);
  assert.notEqual(describes[0].nonce, describes[1].nonce);
  assert.notEqual(describes[0].authorization, describes[1].authorization, 'each attempt is signed again');
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 500 && sleeps[0] <= 900, `first backoff ${sleeps[0]}`);
});

test('network failures stop after three attempts and report the underlying cause without secrets', async () => {
  requests.length = 0; sleeps.length = 0;
  const stop = failRr('flaky', 99, networkError);
  const result = await syncAliDnsRecord('admin.example', 'flaky', 'A', '198.51.100.1');
  stop();
  assert.equal(result.ok, false);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map((request) => request.nonce)).size, 3);
  assert.equal(result.error, 'fetch failed (ECONNRESET)');
  assert.doesNotMatch(result.error, new RegExp(`${SECRET}|ADMINKEY0001|Signature|alidns\\.aliyuncs\\.com|DomainName`));
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[1] >= 1500 && sleeps[1] <= 1900, `second backoff ${sleeps[1]}`);
});

test('authentication, permission and parameter errors are not retried', async () => {
  for (const code of ['Forbidden.RAM', 'InvalidParameter', 'SignatureDoesNotMatch', 'InvalidAccessKeyId.NotFound', 'DomainRecordDuplicate']) {
    requests.length = 0; sleeps.length = 0;
    const stop = failRr('denied', 99, () => apiError(code, code.startsWith('Forbidden') ? 403 : 400));
    const result = await syncAliDnsRecord('admin.example', 'denied', 'A', '198.51.100.1');
    stop();
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(`^${code.replace('.', '\\.')}`));
    assert.equal(requests.length, 1, code);
    assert.equal(sleeps.length, 0);
  }
  assert.equal(isRetryableAliDnsFailure(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })), true);
  assert.equal(isRetryableAliDnsFailure(new TypeError('Invalid URL')), false);
  assert.equal(formatAliDnsError(new TypeError('fetch failed', { cause: { code: 'https://alidns.aliyuncs.com/?AccessKeyId=x&Signature=y' } })), 'fetch failed');
  assert.equal(formatAliDnsError(new TypeError('fetch failed', { cause: { errno: -54 } })), 'fetch failed (-54)');
  assert.equal(formatAliDnsError(Object.assign(new Error('x'), { name: 'TimeoutError' })), '阿里云 DNS 请求超时 (TimeoutError)');
});

test('gateway errors without an Aliyun code are retried; three throttles in a row still fail', async () => {
  requests.length = 0;
  let stop = failRr('gateway', 2, () => new Response('bad gateway', { status: 502 }));
  assert.equal((await syncAliDnsRecord('admin.example', 'gateway', 'A', '198.51.100.1')).ok, true);
  stop();
  requests.length = 0;
  // 5xx 即使带 Code 也重试；429 同理。
  for (const [code, status] of [['InternalError', 500], ['ServiceUnavailable', 503], ['TooManyRequests', 429]]) {
    requests.length = 0;
    stop = failRr(`s${status}`, 1, () => apiError(code, status));
    assert.equal((await syncAliDnsRecord('admin.example', `s${status}`, 'A', '198.51.100.1')).ok, true, code);
    stop();
    assert.equal(requests.filter((request) => request.action === 'DescribeDomainRecords').length, 2, code);
  }
  // 响应头已到、读响应体时断连或超时：按网络错误重试，并报出真实原因。
  const brokenBody = (error) => () => ({ ok: true, status: 200, text: async () => { throw error; } });
  requests.length = 0;
  stop = failRr('halfbody', 1, brokenBody(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })));
  assert.equal((await syncAliDnsRecord('admin.example', 'halfbody', 'A', '198.51.100.1')).ok, true);
  stop();
  assert.equal(requests.filter((request) => request.action === 'DescribeDomainRecords').length, 2);
  requests.length = 0;
  stop = failRr('deadbody', 99, brokenBody(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })));
  const dead = await syncAliDnsRecord('admin.example', 'deadbody', 'A', '198.51.100.1');
  stop();
  assert.deepEqual(dead, { ok: false, error: 'terminated (UND_ERR_SOCKET)' });
  assert.equal(requests.length, 3);
  // 200 但不是 JSON：不重试。
  requests.length = 0;
  stop = failRr('garbage', 99, () => new Response('<html>', { status: 200 }));
  assert.deepEqual(await syncAliDnsRecord('admin.example', 'garbage', 'A', '198.51.100.1'), { ok: false, error: '阿里云 DNS 返回 HTTP 200' });
  stop();
  assert.equal(requests.length, 1);

  requests.length = 0;
  stop = failRr('busy', 99, () => apiError('Throttling.User'));
  const result = await syncAliDnsRecord('admin.example', 'busy', 'A', '198.51.100.1');
  stop();
  assert.equal(result.ok, false);
  assert.match(result.error, /^Throttling\.User/);
  assert.equal(requests.length, 3);
});

let nodeId = '';
const nodeToken = 'pd_retry_test_token';
const report = (ip, type = 'A') => reportRoute.POST(new Request('https://panel.test/api/v1/report', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Secret-Token': nodeToken }, body: JSON.stringify({ ip, type }) }));

test('a node is created with additional domains; a blank IPv4 or IPv6 record is simply not resolved', async () => {
  const base = { name: 'aws-jp', domainName: 'admin.example', recordV4: 'jp1' };
  const bad = [
    [{ domainName: 'second.example', recordV4: '', recordV6: '' }],
    [{ domainName: '', recordV4: 'x' }],
    [{ domainName: 'tenant.example', recordV4: 'x' }],
    [{ domainName: 'admin.example', recordV4: 'jp1' }],
    [{ domainName: 'second.example', recordV4: 'dup' }, { domainName: 'second.example', recordV4: 'dup' }],
    [{ domainName: 'second.example', recordV4: 'bad name!' }],
    Array.from({ length: 11 }, (_, index) => ({ domainName: 'second.example', recordV4: `n${index}` })),
  ];
  for (const extraDns of bad) assert.equal((await createNode({ ...base, extraDns })).status, 400, JSON.stringify(extraDns));
  assert.equal((await database.query('SELECT COUNT(*) AS n FROM nodes'))[0].n, 0);

  const created = await json(await createNode({ ...base, extraDns: [
    { domainName: 'second.example', recordV4: 'ex', recordV6: '' },
    { domainName: 'second.example', recordV4: '', recordV6: 'only6' },
  ] }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  nodeId = created.body.node.id;
  assert.deepEqual(created.body.dnsRecords.map((record) => [record.domainName, record.recordV4, record.recordV6, record.assigned, record.ownerName]), [
    ['second.example', 'ex', null, false, 'admin'], ['second.example', null, 'only6', false, 'admin'],
  ]);
  // 已被附加域名占用的记录，其他节点不能再用。
  assert.equal((await createNode({ name: 'other', domainName: 'second.example', recordV4: 'ex' })).status, 409);
  assert.equal((await createNode({ name: 'other', extraDns: [{ domainName: 'second.example', recordV6: 'only6' }] })).status, 409);

  await database.query("UPDATE nodes SET token_hash = ?, nyanpass_status = 'ready' WHERE id = ?", [createHash('sha256').update(nodeToken).digest('hex'), nodeId]);
  assert.equal((await report('198.51.100.10')).status, 200);
  assert.equal(lookup('jp1', 'admin.example').Value, '198.51.100.10');
  assert.equal(lookup('ex', 'second.example').Value, '198.51.100.10');
  assert.equal(lookup('ex', 'second.example', 'AAAA'), undefined, 'blank IPv6 is not resolved');
  assert.equal(lookup('only6', 'second.example'), undefined, 'blank IPv4 is not resolved');
  assert.equal((await report('2001:db8::10', 'AAAA')).status, 200);
  assert.equal(lookup('only6', 'second.example', 'AAAA').Value, '2001:db8::10');
  assert.equal(lookup('ex', 'second.example', 'AAAA'), undefined);
});

test('additional domains can be added to and removed from an existing node by its owner only', async () => {
  const add = (body, cookie = adminCookie) => dnsRoute.POST(api(url, 'POST', { nodeId, ...body }, cookie));
  assert.equal((await add({ domainName: 'second.example', recordV4: 'late' }, tenant)).status, 404, 'not the owner, not shared');
  assert.equal((await add({ domainName: 'tenant.example', recordV4: 'late' })).status, 400, 'only the node owner\'s domains');
  assert.equal((await add({ domainName: 'second.example' })).status, 400);
  assert.equal((await add({ domainName: 'second.example', recordV4: 'ex' })).status, 409);
  assert.equal((await add({ domainName: 'admin.example', recordV4: 'jp1' })).status, 409, 'the main record is taken');

  // 创建之后再添加也受每节点 10 组的上限约束（已有 2 组）。
  const fillers = [];
  for (let index = 0; index < 8; index += 1) {
    const filler = await json(await add({ domainName: 'second.example', recordV6: `fill${index}` }));
    assert.equal(filler.status, 201, JSON.stringify(filler.body));
    fillers.push(filler.body.record.id);
  }
  assert.equal((await add({ domainName: 'second.example', recordV4: 'eleventh' })).status, 400);
  for (const id of fillers) assert.equal((await dnsRoute.DELETE(api(`${url}?id=${id}`, 'DELETE', undefined, adminCookie))).status, 200);

  const added = await json(await add({ domainName: 'second.example', recordV4: 'late' }));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.record.assigned, false);
  assert.equal(lookup('late', 'second.example').Value, '198.51.100.10', 'synced immediately');

  // 普通用户在自己的节点上用自己的主域名添加附加域名。
  const own = await json(await createNode({ name: 'tenant-node', domainName: 'tenant.example', recordV4: 'main' }, tenant));
  assert.equal(own.status, 201, JSON.stringify(own.body));
  const ownExtra = await json(await dnsRoute.POST(api(url, 'POST', { nodeId: own.body.node.id, domainName: 'tenant.example', recordV6: 'six' }, tenant)));
  assert.equal(ownExtra.status, 201, JSON.stringify(ownExtra.body));
  assert.equal(ownExtra.body.record.ownerId, tenantUser.id);
  // 管理员给别人的节点加附加域名时，仍然只能用节点主人的主域名，记录也归节点主人。
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId: own.body.node.id, domainName: 'second.example', recordV4: 'x' }, adminCookie))).status, 400);
  const byAdmin = await json(await dnsRoute.POST(api(url, 'POST', { nodeId: own.body.node.id, domainName: 'tenant.example', recordV4: 'byadmin' }, adminCookie)));
  assert.equal(byAdmin.body.record.ownerId, tenantUser.id);

  // 被分享的用户看不到机器主人的附加域名，也删不掉。
  assert.equal((await sharesRoute.POST(api(url, 'POST', { nodeId, userId: tenantUser.id }, adminCookie))).status, 201);
  const viewer = { id: tenantUser.id, username: 'tenant', role: 'user' };
  assert.equal((await listNodes(db, viewer)).find((node) => node.id === nodeId).domainName, null);
  assert.deepEqual((await listDnsRecords(db, viewer)).map((record) => record.recordV4 ?? record.recordV6).sort(), ['byadmin', 'six']);
  assert.doesNotMatch(JSON.stringify(await listEvents(db, viewer)), /second\.example|admin\.example/);
  assert.equal((await dnsRoute.DELETE(api(`${url}?id=${added.body.record.id}`, 'DELETE', undefined, tenant))).status, 404);
  // 取消分享不会动机器主人的附加域名。
  assert.equal((await sharesRoute.DELETE(api(`${url}?nodeId=${nodeId}&userId=${tenantUser.id}`, 'DELETE', undefined, adminCookie))).status, 200);
  assert.equal(lookup('ex', 'second.example').Status, 'ENABLE');
  assert.equal((await database.query('SELECT COUNT(*) AS n FROM node_dns_records WHERE node_id = ?', [nodeId]))[0].n, 3);

  assert.equal((await dnsRoute.DELETE(api(`${url}?id=${added.body.record.id}`, 'DELETE', undefined, adminCookie))).status, 200);
  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(lookup('ex', 'second.example').Value, '198.51.100.11');
  assert.equal(lookup('late', 'second.example').Value, '198.51.100.10', 'a removed additional domain is no longer synced');
});

test('a failure that has since recovered gets exactly one recovery event, per record', async () => {
  const recovered = (label) => eventCount(nodeId, "kind = 'dns_recovered' AND message = ?", [`A 记录 ${label} 校对已恢复一致`]);
  const failed = (label) => eventCount(nodeId, "kind = 'dns_failed' AND message LIKE ?", [`A 记录 ${label} 同步失败：%`]);
  const latest = async () => (await database.query("SELECT kind, message FROM events WHERE node_id = ? AND ip_type = 'A' AND kind IN ('dns_synced', 'dns_recovered', 'dns_failed') ORDER BY id DESC LIMIT 1", [nodeId]))[0];

  // 正常校对不写事件。
  const before = await eventCount(nodeId, '1 = 1');
  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(await eventCount(nodeId, '1 = 1'), before);

  // 只有附加域名 ex 失败：主记录 jp1 不受影响。
  let stop = failRr('ex', 99, networkError);
  const failedReport = await json(await report('198.51.100.11'));
  stop();
  assert.equal(failedReport.status, 502);
  assert.equal(failedReport.body.reportAccepted, true);
  assert.match(failedReport.body.error, /ex\.second\.example: fetch failed \(ECONNRESET\)/);
  assert.equal(await failed('ex.second.example'), 1);
  assert.equal(await failed('jp1.admin.example'), 0);

  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(await recovered('ex.second.example'), 1);
  assert.equal(await recovered('jp1.admin.example'), 0, 'records are judged independently');
  assert.deepEqual(await latest(), { kind: 'dns_recovered', message: 'A 记录 ex.second.example 校对已恢复一致' });
  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(await recovered('ex.second.example'), 1, 'not repeated on later reconciles');

  // 主记录：成功事件历史上只写主机记录 jp1，失败事件写完整域名，两种写法要配对。
  stop = failRr('jp1', 99, () => apiError('Throttling.Api'));
  assert.equal((await report('198.51.100.11')).status, 502);
  assert.equal((await report('198.51.100.11')).status, 502);
  stop();
  assert.equal(await failed('jp1.admin.example'), 1, 'repeated failures within the hour are coalesced');
  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(await recovered('jp1.admin.example'), 1);
  assert.equal(await recovered('ex.second.example'), 1);

  // 恢复之后一小时内再次失败，要重新记录，不能被去重吞掉。
  stop = failRr('jp1', 99, networkError);
  assert.equal((await report('198.51.100.11')).status, 502);
  stop();
  assert.equal(await failed('jp1.admin.example'), 2);
  assert.equal((await latest()).kind, 'dns_failed');
  assert.equal((await report('198.51.100.11')).status, 200);
  assert.equal(await recovered('jp1.admin.example'), 2);

  // 地址变化时写的是「已同步」，不再额外补恢复事件。
  stop = failRr('jp1', 99, networkError);
  assert.equal((await report('198.51.100.11')).status, 502);
  stop();
  assert.equal((await report('198.51.100.12')).status, 200);
  assert.equal(await recovered('jp1.admin.example'), 2);
  assert.equal((await report('198.51.100.12')).status, 200);
  assert.equal(await recovered('jp1.admin.example'), 2);
});

test('pausing a node pauses its additional domains but not records of users it is shared with', async () => {
  const patch = (syncEnabled) => nodesRoute.PATCH(api(url, 'PATCH', { id: nodeId, name: 'aws-jp', domainName: 'admin.example', recordV4: 'jp1', recordV6: '', syncEnabled }, adminCookie));
  assert.equal((await sharesRoute.POST(api(url, 'POST', { nodeId, userId: tenantUser.id }, adminCookie))).status, 201);
  assert.equal((await dnsRoute.POST(api(url, 'POST', { nodeId, domainName: 'tenant.example', recordV4: 'guest' }, tenant))).status, 201);
  assert.equal((await patch(false)).status, 200);

  const pausedAdd = await json(await dnsRoute.POST(api(url, 'POST', { nodeId, domainName: 'second.example', recordV4: 'whilepaused' }, adminCookie)));
  assert.equal(pausedAdd.status, 201, JSON.stringify(pausedAdd.body));
  assert.match(pausedAdd.body.warnings.join(), /已暂停自动同步/);
  assert.equal(lookup('whilepaused', 'second.example'), undefined);

  assert.equal((await report('198.51.100.40')).status, 200);
  assert.equal(lookup('jp1', 'admin.example').Value, '198.51.100.12', 'main record paused');
  assert.equal(lookup('ex', 'second.example').Value, '198.51.100.12', 'additional domain paused with it');
  assert.equal(lookup('guest', 'tenant.example').Value, '198.51.100.40', 'the sharee\'s own record keeps syncing');

  // 重新启用后立即同步附加域名，不用等探针下一次上报。
  const resumed = await json(await patch(true));
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.body.warnings, []);
  assert.equal(lookup('jp1', 'admin.example').Value, '198.51.100.40');
  assert.equal(lookup('ex', 'second.example').Value, '198.51.100.40');
  assert.equal(lookup('whilepaused', 'second.example').Value, '198.51.100.40');
  assert.equal(lookup('only6', 'second.example', 'AAAA').Value, '2001:db8::10');
  assert.ok(resumed.body.events.some((event) => event.message === 'A 记录 ex.second.example 已同步'));
  // 本来就启用的节点再保存一次，不会重复同步附加域名。
  const calls = requests.length;
  assert.equal((await patch(true)).status, 200);
  assert.equal(requests.slice(calls).filter((request) => request.rr === 'ex').length, 0);
});

test('recovery matching keeps similar record names apart (apex @, jp1 vs jp10)', async () => {
  const created = await json(await createNode({ name: 'edge', domainName: 'admin.example', recordV4: '@', extraDns: [
    { domainName: 'second.example', recordV4: 'jp1' }, { domainName: 'second.example', recordV4: 'jp10' },
  ] }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const edgeId = created.body.node.id;
  const token = 'pd_edge_token';
  await database.query("UPDATE nodes SET token_hash = ?, nyanpass_status = 'ready' WHERE id = ?", [createHash('sha256').update(token).digest('hex'), edgeId]);
  const send = () => reportRoute.POST(new Request('https://panel.test/api/v1/report', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Secret-Token': token }, body: JSON.stringify({ ip: '198.51.100.77', type: 'A' }) }));
  const count = (kind, message) => eventCount(edgeId, 'kind = ? AND message LIKE ?', [kind, message]);
  assert.equal((await send()).status, 200);

  // jp10 和根记录 @ 各失败一次；jp1 一直正常，不能被算作失败或恢复。主机记录不允许下划线，LIKE 转义只是防御。
  const stops = [failRr('jp10', 99, networkError), failRr('@', 99, networkError)];
  assert.equal((await send()).status, 502);
  stops.forEach((stop) => stop());
  assert.equal(await count('dns_failed', 'A 记录 jp10.second.example 同步失败%'), 1);
  assert.equal(await count('dns_failed', 'A 记录 jp1.second.example 同步失败%'), 0);
  assert.equal(await count('dns_failed', 'A 记录 admin.example 同步失败%'), 1);

  assert.equal((await send()).status, 200);
  for (const [label, expected] of [['jp10.second.example', 1], ['jp1.second.example', 0], ['admin.example', 1]]) {
    assert.equal(await count('dns_recovered', `A 记录 ${label} 校对已恢复一致`), expected, label);
  }
  assert.equal((await send()).status, 200);
  assert.equal(await count('dns_recovered', '%校对已恢复一致'), 2);
});
