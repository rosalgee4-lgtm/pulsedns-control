import { getDb } from '@/db';
import { type AliDnsCredentials, domainCredentials } from '@/lib/aliyun-accounts';
import { signAliyunRpcRequest } from '@/lib/aliyun-signature';

type DnsType = 'A' | 'AAAA';
type AliDnsResponse = {
  Code?: string;
  Message?: string;
  RequestId?: string;
  DomainRecords?: {
    Record?: Array<{
      RecordId: string;
      RR: string;
      Type: string;
      Value: string;
      Line?: string;
      Status?: string;
    }>;
  };
};

const HOST = 'alidns.aliyuncs.com';
const VERSION = '2015-01-09';

// enable：记录在阿里云上处于暂停状态时一并恢复解析（重新分配共享解析时使用）。
export async function syncAliDnsRecord(domainName: string, rr: string, type: DnsType, value: string, options: { enable?: boolean } = {}) {
  // 按主域名绑定的阿里云账号取 Key。
  let credentials: AliDnsCredentials;
  try {
    credentials = await domainCredentials(await getDb(), domainName);
  } catch (error) {
    return { ok: false, error: (error instanceof Error ? error.message : '读取阿里云账号失败').slice(0, 180) } as const;
  }

  try {
    const listed = await callAliDns(credentials, 'DescribeDomainRecords', {
      DomainName: domainName,
      RRKeyWord: rr,
      TypeKeyWord: type,
      SearchMode: 'COMBINATION',
      Line: 'default',
      PageNumber: '1',
      PageSize: '500',
    });
    const matching = (listed.DomainRecords?.Record ?? []).filter((record) =>
      record.RR.toLowerCase() === rr.toLowerCase()
      && record.Type.toUpperCase() === type
      && (!record.Line || record.Line === 'default'),
    );

    if (matching.length > 1) {
      return { ok: false, error: `发现多条 ${rr} ${type} 默认线路记录，请先在阿里云控制台去重` } as const;
    }

    if (!matching.length) {
      await callAliDns(credentials, 'AddDomainRecord', {
        DomainName: domainName,
        RR: rr,
        Type: type,
        Value: value,
        TTL: '600',
        Line: 'default',
      });
      return { ok: true, created: true } as const;
    }

    const current = matching[0];
    const paused = (current.Status ?? '').toUpperCase() === 'DISABLE';
    const resuming = options.enable && paused;
    if (current.Value !== value) {
      await callAliDns(credentials, 'UpdateDomainRecord', {
        RecordId: current.RecordId,
        RR: rr,
        Type: type,
        Value: value,
        TTL: '600',
        Line: 'default',
      });
    }
    // 先改地址再恢复解析，避免恢复后短暂指向旧机器。
    if (resuming) await callAliDns(credentials, 'SetDomainRecordStatus', { RecordId: current.RecordId, Status: 'Enable' });
    return current.Value === value && !resuming ? { ok: true, unchanged: true } as const : { ok: true, updated: true } as const;
  } catch (error) {
    return { ok: false, error: formatAliDnsError(error) } as const;
  }
}

// 在阿里云上暂停一条解析（不删除）。记录不存在时视为成功。
// onlyValue：只暂停仍指向这个地址的记录（面板没有在同步、可能已被手动改到别处时使用）。
export async function pauseAliDnsRecord(domainName: string, rr: string, type: DnsType, options: { onlyValue?: string } = {}) {
  try {
    const credentials = await domainCredentials(await getDb(), domainName);
    const listed = await callAliDns(credentials, 'DescribeDomainRecords', {
      DomainName: domainName,
      RRKeyWord: rr,
      TypeKeyWord: type,
      SearchMode: 'COMBINATION',
      PageNumber: '1',
      PageSize: '500',
    });
    const matching = (listed.DomainRecords?.Record ?? []).filter((record) =>
      record.RR.toLowerCase() === rr.toLowerCase() && record.Type.toUpperCase() === type);
    let paused = 0;
    for (const record of matching) {
      if ((record.Status ?? '').toUpperCase() === 'DISABLE') continue;
      if (options.onlyValue !== undefined && record.Value !== options.onlyValue) continue;
      await callAliDns(credentials, 'SetDomainRecordStatus', { RecordId: record.RecordId, Status: 'Disable' });
      paused += 1;
    }
    return { ok: true, paused } as const;
  } catch (error) {
    return { ok: false, error: formatAliDnsError(error) } as const;
  }
}

// 阿里云接口返回的业务错误（带 Code）或非 2xx 响应。
class AliDnsApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'AliDnsApiError';
    this.code = code;
    this.status = status;
  }
}

const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

