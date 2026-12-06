import { describe, expect, it } from 'vitest';
import { api, canonicalize, createCloud, percentEncode, sign, signedParams } from '../src/aliyun.ts';
import { SITES, type Account } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';

const ACCOUNT: Account = {
  key: 'intl', accessKeyId: 'AKID-TEST', accessKeySecret: 'SECRET-TEST-VALUE', site: 'international',
  ...SITES.international,
};

it('signature matches the documented example', async () => {
  // Example from Alibaba Cloud's RPC signature V1 documentation (GET DescribeRegions).
  const params = {
    Timestamp: '2016-02-23T12:46:24Z', Format: 'XML', AccessKeyId: 'testid',
    Action: 'DescribeRegions', SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: '3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf', Version: '2014-05-26',
    SignatureVersion: '1.0',
  };
  expect(await sign(params, 'testsecret', 'GET')).toBe('OLeaidS1JvxuMvnyHOwuJ+uX5qY=');
});

it.each([
  ['a b', 'a%20b'],
  ['a*b', 'a%2Ab'],
  ['a~b', 'a~b'],
  ['香港', '%E9%A6%99%E6%B8%AF'],
  ['a+b/c=d&e', 'a%2Bb%2Fc%3Dd%26e'],
  ['-_.', '-_.'],
  ["!'()", '%21%27%28%29'],
])('percentEncode(%s)', (raw, encoded) => {
  expect(percentEncode(raw)).toBe(encoded);
});

it('canonicalize sorts by key', () => {
  expect(canonicalize({ b: '2', a: 'x y', C: '*' })).toBe('C=%2A&a=x%20y&b=2');
});

it('signedParams adds common fields and region', async () => {
  const query = await signedParams(ACCOUNT, '2014-05-26', 'StopInstance', { InstanceId: 'i-1', PageNum: 1 },
    'cn-hongkong', { timestamp: '2026-12-02T01:02:03Z', nonce: 'n1' });
  expect(query.RegionId).toBe('cn-hongkong');
  expect(query.PageNum).toBe('1');
  expect(query.Format).toBe('JSON');
  expect(query.SignatureVersion).toBe('1.0');
  const { Signature, ...rest } = query;
  expect(Signature).toBe(await sign(rest, ACCOUNT.accessKeySecret));

  const explicit = await signedParams(ACCOUNT, 'v', 'A', { RegionId: 'cn-shanghai' }, 'cn-hangzhou');
  expect(explicit.RegionId).toBe('cn-shanghai');
});

type Reply = Response | Error;

