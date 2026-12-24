import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const scripts = Object.fromEntries(['install.sh', 'monitor.sh'].map((name) => [name, readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8')]));
const fn = (source, name) => {
  const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm'));
  assert.ok(match, `missing ${name}()`);
  return match[0];
};
const FALLBACK = 'https://dl.nyafw.com/download/zf-pinned/rel_nodeclient_linux_amd64-pinned.zip';
const LATEST = 'zf-nc20261217/rel_nodeclient_linux_amd64-28a531cb-09de-48f4-bd3e-a973daa23559.zip';

// 模拟 curl 与 unzip：listing 为 txt 的内容，broken 里的地址下载失败，corrupt 里的压缩包无效。
function download(script, { listing = LATEST, broken = '', corrupt = '', arch = 'amd64' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nyp-latest-'));
  const write = (name, body) => writeFileSync(join(root, name), body, { mode: 0o755 });
  write('curl', `#!/bin/bash
out=""; url=""
while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2 ;; https://*) url="$1"; shift ;; *) shift ;; esac; done
printf '%s\\n' "$url" >> "$ROOT/urls"
[[ -n "$BROKEN" && "$url" == *$BROKEN* ]] && exit 22
if [[ -n "$out" ]]; then printf '%s' "$url" > "$out"; else printf '%b' "$LISTING"; fi
`);
  write('unzip', `#!/bin/bash
if [[ "$1" == -Z1 ]]; then [[ -n "$CORRUPT" && "$(cat "$2")" == *$CORRUPT* ]] && { echo other; exit 0; }; echo rel_nodeclient; exit 0; fi
cp "$2" "$4/rel_nodeclient"
`);
  mkdirSync(join(root, 'x'));
  const source = scripts[script];
  const result = spawnSync('/bin/bash', ['-c', [
    'set -euo pipefail', 'log() { printf "%s\\n" "$*" >> "$ROOT/log"; }',
    `NYANPASS_ARCH=${arch}; NYANPASS_DOWNLOAD_ERROR=""; NYANPASS_BINARY_URL="${FALLBACK}"`,
    fn(source, 'verify_nyanpass_archive'), fn(source, 'latest_nyanpass_binary_url'), fn(source, 'download_nyanpass_binary'),
    'if download_nyanpass_binary "$ROOT/a.zip" "$ROOT/x"; then cat "$ROOT/x/rel_nodeclient"; else printf "FAILED %s" "$NYANPASS_DOWNLOAD_ERROR"; fi',
  ].join('\n')], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}`, ROOT: root, LISTING: listing, BROKEN: broken, CORRUPT: corrupt } });
  const urls = readFileSync(join(root, 'urls'), 'utf8').trim().split('\n');
  rmSync(root, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  return { installed: result.stdout, urls };
}

for (const script of Object.keys(scripts)) {
  test(`${script} installs the latest official Nyanpass release and falls back to the recorded one`, () => {
    const latest = `https://dl.nyafw.com/download/${LATEST}`;
    assert.deepEqual(download(script), { installed: latest, urls: ['https://dl.nyafw.com/download/rel_nodeclient_linux_amd64.txt', latest] });
    assert.equal(download(script, { listing: `${LATEST}\\r\\n` }).installed, latest, 'line endings are tolerated');
    // 最新版查询失败、下载失败、压缩包无效：都退回备用版本。
    assert.equal(download(script, { broken: '.txt' }).installed, FALLBACK);
    assert.equal(download(script, { broken: 'zf-nc20261217' }).installed, FALLBACK);
    assert.equal(download(script, { corrupt: 'zf-nc20261217' }).installed, FALLBACK);
    assert.equal(download(script, { broken: '.zip' }).installed, 'FAILED installer_download');
    assert.equal(download(script, { corrupt: '.zip' }).installed, 'FAILED installer_invalid');
    // 不认识的内容不会拿去下载。
    for (const listing of ['', '<html>', 'https://evil.example/rel_nodeclient_linux_amd64.zip', '../rel_nodeclient_linux_amd64.zip', 'a/../rel_nodeclient_linux_amd64.zip', 'x/rel_nodeclient_linux_amd64v3-1.zip', 'x/rel_backend_linux_amd64-1.zip', `${LATEST}\\n${LATEST}`, 'x/rel_nodeclient_linux_amd64-1.zip?x=1']) {
      const result = download(script, { listing });
      assert.equal(result.installed, FALLBACK, listing);
      assert.equal(result.urls.length, 2, listing);
    }
  });
}

function serviceStates(services, { failing = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nyp-state-'));
  for (const name of Object.keys(services)) {
    mkdirSync(join(root, 'opt', name), { recursive: true });
    writeFileSync(join(root, 'opt', name, 'rel_nodeclient'), '');
    writeFileSync(join(root, `${name}.state`), services[name]);
  }
  mkdirSync(join(root, 'opt', 'unrelated'), { recursive: true });
  writeFileSync(join(root, 'uptime'), '1000.50 900.00\n');
  writeFileSync(join(root, 'systemctl'), `#!/bin/bash\n${failing ? 'exit 1' : 'cat "$ROOT/${2%.service}.state"'}\n`);
  chmodSync(join(root, 'systemctl'), 0o755);
  const source = scripts['monitor.sh'];
  const states = fn(source, 'nyanpass_service_states').replaceAll('/proc/uptime', join(root, 'uptime')).replaceAll('/opt/', `${root}/opt/`);
  const result = spawnSync('/bin/bash', ['-c', ['set -euo pipefail', fn(source, 'valid_nyanpass_service_name'), states, 'nyanpass_service_states'].join('\n')], { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}`, ROOT: root } });
  rmSync(root, { recursive: true, force: true });
  return result;
}

test('the probe reports whether each Nyanpass service is running', () => {
  const active = (seconds) => `ActiveState=active\nActiveEnterTimestampMonotonic=${Math.round((1000.5 - seconds) * 1e6)}\n`;
  const result = serviceStates({
    awsin: active(500), awsout: 'ActiveState=failed\nActiveEnterTimestampMonotonic=1\n', 'crash.loop': 'ActiveState=activating\nActiveEnterTimestampMonotonic=5\n', fresh: active(5), 'bad name': active(500),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'v1;awsin=running;awsout=stopped;crash.loop=stopped;fresh=starting');
  assert.equal(serviceStates({}).stdout, 'v1');
  // systemd 查询失败时不上报，避免把全部实例误判为停止。
  const failed = serviceStates({ awsin: active(500) }, { failing: true });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, '');
  const poll = fn(scripts['monitor.sh'], 'poll_nyanpass_job');
  assert.match(poll, /services=\$\(nyanpass_service_states 2>\/dev\/null\) \|\| services=""/);
  assert.match(poll, /\$\{services:\+-H "X-Nyanpass-Services: \$services"\}/);
  // 请求头作为两个完整参数传给 curl；没有状态时不带请求头。
  const args = spawnSync('/bin/bash', ['-c', 'set -u; services="v1;a=running"; printf "[%s]" x ${services:+-H "X-Nyanpass-Services: $services"}; services=""; printf "[%s]" y ${services:+-H "X: $services"}'], { encoding: 'utf8' });
  assert.equal(args.stdout, '[x][-H][X-Nyanpass-Services: v1;a=running][y]');
});
