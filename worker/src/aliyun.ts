/**
 * Alibaba Cloud calls: CDT traffic, ECS status/power and billing.
 *
 * RPC-style OpenAPI requests signed with signature V1 (HMAC-SHA1) through WebCrypto.
 * Parameters travel in a form-encoded POST body, so neither the AccessKeyId nor the signature
 * ever appears in a URL. Errors are reduced to API error codes, never server messages or
 * exception text.
 */
import type { Account, Instance } from './config.ts';
import { ApiError } from './errors.ts';

export const GIB = 1024 ** 3;
export const POWER_ACTIONS = ['StartInstance', 'StopInstance', 'RebootInstance'] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];
const TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 1_000;
const HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
  Accept: 'application/json',
  'User-Agent': 'cdt-monitor-worker/2.0.0',
};

type Json = Record<string, unknown>;
type Params = Record<string, string | number>;

function safeCode(value: unknown): string {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
}

// ---------------------------------------------------------------- signature V1

/** RFC 3986 encoding as Alibaba Cloud requires: space -> %20, * -> %2A, ~ kept, UTF-8. */
export function percentEncode(value: unknown): string {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Sort by key in code-unit order, like Python's sorted() on ASCII keys. */
export function canonicalize(params: Record<string, string>): string {
  return Object.keys(params)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&');
}

export async function sign(params: Record<string, string>, secret: string, method = 'POST'): Promise<string> {
  const stringToSign = `${method}&${percentEncode('/')}&${percentEncode(canonicalize(params))}`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(`${secret}&`), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(stringToSign)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function timestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Business params + common params + Signature. Like the SDK, RegionId defaults to region. */
export async function signedParams(
  account: Pick<Account, 'accessKeyId' | 'accessKeySecret'>, version: string, action: string,
  params: Params | undefined, region: string, options: { timestamp?: string; nonce?: string } = {},
): Promise<Record<string, string>> {
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(params ?? {})) query[k] = String(v);
  query.RegionId ??= region;
  Object.assign(query, {
    Format: 'JSON',
    Version: version,
    Action: action,
    AccessKeyId: account.accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: options.nonce ?? crypto.randomUUID().replaceAll('-', ''),
    Timestamp: options.timestamp ?? timestamp(),
  });
  query.Signature = await sign(query, account.accessKeySecret);
  return query;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface ApiOptions {
  region: string;
  readonly?: boolean;
  fetch?: typeof fetch;
  retryDelayMs?: number;
}

/**
 * Signed POST to an Alibaba Cloud RPC API.
 *
 * Read-only calls are retried once on network or HTTP errors; power calls are never retried.
 * A 2xx answer with "Success": false is a business error and is not retried.
 */
export async function api(account: Account, domain: string, version: string, action: string,
                          params: Params | undefined, options: ApiOptions): Promise<Json> {
  const attempts = options.readonly === false ? 1 : 2;
  const doFetch = options.fetch ?? fetch;
  let code = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const body = canonicalize(await signedParams(account, version, action, params, options.region)); // fresh nonce
    let response: Response | undefined;
    try {
      response = await doFetch(`https://${domain}/`, {
        method: 'POST', body, headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      code = error instanceof Error && error.name ? error.name : 'NetworkError';
    }
    if (response) {
      let data: unknown = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      const obj = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Json) : null;
      if (response.status >= 200 && response.status < 300) {
        if (!obj) {
          code = 'InvalidResponse';
        } else if (obj.Success === false) {
          throw new ApiError(`${action}: ${safeCode(obj.Code || 'Unsuccessful')}`);
        } else {
          return obj;
        }
      } else {
        // Only the error code: Message may echo request details such as the string-to-sign.
        code = (obj?.Code ? String(obj.Code) : '') || `HTTP${response.status}`;
      }
    }
    if (attempt === attempts) break;
    await sleep(options.retryDelayMs ?? RETRY_DELAY_MS);
  }
  throw new ApiError(`${action}: ${safeCode(code)}`);
}

// ---------------------------------------------------------------- cloud facade

export interface EcsInstance {
  InstanceId?: string;
  Status?: string;
  Cpu?: number;
  Memory?: number;
  EipAddress?: { IpAddress?: string };
  PublicIpAddress?: { IpAddress?: string[] };
  [key: string]: unknown;
}

/** Everything the app needs from Alibaba Cloud; tests replace it with a fake. */
export interface Cloud {
  trafficByRegion(account: Account): Promise<Record<string, number>>;
  describeInstance(inst: Instance): Promise<EcsInstance | null>;
  power(inst: Instance, action: PowerAction): Promise<void>;
  billApi(account: Account, action: string, params?: Params): Promise<Json>;
  instanceBills(account: Account, cycle: string): Promise<Json[]>;
}

export function itemsOf(data: Json): Json[] {
  let items = data.Items;
  if (typeof items === 'object' && items !== null && !Array.isArray(items)) items = (items as Json).Item;
  if (!Array.isArray(items)) throw new ApiError('账单明细格式错误');
  return items as Json[];
}

export function trafficFor(inst: Instance, totals: Record<string, number>): number {
  if (!Object.hasOwn(totals, inst.region)) throw new ApiError('该地域暂无 CDT 明细，不能作为零流量执行开关机');
  return totals[inst.region]!;
}

export function createCloud(fetchImpl?: typeof fetch): Cloud {
  const call = (account: Account, domain: string, version: string, action: string,
                params: Params | undefined, region: string, readonly = true) =>
    api(account, domain, version, action, params, { region, readonly, fetch: fetchImpl });

  const billApi: Cloud['billApi'] = async (account, action, params) => {
    const data = await call(account, account.billEndpoint, '2017-12-14', action, params, account.billRegion);
    const payload = data.Data;
    if (data.Success !== true || typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new ApiError('账单接口未返回成功数据');
    }
    return payload as Json;
  };

  return {
    /** GiB of CDT internet traffic this month per business region, for one account. */
    async trafficByRegion(account) {
      const data = await call(account, 'cdt.aliyuncs.com', '2021-08-13', 'ListCdtInternetTraffic', undefined, 'cn-hangzhou');
      const items = data.TrafficDetails;
      if (!Array.isArray(items)) throw new ApiError('CDT 缺少有效流量明细');
      const totals: Record<string, number> = {};
      for (const item of items) {
        if (typeof item !== 'object' || item === null || !item.BusinessRegionId) throw new ApiError('CDT 明细缺少地域');
        const raw = item.Traffic;
        const value = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
        if (raw === '' || !Number.isFinite(value) || value < 0) throw new ApiError('CDT 流量数值异常');
        const region = String(item.BusinessRegionId);
        totals[region] = (totals[region] ?? 0) + value / GIB;
      }
      return totals;
    },

    async describeInstance(inst) {
      const params: Params = { RegionId: inst.region, InstanceIds: JSON.stringify([inst.instanceId]) };
      if (inst.resourceGroupId) params.ResourceGroupId = inst.resourceGroupId;
      const data = await call(inst.account, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', params, inst.region);
      const instances = data.Instances as Json | undefined;
      const items = typeof instances === 'object' && instances !== null ? instances.Instance : undefined;
      if (!Array.isArray(items)) throw new ApiError('ECS 状态响应不完整');
      return (items.find((i) => typeof i === 'object' && i !== null && i.InstanceId === inst.instanceId) ?? null) as EcsInstance | null;
    },

    async power(inst, action) {
      if (!POWER_ACTIONS.includes(action)) throw new Error('unsupported power action');
      const params: Params = { InstanceId: inst.instanceId };
      // Never force-stop, delete, or change the billing mode.
      if (action === 'StopInstance' || action === 'RebootInstance') params.ForceStop = 'false';
      await call(inst.account, 'ecs.aliyuncs.com', '2014-05-26', action, params, inst.region, false);
    },

    billApi,

    /** All ECS instance bill lines of the account for billing cycle YYYY-MM. */
    async instanceBills(account, cycle) {
      const result: Json[] = [];
      for (let page = 1; page <= 1000; page++) {
        const data = await billApi(account, 'QueryInstanceBill', {
          BillingCycle: cycle, ProductCode: 'ecs', PageNum: page, PageSize: 300, IsHideZeroCharge: 'false',
        });
        const items = itemsOf(data);
        result.push(...items);
        const count = Number(data.TotalCount);
        if (!Number.isInteger(count) || count < 0 || count > 50000) {
          throw new ApiError('实例账单数量异常或超过接口 50000 条限制，拒绝返回不完整合计');
        }
        if (result.length >= count) return result;
        if (!items.length) throw new ApiError('账单分页提前结束');
      }
      throw new ApiError('账单分页超出限制');
    },
  };
}

/** Memoize fn() per run; failures are cached too so one broken account is queried once. */
export async function cached<T>(cache: Map<string, unknown>, key: string, fn: () => Promise<T>): Promise<T> {
  if (!cache.has(key)) {
    // Store the promise itself so concurrent callers share one request.
    cache.set(key, fn());
  }
  return (await cache.get(key)) as T;
}
