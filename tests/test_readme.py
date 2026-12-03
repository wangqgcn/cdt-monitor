"""The README deployment steps download docker-compose.yml and config.example.json from the
repository; make sure those links point at real files and the config template is valid."""
import json
import re
from pathlib import Path

from cdt_monitor.config import parse

ROOT = Path(__file__).resolve().parents[1]
README = (ROOT / 'README.md').read_text(encoding='utf-8')
RAW = 'https://raw.githubusercontent.com/wangqgcn/cdt-monitor/main/'


def downloads() -> dict[str, str]:
    """Map of local target -> repository file for every `curl -fsSLo <target> <raw url>` in the README."""
    found = re.findall(rf'curl -fsSLo (\S+) {re.escape(RAW)}(\S+)', README)
    return dict(found)


def test_readme_downloads_existing_repository_files():
    files = downloads()
    assert files == {'docker-compose.yml': 'docker-compose.yml', 'config/config.json': 'config.example.json'}
    for source in files.values():
        assert (ROOT / source).is_file(), f'README 下载的 {source} 在仓库中不存在'


def test_config_template_is_valid():
    parse(json.loads((ROOT / 'config.example.json').read_text(encoding='utf-8')))
