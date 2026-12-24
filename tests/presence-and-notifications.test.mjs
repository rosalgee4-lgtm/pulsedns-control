import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { api, setupTestApp } from './test-app.mjs';

process.env.PULSEDNS_TRUST_PROXY = '1';

// 模拟 Telegram 与阿里云。telegram.reply 决定下一次发送的结果。
const telegram = { sent: [], calls: 0, reply: null };
const dns = { records: new Map(), fail: false };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.host === 'api.telegram.org') {
    telegram.calls += 1;
    const body = JSON.parse(init.body);
    const reply = telegram.reply?.(body);
    if (reply) return reply;
    telegram.sent.push({ path: url.pathname, ...body });
    return Response.json({ ok: true, result: {} });
  }
  if (url.host !== 'alidns.aliyuncs.com') return realFetch(input, init);
  const action = init.headers['x-acs-action'];
  const p = (name) => url.searchParams.get(name);
  if (dns.fail) return Response.json({ Code: 'Forbidden', Message: 'denied' }, { status: 403 });
  if (action === 'DescribeDomains') return Response.json({ Domains: { Domain: [] } });
  if (action === 'DescribeDomainRecords') {
    const value = dns.records.get(`${p('RRKeyWord')}|${p('TypeKeyWord')}`);
    return Response.json({ DomainRecords: { Record: value ? [{ RecordId: `${p('RRKeyWord')}|${p('TypeKeyWord')}`, RR: p('RRKeyWord'), Type: p('TypeKeyWord'), Value: value, Line: 'default', Status: 'ENABLE' }] : [] } });
  }
  if (action === 'AddDomainRecord') dns.records.set(`${p('RR')}|${p('Type')}`, p('Value'));
  if (action === 'UpdateDomainRecord') dns.records.set(p('RecordId'), p('Value'));
  return Response.json({ RecordId: '1' });
};

const { database, db, adminCookie, createUser, sessionFor } = await setupTestApp('presence');
const { sweepNodePresence } = await import('../lib/node-presence.ts');
const { createMonitor } = await import('../lib/background-monitor.ts');
const { dispatchNotifications, latestEventId } = await import('../lib/notifications.ts');
const { listEvents, listNodes } = await import('../lib/dashboard-data.ts');
const { aliDnsRetry } = await import('../lib/alidns.ts');
aliDnsRetry.sleep = async () => {};
const nodesRoute = await import('../app/api/admin/nodes/route.ts');
const accountsRoute = await import('../app/api/admin/aliyun-accounts/route.ts');
const domainsRoute = await import('../app/api/admin/domains/route.ts');
const settingsRoute = await import('../app/api/admin/settings/route.ts');
const sharesRoute = await import('../app/api/admin/node-shares/route.ts');
const notificationsRoute = await import('../app/api/admin/notifications/route.ts');
const reportRoute = await import('../app/api/v1/report/route.ts');

