"""Alibaba Cloud calls: CDT traffic, ECS status/power and billing.

RPC-style OpenAPI requests signed with signature V1 (HMAC-SHA1), implemented with the standard
library instead of aliyun-python-sdk-core (which pulls in ~16 MB of cryptography/cffi/jmespath).
Parameters travel in a form-encoded POST body, so neither the AccessKeyId nor the signature ever
appears in a URL. Errors are reduced to API error codes, never server messages or exception text.
"""
from __future__ import annotations

import base64
import decimal
import hashlib
import hmac
import json
import math
import re
import time
import uuid
from urllib.parse import quote

import requests

from . import __version__
from .errors import ApiError

GIB = 1024 ** 3
POWER_ACTIONS = ('StartInstance', 'StopInstance', 'RebootInstance')
TIMEOUT = (5, 15)
HEADERS = {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'Accept': 'application/json',
    'User-Agent': f'cdt-monitor/{__version__}',
}
_UNSAFE = re.compile(r'[^A-Za-z0-9_.-]')


def _safe_code(value) -> str:
    return _UNSAFE.sub('', str(value))[:80]


# ---------------------------------------------------------------- signature V1

def percent_encode(value) -> str:
    """RFC 3986 encoding as Alibaba Cloud requires: space -> %20, * -> %2A, ~ kept, UTF-8."""
    return quote(str(value), safe='~')


def canonicalize(params: dict) -> str:
    return '&'.join(f'{percent_encode(k)}={percent_encode(v)}' for k, v in sorted(params.items()))


def sign(params: dict, secret: str, method: str = 'POST') -> str:
    string_to_sign = f'{method}&{percent_encode("/")}&{percent_encode(canonicalize(params))}'
    digest = hmac.new(f'{secret}&'.encode('utf-8'), string_to_sign.encode('utf-8'), hashlib.sha1).digest()
    return base64.b64encode(digest).decode('ascii')


def signed_params(account, version: str, action: str, params, region: str,
                  *, timestamp: str = None, nonce: str = None) -> dict:
    """Business params + common params + Signature. Like the SDK, RegionId defaults to region."""
    query = {str(k): str(v) for k, v in (params or {}).items()}
    query.setdefault('RegionId', region)
    query.update({
        'Format': 'JSON',
        'Version': version,
        'Action': action,
        'AccessKeyId': account.access_key_id,
        'SignatureMethod': 'HMAC-SHA1',
        'SignatureVersion': '1.0',
        'SignatureNonce': nonce or uuid.uuid4().hex,
        'Timestamp': timestamp or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    })
    query['Signature'] = sign(query, account.access_key_secret)
    return query


def api(account, domain, version, action, params=None, *, region, readonly=True) -> dict:
    """Signed POST to an Alibaba Cloud RPC API.

    Read-only calls are retried once on network or HTTP errors; power calls are never retried.
    A 2xx answer with "Success": false is a business error and is not retried.
    """
    attempts = 2 if readonly else 1
    for attempt in range(1, attempts + 1):
        body = canonicalize(signed_params(account, version, action, params, region))  # fresh nonce
        try:
            response = requests.post(f'https://{domain}/', data=body.encode('utf-8'),
                                     headers=HEADERS, timeout=TIMEOUT)
        except requests.RequestException as error:
            code = type(error).__name__
        else:
            try:
                data = response.json()
            except ValueError:
                data = None
            if 200 <= response.status_code < 300:
                if not isinstance(data, dict):
                    code = 'InvalidResponse'
                elif data.get('Success') is False:
                    raise ApiError(f'{action}: {_safe_code(data.get("Code") or "Unsuccessful")}')
                else:
                    return data
            else:
                # Only the error code: Message may echo request details such as the string-to-sign.
                code = (data.get('Code') if isinstance(data, dict) else None) or f'HTTP{response.status_code}'
        if attempt == attempts:
            raise ApiError(f'{action}: {_safe_code(code)}')
        time.sleep(1)
    raise AssertionError('unreachable')


def cached(cache: dict, key, fn):
    """Memoize fn() per run; failures are cached too so one broken account is queried once."""
    if key not in cache:
        try:
            cache[key] = fn()
        except Exception as error:
            cache[key] = error
    value = cache[key]
    if isinstance(value, Exception):
        raise value
    return value


