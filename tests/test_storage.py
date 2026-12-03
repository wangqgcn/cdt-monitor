import stat

import pytest

from cdt_monitor.errors import StateError
from cdt_monitor.storage import atomic_json, locked, read_json, state_file


def test_atomic_json_roundtrip_and_permissions():
    path = state_file('sample.json')
    atomic_json(path, {'a': '中文'})
    assert read_json(path) == {'a': '中文'}
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert [p.name for p in path.parent.iterdir()] == ['sample.json']  # no temp files left


def test_read_json_default_is_copied():
    default = {'items': []}
    value = read_json(state_file('missing.json'), default)
    value['items'].append(1)
    assert default == {'items': []}


def test_read_json_corrupt_file():
    path = state_file('bad.json')
    path.parent.mkdir(parents=True)
    path.write_text('{nope')
    with pytest.raises(StateError, match='bad.json'):
        read_json(path, {})


def test_lock_excludes_other_holders_in_same_process():
    with locked('demo.lock') as first:
        assert first is True
        with locked('demo.lock') as second:
            assert second is False
    with locked('demo.lock') as again:
        assert again is True