const url = 'https://panel.test/api/x';
const MIN = 60_000;
const TOKEN = '123456789:AAabcdefghijklmnopqrstuvwxyz0123456';
const json = async (response) => ({ status: response.status, body: await response.json() });
const at = (base, minutes) => new Date(base.getTime() + minutes * MIN);
const setNode = (id, fields) => database.query(`UPDATE nodes SET ${Object.keys(fields).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
const nodeEvents = (id, kind) => database.query('SELECT message, level FROM events WHERE node_id = ? AND kind = ? ORDER BY id', [id, kind]);
const offlineSince = async (id) => (await database.query('SELECT offline_since FROM nodes WHERE id = ?', [id]))[0].offline_since;

async function createNode(name, body = {}) {
  const created = await json(await nodesRoute.POST(api(url, 'POST', {
    name, rootPassword: 'test-password-123',
    nyanpass: [{ name: `in-${name}`, command: 'bash <(curl -fLSs https://dl.nyafw.com/download/nyanpass-install.sh) rel_nodeclient "-t aaaaaaaa-1111 -u https://ny.example.test"' }], ...body,
  }, adminCookie)));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.node.id;
}
const report = (token, ip) => reportRoute.POST(new Request('https://panel.test/api/v1/report', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Secret-Token': token }, body: JSON.stringify({ ip, type: 'A' }) }));

test('a machine goes offline after ten minutes without contact and comes back with one event each', async () => {
  const id = await createNode('presence-1');
  const start = new Date('2026-12-01T00:00:00Z');
  await setNode(id, { nyanpass_status: 'ready', last_seen_at: start, last_task_poll_at: start });
  const suspects = new Map();
  for (const minute of [1, 7.9, 8, 9, 9.9]) await sweepNodePresence(db, suspects, at(start, minute));
  assert.equal(await offlineSince(id), null, 'not offline before ten minutes');
  await sweepNodePresence(db, suspects, at(start, 10));
  assert.equal((await offlineSince(id)).getTime(), start.getTime(), 'offlineSince is the last contact');
  await sweepNodePresence(db, suspects, at(start, 30));
  // 另一个面板进程同时在运行，也不会重复记录。
  const other = new Map([[id, start.getTime()]]);
  await sweepNodePresence(db, other, at(start, 31));
  const offline = await nodeEvents(id, 'node_offline');
  assert.equal(offline.length, 1);
  assert.equal(offline[0].level, 'error');
  assert.match(offline[0].message, /超过 10 分钟没有联系面板/);
  const [row] = (await listNodes(db, { id: 'x', username: 'admin', role: 'admin' })).filter((node) => node.id === id);
  assert.equal(row.offlineSince, start.toISOString());

  await setNode(id, { last_task_poll_at: at(start, 85) });
  await sweepNodePresence(db, suspects, at(start, 85));
  await sweepNodePresence(db, suspects, at(start, 86));
  assert.equal(await offlineSince(id), null);
  assert.deepEqual((await nodeEvents(id, 'node_online')).map((event) => event.message), ['机器恢复在线，失联约 1 小时 25 分钟']);
});

test('restarting the panel, installing, old probes and unused nodes do not raise false alarms', async () => {
  const start = new Date('2026-12-02T00:00:00Z');
  const now = at(start, 60);
  const [restarted, legacy, busy, provisioning, unused] = [await createNode('p-restart'), await createNode('p-legacy'), await createNode('p-busy'), await createNode('p-prov'), await createNode('p-unused')];
  await setNode(restarted, { nyanpass_status: 'ready', last_task_poll_at: start, last_seen_at: start });
  await setNode(legacy, { nyanpass_status: 'ready', last_seen_at: at(now, -12) });
  await setNode(busy, { nyanpass_status: 'ready', last_task_poll_at: start });
  await setNode(provisioning, { nyanpass_status: 'provisioning', provision_lease_expires_at: at(now, 2), last_task_poll_at: start });
  const [instance] = await database.query('SELECT id FROM nyanpass_instances WHERE node_id = ?', [busy]);
  await database.query("INSERT INTO agent_tasks (id, node_id, instance_id, revision, status, lease_expires_at, created_at, updated_at) VALUES ('task-busy', ?, ?, 1, 'running', ?, ?, ?)", [busy, instance.id, at(now, 15), now, now]);

  // 面板停了一小时刚启动：先观察两分钟，期间探针恢复联系就不算离线。
  const suspects = new Map();
  await sweepNodePresence(db, suspects, now);
  await sweepNodePresence(db, suspects, at(now, 1.5));
  assert.equal(await offlineSince(restarted), null);
  await setNode(restarted, { last_task_poll_at: at(now, 1.6) });
  await setNode(provisioning, { provision_lease_expires_at: at(now, 4) });
  await sweepNodePresence(db, suspects, at(now, 2.5));
  for (const id of [restarted, legacy, busy, provisioning, unused]) assert.equal(await offlineSince(id), null, id);

  // 只有地址上报的旧探针按 30 分钟判定。
  await sweepNodePresence(db, suspects, at(now, 16));
  await sweepNodePresence(db, suspects, at(now, 18));
  assert.ok(await offlineSince(legacy));
  assert.match((await nodeEvents(legacy, 'node_offline'))[0].message, /超过 30 分钟/);
  assert.equal(await offlineSince(unused), null, 'never contacted');
  await database.query("DELETE FROM agent_tasks WHERE id = 'task-busy'");
  await database.query('UPDATE nodes SET last_seen_at = NULL, last_task_poll_at = NULL, offline_since = NULL');
});

test('Telegram settings are admin only, verified by a test message, encrypted and never echoed', async () => {
  const put = (body, cookie = adminCookie) => notificationsRoute.PUT(api(url, 'PUT', body, cookie));
  await settingsRoute.PATCH(api(url, 'PATCH', { multiUserEnabled: true }, adminCookie));
  await createUser('tenant', 'tenant-password-123');
  const tenant = await sessionFor('tenant');
  assert.equal((await notificationsRoute.GET(api(url, 'GET', undefined, tenant))).status, 403);
  assert.equal((await put({ botToken: TOKEN, chatId: '42' }, tenant)).status, 403);
  assert.equal((await notificationsRoute.DELETE(api(url, 'DELETE', undefined, tenant))).status, 403);

  assert.equal((await put({ botToken: '', chatId: '42' })).status, 400);
  assert.equal((await put({ botToken: 'nope', chatId: '42' })).status, 400);
  assert.equal((await put({ botToken: TOKEN, chatId: 'my chat' })).status, 400);
  assert.equal(telegram.calls, 0);

  // 测试消息发不出去就不保存，错误信息不带 Token。
  const failures = [
    [() => Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 }), /Token 无效/],
    [() => Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 }), /找不到这个聊天/],
    [() => { throw new TypeError(`fetch failed https://api.telegram.org/bot${TOKEN}/`, { cause: { code: 'ECONNREFUSED' } }); }, /无法连接 Telegram（ECONNREFUSED）/],
    [() => { throw Object.assign(new Error(TOKEN), { name: 'TimeoutError' }); }, /超时/],
    [() => new Response('<html>', { status: 200 }), /无效响应/],
  ];
  for (const [reply, expected] of failures) {
    telegram.reply = reply;
    const failed = await json(await put({ botToken: TOKEN, chatId: '42' }));
    assert.equal(failed.status, 400);
    assert.match(failed.body.error, expected);
    assert.doesNotMatch(failed.body.error, /AAabc/);
  }
  telegram.reply = null;
  assert.equal((await database.query("SELECT COUNT(*) AS n FROM settings WHERE `key` LIKE 'telegram%'"))[0].n, 0);

  const saved = await json(await put({ botToken: TOKEN, chatId: '42' }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.telegram, { configured: true, botToken: '123456789:****3456', chatId: '42', error: null, errorAt: null });
  assert.equal(telegram.sent.at(-1).path, `/bot${TOKEN}/sendMessage`);
  assert.equal(telegram.sent.at(-1).chat_id, '42');
  const stored = JSON.stringify(await database.query('SELECT * FROM settings'));
  assert.doesNotMatch(stored, /AAabc/);

  // Token 留空沿用已保存的。
  const moved = await json(await put({ botToken: '', chatId: '-10012345' }));
  assert.equal(moved.body.telegram.chatId, '-10012345');
  assert.equal(telegram.sent.at(-1).path, `/bot${TOKEN}/sendMessage`);
});