// 重试参数；测试可以替换 sleep 以免真实等待。
export const aliDnsRetry = {
  maxAttempts: 3,
  timeoutMs: 8_000,
  backoffMs: [500, 1500],
  jitterMs: 400,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

function causeCode(error: unknown) {
  const cause = (error as { cause?: unknown } | null)?.cause as { code?: unknown; errno?: unknown } | null | undefined;
  const code = cause?.code ?? cause?.errno;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : '';
}

// 把笼统的 fetch failed 补上底层原因（如 ECONNRESET）。只取错误码和错误名，
// 不拼入 URL、查询参数、签名或 AccessKey。
export function formatAliDnsError(error: unknown) {
  if (!(error instanceof Error)) return '阿里云 DNS 请求失败';
  if (error instanceof AliDnsApiError) return error.message.slice(0, 180);
  if (error.name === 'TimeoutError') return '阿里云 DNS 请求超时 (TimeoutError)';
  if (error.name === 'AbortError') return '阿里云 DNS 请求被中断 (AbortError)';
  // 只接受形如 ECONNRESET / UND_ERR_SOCKET / -54 的错误码，其他内容一律不带出。
  const rawCode = causeCode(error);
  const code = /^(?:[A-Z][A-Z0-9_]{1,39}|-?\d{1,6})$/.test(rawCode) ? rawCode : '';
  const message = error.message || '阿里云 DNS 请求失败';
  return (code && !message.includes(code) ? `${message} (${code})` : message).slice(0, 180);
}

// 只有限流、网关类状态码和网络瞬断/超时才重试；鉴权、权限、签名、参数和业务冲突立即失败。
export function isRetryableAliDnsFailure(error: unknown) {
  if (error instanceof AliDnsApiError) {
    // 鉴权、权限、参数和冲突类错误都是 4xx（非 429）；5xx 即使带 Code（如 InternalError）也是瞬态。
    return error.code.startsWith('Throttling') || RETRYABLE_HTTP_STATUS.has(error.status);
  }
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  if (RETRYABLE_NETWORK_CODES.has(causeCode(error))) return true;
  return error instanceof TypeError && error.message === 'fetch failed';
}

async function callAliDns(credentials: AliDnsCredentials, action: string, parameters: Record<string, string>) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await callAliDnsOnce(credentials, action, parameters);
    } catch (error) {
      if (attempt >= aliDnsRetry.maxAttempts || !isRetryableAliDnsFailure(error)) throw error;
      const base = aliDnsRetry.backoffMs[Math.min(attempt, aliDnsRetry.backoffMs.length) - 1] ?? 0;
      await aliDnsRetry.sleep(base + Math.floor(Math.random() * (aliDnsRetry.jitterMs + 1)));
    }
  }
}

// 每次尝试都重新生成时间和 nonce 并重新签名：阿里云拒绝重复使用的 nonce（SignatureNonceUsed）。
async function callAliDnsOnce(credentials: AliDnsCredentials, action: string, parameters: Record<string, string>) {
  const { accessKeyId, accessKeySecret } = credentials;

  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const nonce = crypto.randomUUID();
  const signed = await signAliyunRpcRequest({
    accessKeyId,
    accessKeySecret,
    action,
    version: VERSION,
    host: HOST,
    date,
    nonce,
    parameters,
  });

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: signed.authorization,
    'x-acs-action': action,
    'x-acs-content-sha256': signed.bodyHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': VERSION,
  };

  const response = await fetch(`https://${HOST}/?${signed.canonicalQuery}`, {
    method: 'POST',
    headers,
    body: '',
    signal: AbortSignal.timeout(aliDnsRetry.timeoutMs),
  });
  // 读取响应体时的超时或断连要原样抛出（交给重试），只有 JSON 解析失败才当作无效响应。
  const body = await response.text();
  let result: AliDnsResponse | null = null;
  try {
    result = body ? JSON.parse(body) as AliDnsResponse : null;
  } catch {
    result = null;
  }
  if (!response.ok || !result || result.Code) {
    const detail = [result?.Code, result?.Message].filter(Boolean).join(': ');
    throw new AliDnsApiError(detail || `阿里云 DNS 返回 HTTP ${response.status}`, result?.Code ?? '', response.status);
  }
  return result;
}

// 保存账号时检查 Key 是否真实有效：签名或 Key 错误会被拒绝；Key 有效但 RAM 权限
// 只限定到部分域名时，列出域名可能被拒，这种情况仍视为 Key 有效。
export async function verifyAliyunKey(credentials: AliDnsCredentials) {
  try {
    await callAliDns(credentials, 'DescribeDomains', { PageNumber: '1', PageSize: '1' });
    return { ok: true } as const;
  } catch (error) {
    const message = formatAliDnsError(error);
    if (/^(Forbidden|NoPermission)/.test(message)) return { ok: true } as const;
    return { ok: false, error: `阿里云 Key 校验失败：${message.slice(0, 160)}` } as const;
  }
}

// 保存主域名时检查这个 Key 能否读取该域名的解析记录（与自动同步使用同一接口）。
export async function verifyAliDnsDomain(credentials: AliDnsCredentials, domainName: string) {
  try {
    await callAliDns(credentials, 'DescribeDomainRecords', { DomainName: domainName, PageNumber: '1', PageSize: '1' });
    return { ok: true } as const;
  } catch (error) {
    const message = formatAliDnsError(error);
    return { ok: false, error: `该阿里云账号无法管理 ${domainName}：${message.slice(0, 160)}` } as const;
  }
}
