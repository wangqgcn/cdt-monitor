"""The README deployment steps embed docker-compose.yml and config.example.json for copy-paste;
keep those copies identical to the files in the repository."""
import json
import re
from pathlib import Path

from cdt_monitor.config import parse

ROOT = Path(__file__).resolve().parents[1]
README = (ROOT / 'README.md').read_text(encoding='utf-8')


def heredoc(target: str) -> str:
    match = re.search(rf"cat > {re.escape(target)} <<'EOF'\n(.*?\n)EOF\n", README, re.S)
    assert match, f'README 中缺少生成 {target} 的 heredoc'
    return match.group(1)


def test_readme_compose_matches_repository_file():
    assert heredoc('docker-compose.yml') == (ROOT / 'docker-compose.yml').read_text(encoding='utf-8')


def test_readme_config_template_matches_example_and_is_valid():
    template = json.loads(heredoc('config/config.json'))
    assert template == json.loads((ROOT / 'config.example.json').read_text(encoding='utf-8'))
    parse(template)