function fakeFetch(...replies: Reply[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const reply = replies.length > 1 ? replies.shift()! : replies[0]!;
    if (reply instanceof Error) throw reply;
    return reply.clone();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const opts = (f: typeof fetch, extra: object = {}) => ({ region: 'cn-hongkong', fetch: f, retryDelayMs: 0, ...extra });

describe('api', () => {
  it('sends parameters in the body, not the URL', async () => {
    const { fn, calls } = fakeFetch(json(200, { RequestId: 'r', Instances: { Instance: [] } }));
    await api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', { RegionId: 'cn-hongkong' }, opts(fn));
    const call = calls[0]!;
    expect(call.url).toBe('https://ecs.aliyuncs.com/');
    expect((call.init.headers as Record<string, string>)['Content-Type']).toMatch(/^application\/x-www-form-urlencoded/);
    const body = new URLSearchParams(call.init.body as string);
    expect(body.get('AccessKeyId')).toBe('AKID-TEST');
    expect(body.get('Action')).toBe('DescribeInstances');
    expect(body.get('Signature')).toBeTruthy();
    expect(call.init.body).not.toContain('SECRET-TEST-VALUE');
  });

  it('maps HTTP errors to the code and hides the message', async () => {
    const { fn, calls } = fakeFetch(json(404, {
      Code: 'InvalidAccessKeyId.NotFound', Message: 'string to sign: SECRET-TEST-VALUE AKID-TEST',
    }));
    await expect(api(ACCOUNT, 'cdt.aliyuncs.com', '2021-08-13', 'ListCdtInternetTraffic', undefined, opts(fn)))
      .rejects.toThrow(new ApiError('ListCdtInternetTraffic: InvalidAccessKeyId.NotFound'));
    expect(calls).toHaveLength(2); // read-only: retried once
  });

  it('never retries power calls', async () => {
    const { fn, calls } = fakeFetch(new Response('not json', { status: 500 }));
    await expect(api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'StopInstance', { InstanceId: 'i-1' },
      opts(fn, { readonly: false }))).rejects.toThrow('StopInstance: HTTP500');
    expect(calls).toHaveLength(1);
  });

  it('reports network errors by type only', async () => {
    const { fn, calls } = fakeFetch(new TypeError('https://x/?AccessKeyId=AKID-TEST'));
    await expect(api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', undefined, opts(fn)))
      .rejects.toThrow(new ApiError('DescribeInstances: TypeError'));
    expect(calls).toHaveLength(2);
  });

  it('does not retry business failures', async () => {
    const { fn, calls } = fakeFetch(json(200, { Success: false, Code: 'NotAuthorized', Message: 'x' }));
    await expect(api(ACCOUNT, 'business.ap-southeast-1.aliyuncs.com', '2017-12-14', 'QueryAccountBalance',
      undefined, opts(fn))).rejects.toThrow('QueryAccountBalance: NotAuthorized');
    expect(calls).toHaveLength(1);
  });

  it('treats non-JSON success as invalid', async () => {
    const { fn } = fakeFetch(new Response('<html>', { status: 200 }));
    await expect(api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', undefined, opts(fn)))
      .rejects.toThrow('InvalidResponse');
  });
});

describe('cloud', () => {
  it('accepts billing success responses that carry a Code field', async () => {
    const payload = { Code: 'Success', Success: true, Data: { AvailableAmount: '1.00' } };
    const { fn } = fakeFetch(json(200, payload));
    expect(await createCloud(fn).billApi(ACCOUNT, 'QueryAccountBalance')).toEqual(payload.Data);
  });

  it('sums CDT traffic per region in GiB', async () => {
    const { fn } = fakeFetch(json(200, { TrafficDetails: [
      { BusinessRegionId: 'cn-hongkong', Traffic: 1024 ** 3 },
      { BusinessRegionId: 'cn-hongkong', Traffic: String(1024 ** 3) },
      { BusinessRegionId: 'cn-shanghai', Traffic: 0 },
    ] }));
    expect(await createCloud(fn).trafficByRegion(ACCOUNT)).toEqual({ 'cn-hongkong': 2, 'cn-shanghai': 0 });
  });

  it('rejects malformed traffic values', async () => {
    const { fn } = fakeFetch(json(200, { TrafficDetails: [{ BusinessRegionId: 'cn-hongkong', Traffic: -1 }] }));
    await expect(createCloud(fn).trafficByRegion(ACCOUNT)).rejects.toThrow('CDT 流量数值异常');
  });

  it('pages through instance bills', async () => {
    const page = (items: object[]) => json(200, { Success: true, Data: { TotalCount: 3, Items: { Item: items } } });
    const { fn, calls } = fakeFetch(page([{ a: 1 }, { a: 2 }]), page([{ a: 3 }]));
    expect(await createCloud(fn).instanceBills(ACCOUNT, '2026-12')).toHaveLength(3);
    expect(calls).toHaveLength(2);
  });

  it('sends ForceStop=false when stopping', async () => {
    const { fn, calls } = fakeFetch(json(200, { RequestId: 'r' }));
    const inst = { name: 'x', instanceId: 'i-1', region: 'cn-hongkong', account: ACCOUNT, trafficLimitGib: 1,
                   resourceGroupId: '', enabled: true };
    await createCloud(fn).power(inst, 'StopInstance');
    expect(new URLSearchParams(calls[0]!.init.body as string).get('ForceStop')).toBe('false');
  });
});