test('the monitor sends new events once, merges them, and retries after a failure', async () => {
  const account = await json(await accountsRoute.POST(api(url, 'POST', { name: 'key', accessKeyId: 'ADMINKEY0001', accessKeySecret: 'ADMINKEY0001-secret' }, adminCookie)));
  assert.equal((await domainsRoute.POST(api(url, 'POST', { name: 'admin.example', accountId: account.body.account.id }, adminCookie))).status, 201);
  const id = await createNode('aws-jp', { domainName: 'admin.example', recordV4: 'jp1' });
  const token = 'pd_presence_token';
  await setNode(id, { token_hash: createHash('sha256').update(token).digest('hex'), nyanpass_status: 'ready' });
  telegram.sent.length = 0;
  const tick = createMonitor();
  let clock = new Date();
  const next = async (seconds = 15) => { clock = new Date(clock.getTime() + seconds * 1000); await tick(clock); };
  await next(); await next();
  assert.equal(telegram.sent.length, 0, 'history before enabling and routine events are not sent');

  // 首次上报不算换 IP；换 IP 发一条通知；普通同步不通知。
  assert.equal((await report(token, '198.51.100.1')).status, 200);
  await next(); await next();
  assert.equal(telegram.sent.length, 0);
  assert.equal((await report(token, '198.51.100.2')).status, 200);
  await next(); await next(); await next();
  assert.deepEqual(telegram.sent.map((message) => message.text), ['🔄 aws-jp\nIPv4 已变化：198.51.100.1 → 198.51.100.2']);

  // 换 IP 时解析失败，下一轮修复成功：失败与恢复都会通知，同时发生的合并成一条。
  dns.fail = true;
  assert.equal((await report(token, '198.51.100.3')).status, 502);
  await next(); await next();
  dns.fail = false;
  assert.equal((await report(token, '198.51.100.3')).status, 200);
  assert.equal((await report(token, '198.51.100.3')).status, 200);
  await next(); await next(); await next();
  assert.equal(telegram.sent.length, 3);
  assert.match(telegram.sent[1].text, /^🔄 aws-jp\nIPv4 已变化：198\.51\.100\.2 → 198\.51\.100\.3\n\n⚠️ aws-jp\nA 记录 jp1\.admin\.example 同步失败：/);
  assert.equal(telegram.sent[2].text, '✅ aws-jp\nA 记录 jp1 已重新校准');
  assert.equal(telegram.sent[2].link_preview_options.is_disabled, true);

  // 发送失败：留在原处重试，状态页显示原因；修好后只补发一次。
  await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'node_offline', '机器离线', ?)", [id, clock]);
  telegram.reply = () => Response.json({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 120 } }, { status: 429 });
  telegram.calls = 0;
  await next(); await next();
  assert.equal(telegram.calls, 1);
  const status = await json(await notificationsRoute.GET(api(url, 'GET', undefined, adminCookie)));
  assert.match(status.body.telegram.error, /限制了发送频率/);
  assert.ok(status.body.telegram.errorAt);
  telegram.reply = null;
  await next(); await next();
  assert.equal(telegram.calls, 1, 'waits for retry_after');
  await next(120);
  assert.equal(telegram.sent.length, 4);
  assert.equal(telegram.sent[3].text, '🔴 aws-jp\n机器离线');
  assert.equal((await json(await notificationsRoute.GET(api(url, 'GET', undefined, adminCookie)))).body.telegram.error, null);

  // 两个进程同时发送也只有一条；大量事件分批发送，不丢不重。
  await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'node_offline', '并发', ?)", [id, clock]);
  const upto = await latestEventId(db);
  await Promise.all([dispatchNotifications(db, upto, clock), dispatchNotifications(db, upto, clock)]);
  assert.equal(telegram.sent.filter((message) => message.text.includes('并发')).length, 1);
  for (let index = 0; index < 45; index += 1) await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'dns_failed', ?, ?)", [id, `批量${index}号${'长'.repeat(500)}`, clock]);
  telegram.sent.length = 0;
  for (let index = 0; index < 12; index += 1) await next();
  assert.ok(telegram.sent.every((message) => message.text.length <= 4096));
  assert.deepEqual(telegram.sent.flatMap((message) => [...message.text.matchAll(/批量(\d+)号/g)].map((match) => Number(match[1]))), Array.from({ length: 45 }, (_, index) => index));

  // 发送途中换了配置：等旧的发送结束再保存，旧配置的错误不会留在新配置上。
  let release;
  const entered = new Promise((resolve) => {
    telegram.reply = () => { resolve(); return new Promise((done) => { release = () => done(Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 })); }); };
  });
  await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'node_offline', '换配置', ?)", [id, clock]);
  const sending = dispatchNotifications(db, await latestEventId(db), clock);
  await entered;
  telegram.reply = null;
  const saving = notificationsRoute.PUT(api(url, 'PUT', { botToken: '', chatId: '77' }, adminCookie));
  setTimeout(release, 300);
  assert.equal((await sending).status, 'failed');
  const changed = await json(await saving);
  assert.deepEqual([changed.body.telegram.chatId, changed.body.telegram.error], ['77', null]);
  telegram.sent.length = 0;
  await next(); await next();
  assert.deepEqual(telegram.sent.map((message) => [message.chat_id, message.text]), [['77', '🔴 aws-jp\n换配置']], 'the pending event goes out with the new settings');

  // 一天以前的事件不补发；关闭后不再发送，也不留下 Token。
  await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'node_offline', '太旧', ?)", [id, new Date(clock.getTime() - 25 * 60 * MIN)]);
  telegram.sent.length = 0;
  await next(); await next();
  assert.equal(telegram.sent.length, 0);
  assert.equal((await notificationsRoute.DELETE(api(url, 'DELETE', undefined, adminCookie))).status, 200);
  assert.equal((await database.query("SELECT COUNT(*) AS n FROM settings WHERE `key` IN ('telegram_config', 'notify_cursor', 'notify_error')"))[0].n, 0);
  await database.query("INSERT INTO events (node_id, level, kind, message, created_at) VALUES (?, 'error', 'node_offline', '已关闭', ?)", [id, clock]);
  await next(); await next();
  assert.equal(telegram.sent.length, 0);

  // 恢复事件带有域名，被分享的用户同样看不到。
  const [tenantRow] = await database.query("SELECT id FROM users WHERE username = 'tenant'");
  assert.equal((await sharesRoute.POST(api(url, 'POST', { nodeId: id, userId: tenantRow.id }, adminCookie))).status, 201);
  const seen = await listEvents(db, { id: tenantRow.id, username: 'tenant', role: 'user' });
  assert.ok(seen.some((event) => event.kind === 'ip_changed'));
  assert.ok(!seen.some((event) => event.kind === 'dns_recovered' || event.kind === 'dns_failed' && event.message.includes('jp1')));
});

