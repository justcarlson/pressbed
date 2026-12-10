"""Check the installed CLI package outside the checkout and without development dependencies."""
from pathlib import Path
import importlib.util
import sys

import pressbed_cli
import tailplan_cli
import tailplan_cli_templates
import tailplan_ui as ui
import tailplan_ui.color.tokens as ui_tokens

RETIRED = ('tailplan_server', 'pressbed_server', 'tailplan_themes', 'tailplan_web')


def main():
    root = Path(sys.argv[1]).resolve()
    prefix = Path(sys.prefix).resolve()
    for module in (pressbed_cli, tailplan_cli, ui, ui_tokens):
        assert module.__file__ is not None
        assert Path(module.__file__).resolve().is_relative_to(prefix), module.__file__
    for name in RETIRED:
        assert importlib.util.find_spec(name) is None, f'{name} must not ship in the CLI package'
    assert Path(tailplan_cli.__file__).read_bytes() == (root / 'tailplan_cli.py').read_bytes()
    assert pressbed_cli.main is tailplan_cli.main
    ui_source = root / 'tailplan_ui'
    ui_root = Path(ui.__file__).resolve().parent
    # `tailplan_ui/assets` links to `packages/ui/assets`, so list the two folders apart.
    asset_source = root / 'packages' / 'ui' / 'assets'
    wanted = {'.css', '.json', '.txt'}
    ui_expected = [(p, ui_root / p.relative_to(ui_source)) for p in ui_source.rglob('*.py')
                   if '__pycache__' not in p.parts]
    ui_expected += [(p, ui_root / 'assets' / p.relative_to(asset_source)) for p in asset_source.rglob('*')
                    if p.is_file() and p.suffix in wanted and 'examples' not in p.parts]
    assert any(p.parent.name == 'primitives' for p, _ in ui_expected)
    for original, installed in ui_expected:
        assert installed.read_bytes() == original.read_bytes(), str(installed)
    page, _meta = ui.bundle('<!doctype html><html><head><meta name="tailplan-ui" content="1"></head>'
                            '<body><button data-slot="button">Go</button></body></html>', target='standalone')
    assert '@layer tp.primitives' in page and 'data-slot="button"' in page
    assert ui.catalog()['items']
    templates = Path(tailplan_cli_templates.__file__).resolve().parent
    for name in ('compose.yaml', 'serve.json'):
        assert (templates / name).read_bytes() == (root / 'tailplan_cli_templates' / name).read_bytes(), name
    assert tailplan_cli.bundled_skill_text().encode() == (root / 'skills/pressbed/SKILL.md').read_bytes()
    assert tailplan_cli.template_dir().resolve() == templates
    print(f'Installed CLI artifact: {len(ui_expected)} UI assets and 2 templates passed')


if __name__ == '__main__':
    main()
