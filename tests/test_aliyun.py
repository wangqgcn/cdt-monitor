from urllib.parse import parse_qsl

import pytest
import requests

from cdt_monitor import aliyun
from cdt_monitor.config import Account
from cdt_monitor.errors import ApiError

ACCOUNT = Account('intl', 'AKID-TEST', 'SECRET-TEST-VALUE', 'international')


def test_signature_matches_documented_example():
    # Example from Alibaba Cloud's RPC signature V1 documentation (GET DescribeRegions);
    # also cross-checked once against aliyun-python-sdk-core's signer.
    params = {
        'Timestamp': '2016-02-23T12:46:24Z', 'Format': 'XML', 'AccessKeyId': 'testid',
        'Action': 'DescribeRegions', 'SignatureMethod': 'HMAC-SHA1',
        'SignatureNonce': '3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf', 'Version': '2014-05-26',
        'SignatureVersion': '1.0',
    }
    assert aliyun.sign(params, 'testsecret', 'GET') == 'OLeaidS1JvxuMvnyHOwuJ+uX5qY='


@pytest.mark.parametrize('raw, encoded', [
    ('a b', 'a%20b'),
    ('a*b', 'a%2Ab'),
    ('a~b', 'a~b'),
    ('香港', '%E9%A6%99%E6%B8%AF'),
    ('a+b/c=d&e', 'a%2Bb%2Fc%3Dd%26e'),
    ('-_.', '-_.'),
])
def test_percent_encode(raw, encoded):
    assert aliyun.percent_encode(raw) == encoded


def test_canonicalize_sorts_by_key():
    assert aliyun.canonicalize({'b': '2', 'a': 'x y', 'C': '*'}) == 'C=%2A&a=x%20y&b=2'


def test_signed_params_adds_common_fields_and_region():
    query = aliyun.signed_params(ACCOUNT, '2014-05-26', 'StopInstance', {'InstanceId': 'i-1', 'PageNum': 1},
                                 'cn-hongkong', timestamp='2026-12-02T01:02:03Z', nonce='n1')
    assert query['RegionId'] == 'cn-hongkong'
    assert query['PageNum'] == '1'
    assert query['Format'] == 'JSON' and query['SignatureVersion'] == '1.0'
    signature = query.pop('Signature')
    assert signature == aliyun.sign(query, ACCOUNT.access_key_secret)

    explicit = aliyun.signed_params(ACCOUNT, 'v', 'A', {'RegionId': 'cn-shanghai'}, 'cn-hangzhou')
    assert explicit['RegionId'] == 'cn-shanghai'


class FakeResponse:
    def __init__(self, status, payload):
        self.status_code = status
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


@pytest.fixture
def http(monkeypatch):
    calls = []
    replies = []

    def fake_post(url, data=None, headers=None, timeout=None):
        calls.append(dict(url=url, data=data, headers=headers, timeout=timeout))
        reply = replies.pop(0) if len(replies) > 1 else replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(aliyun.requests, 'post', fake_post)
    monkeypatch.setattr(aliyun.time, 'sleep', lambda seconds: None)
    return calls, replies


def test_parameters_are_sent_in_body_not_url(http):
    calls, replies = http
    replies.append(FakeResponse(200, {'RequestId': 'r', 'Instances': {'Instance': []}}))
    aliyun.api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', {'RegionId': 'cn-hongkong'},
               region='cn-hongkong')
    call = calls[0]
    assert call['url'] == 'https://ecs.aliyuncs.com/'
    assert call['timeout'] == (5, 15)
    assert call['headers']['Content-Type'].startswith('application/x-www-form-urlencoded')
    body = dict(parse_qsl(call['data'].decode('utf-8')))
    assert body['AccessKeyId'] == 'AKID-TEST' and body['Action'] == 'DescribeInstances'
    assert 'Signature' in body
    assert 'SECRET-TEST-VALUE' not in call['data'].decode('utf-8')


def test_http_error_maps_to_code_and_hides_message(http):
    calls, replies = http
    replies.append(FakeResponse(404, {'Code': 'InvalidAccessKeyId.NotFound',
                                      'Message': 'string to sign: SECRET-TEST-VALUE AKID-TEST'}))
    with pytest.raises(ApiError) as info:
        aliyun.api(ACCOUNT, 'cdt.aliyuncs.com', '2021-08-13', 'ListCdtInternetTraffic', region='cn-hangzhou')
    assert str(info.value) == 'ListCdtInternetTraffic: InvalidAccessKeyId.NotFound'
    assert len(calls) == 2  # read-only: retried once


def test_power_calls_are_not_retried(http):
    calls, replies = http
    replies.append(FakeResponse(500, ValueError('not json')))
    with pytest.raises(ApiError, match='StopInstance: HTTP500'):
        aliyun.api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'StopInstance', {'InstanceId': 'i-1'},
                   region='cn-hongkong', readonly=False)
    assert len(calls) == 1


def test_network_error_reports_type_only(http):
    calls, replies = http
    replies.append(requests.ConnectionError('https://x/?AccessKeyId=AKID-TEST'))
    with pytest.raises(ApiError) as info:
        aliyun.api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', region='cn-hongkong')
    assert str(info.value) == 'DescribeInstances: ConnectionError'
    assert len(calls) == 2


def test_business_failure_is_not_retried(http):
    calls, replies = http
    replies.append(FakeResponse(200, {'Success': False, 'Code': 'NotAuthorized', 'Message': 'x'}))
    with pytest.raises(ApiError, match='QueryAccountBalance: NotAuthorized'):
        aliyun.api(ACCOUNT, 'business.ap-southeast-1.aliyuncs.com', '2017-12-14', 'QueryAccountBalance',
                   region='ap-southeast-1')
    assert len(calls) == 1


def test_success_response_with_code_field_is_accepted(http):
    # Billing APIs answer {"Code": "Success", "Success": true, ...} on success.
    calls, replies = http
    payload = {'Code': 'Success', 'Success': True, 'Data': {'AvailableAmount': '1.00'}}
    replies.append(FakeResponse(200, payload))
    assert aliyun.bill_api(ACCOUNT, 'QueryAccountBalance') == payload['Data']


def test_non_json_success_is_invalid(http):
    calls, replies = http
    replies.append(FakeResponse(200, ValueError('html')))
    with pytest.raises(ApiError, match='InvalidResponse'):
        aliyun.api(ACCOUNT, 'ecs.aliyuncs.com', '2014-05-26', 'DescribeInstances', region='cn-hongkong')