test('repeated reports of the same address never count as an IP change, with or without a main record', async () => {
  const reports = async (token) => { for (let index = 0; index < 3; index += 1) assert.equal((await report(token, '198.51.100.60')).status, 200); };
  const variants = {
    'extra-only': { extraDns: [{ domainName: 'admin.example', recordV4: 'extra-only' }] },
    'main-and-extra': { domainName: 'admin.example', recordV4: 'main60', extraDns: [{ domainName: 'admin.example', recordV4: 'extra60' }] },
    unbound: {},
  };
  for (const [name, body] of Object.entries(variants)) {
    const id = await createNode(name, body);
    const token = `pd_same_${name}`;
    await setNode(id, { token_hash: createHash('sha256').update(token).digest('hex'), nyanpass_status: 'ready' });
    await reports(token);
    assert.equal((await nodeEvents(id, 'ip_changed')).length, 0, name);
    assert.equal((await report(token, '198.51.100.61')).status, 200);
    assert.equal((await report(token, '198.51.100.61')).status, 200);
    assert.deepEqual((await nodeEvents(id, 'ip_changed')).map((event) => event.message), ['IPv4 已变化：198.51.100.60 → 198.51.100.61'], name);
  }
});

test('install heartbeats count as contact after the install ends, so a failed reinstall is not flagged early', async () => {
  const start = new Date('2026-12-04T00:00:00Z');
  const id = await createNode('reinstall');
  // 旧机器 00:00 最后一次联系后被回收；新机器 00:30 开始重装，00:33 最后一次心跳后失败。
  await setNode(id, { nyanpass_status: 'provisioning', last_task_poll_at: start, last_seen_at: start, offline_since: start, provision_lease_expires_at: at(start, 32) });
  const suspects = new Map();
  await sweepNodePresence(db, suspects, at(start, 30));
  assert.equal(await offlineSince(id), null, 'an install heartbeat brings the machine back');
  await setNode(id, { nyanpass_status: 'failed', provision_lease_expires_at: at(start, 35) });
  for (let minute = 35; minute < 43; minute += 1) await sweepNodePresence(db, suspects, at(start, minute));
  assert.equal(await offlineSince(id), null, 'less than ten minutes after the last heartbeat');
  await sweepNodePresence(db, suspects, at(start, 43));
  assert.equal((await offlineSince(id)).getTime(), at(start, 33).getTime());
  assert.equal((await nodeEvents(id, 'node_offline')).length, 1);
});

test('a gap between checks starts the observation over, and an install timeout is noticed without opening the panel', async () => {
  const id = await createNode('gap');
  const start = new Date('2026-12-03T00:00:00Z');
  await setNode(id, { nyanpass_status: 'ready', last_task_poll_at: start });
  const tick = createMonitor();
  await tick(at(start, 30));
  // 检查中断了 20 分钟（例如数据库故障）：不能凭中断前的观察直接判离线。
  await tick(at(start, 50));
  assert.equal(await offlineSince(id), null);
  for (const minute of [50.5, 51, 51.5, 52]) await tick(at(start, minute));
  assert.ok(await offlineSince(id));

  await setNode(id, { nyanpass_status: 'provisioning', provision_attempt_id: '11111111-2222-4333-8444-555555555555', provision_lease_expires_at: at(start, 52.2) });
  await tick(at(start, 52.5));
  assert.equal((await nodeEvents(id, 'nyanpass_bootstrap_uncertain')).length, 1);
});