# ---------------------------------------------------------------- CDT traffic

def traffic_by_region(account) -> dict:
    """GiB of CDT internet traffic this month per business region, for one account."""
    data = api(account, 'cdt.aliyuncs.com', '2021-08-13', 'ListCdtInternetTraffic', region='cn-hangzhou')
    items = data.get('TrafficDetails')
    if not isinstance(items, list):
        raise ApiError('CDT 缺少有效流量明细')
    totals = {}
    for item in items:
        if not isinstance(item, dict) or not item.get('BusinessRegionId'):
            raise ApiError('CDT 明细缺少地域')
        try:
            value = float(item['Traffic'])
        except (KeyError, TypeError, ValueError):
            raise ApiError('CDT 流量数值异常') from None
        if not math.isfinite(value) or value < 0:
            raise ApiError('CDT 流量数值异常')
        region = item['BusinessRegionId']
        totals[region] = totals.get(region, 0.0) + value / GIB
    return totals


def traffic_for(inst, totals: dict) -> float:
    if inst.region not in totals:
        raise ApiError('该地域暂无 CDT 明细，不能作为零流量执行开关机')
    return totals[inst.region]


# ---------------------------------------------------------------- ECS

def describe_instance(inst):
    params = {'RegionId': inst.region, 'InstanceIds': json.dumps([inst.instance_id])}
    if inst.resource_group_id:
        params['ResourceGroupId'] = inst.resource_group_id
    data = api(inst.account, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', params, region=inst.region)
    instances = data.get('Instances')
    items = instances.get('Instance') if isinstance(instances, dict) else None
    if not isinstance(items, list):
        raise ApiError('ECS 状态响应不完整')
    return next((i for i in items if isinstance(i, dict) and i.get('InstanceId') == inst.instance_id), None)


def power(inst, action: str) -> None:
    if action not in POWER_ACTIONS:
        raise ValueError('unsupported power action')
    params = {'InstanceId': inst.instance_id}
    # Never force-stop, delete, or change the billing mode.
    if action in ('StopInstance', 'RebootInstance'):
        params['ForceStop'] = 'false'
    api(inst.account, 'ecs.aliyuncs.com', '2014-05-26', action, params, region=inst.region, readonly=False)


# ---------------------------------------------------------------- billing

def bill_api(account, action: str, params=None) -> dict:
    data = api(account, account.bill_endpoint, '2017-12-14', action, params, region=account.bill_region)
    if data.get('Success') is not True or not isinstance(data.get('Data'), dict):
        raise ApiError('账单接口未返回成功数据')
    return data['Data']


def items_of(data: dict) -> list:
    items = data.get('Items')
    if isinstance(items, dict):
        items = items.get('Item')
    if not isinstance(items, list):
        raise ApiError('账单明细格式错误')
    return items


def instance_bills(account, cycle: str) -> list:
    """All ECS instance bill lines of the account for billing cycle YYYY-MM."""
    result = []
    for page in range(1, 1001):
        data = bill_api(account, 'QueryInstanceBill', {
            'BillingCycle': cycle, 'ProductCode': 'ecs',
            'PageNum': page, 'PageSize': 300, 'IsHideZeroCharge': 'false'})
        items = items_of(data)
        result.extend(items)
        count = int(data['TotalCount'])
        if count < 0 or count > 50000:
            raise ApiError('实例账单数量异常或超过接口 50000 条限制，拒绝返回不完整合计')
        if len(result) >= count:
            return result
        if not items:
            raise ApiError('账单分页提前结束')
    raise ApiError('账单分页超出限制')


def sum_money(items: list) -> dict:
    totals = {}
    for item in items:
        currency = item.get('Currency')
        if not currency:
            raise ApiError('账单缺少币种')
        value = decimal.Decimal(str(item['PretaxAmount']))
        if not value.is_finite():
            raise ApiError('账单金额异常')
        totals[currency] = totals.get(currency, decimal.Decimal(0)) + value
    return totals


def money_text(totals: dict, default: str = 'USD') -> str:
    if not totals:
        totals = {default: decimal.Decimal(0)}
    return ' + '.join(f'{value:.2f} {currency}' for currency, value in sorted(totals.items()))
