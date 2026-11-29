"""Keep the CI scope rules fail-closed and in step with the test files they guard."""
import ast
import importlib.util
import os
from pathlib import Path
import subprocess

import pytest
import yaml

ROOT = Path(__file__).parents[1]
SCRIPT = ROOT / '.github/scripts/ci_scope.py'
spec = importlib.util.spec_from_file_location('ci_scope', SCRIPT)
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)

ENTRY_TESTS = {
    'browser': ['test_theme_browser', 'test_duo_themes', 'test_oidc_browser', 'test_dashboard_interactive',
                'test_tailplan_ui_wireframes_browser', 'test_ui_gallery_browser', 'test_chrome_bar_browser', 'test_share_duo_browser',
                'test_connect_browser'],
    'interop': ['test_oidc_interop'],
    'system_installer': ['test_install', 'test_ssh_publisher'],
    'distributions': ['check_distribution'],
    'node': ['test_effect_parity_oracle', 'test_postplan_006'],
}


def test_the_rules_pass_their_own_self_test():
    scope.self_test()


def local_imports(name):
    tree = ast.parse((ROOT / 'tests' / f'{name}.py').read_text())
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name.split('.')[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.add(node.module.split('.')[0])
    return {n for n in names if (ROOT / 'tests' / f'{n}.py').exists()}


@pytest.mark.parametrize('lane', ENTRY_TESTS)
def test_every_helper_a_lane_imports_keeps_that_lane_on(lane):
    pending, seen = list(ENTRY_TESTS[lane]), set()
    while pending:
        name = pending.pop()
        if name not in seen:
            seen.add(name)
            pending.extend(local_imports(name))
    for name in seen:
        assert scope.lane_needed(lane, [f'tests/{name}.py']), f'{name} must keep {lane} on'


def test_every_browser_test_file_in_the_workflow_keeps_the_browser_lane_on():
    ci = yaml.load((ROOT / '.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
    run = next(s['run'] for s in ci['jobs']['browser']['steps'] if 'tests/test_theme_browser.py' in s.get('run', ''))
    files = [word for word in run.split() if word.startswith('tests/test_')]
    assert files
    for path in files:
        assert scope.lane_needed('browser', [path]), path
    assert {Path(p).stem for p in files} == set(ENTRY_TESTS['browser'])


def test_every_scoped_lane_in_the_workflow_has_a_rule_and_an_output():
    ci = yaml.load((ROOT / '.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
    assert set(ci['jobs']['scope']['outputs']) == set(scope.LANES) | {'python_versions'}
    assert set(scope.RULES) == set(scope.LANES)


def test_an_unnamed_path_runs_every_lane():
    for path in ('brand-new-top-level-file', '.github/scripts/other.py', '.github/workflows/ci.yml'):
        assert all(scope.lane_needed(lane, [path]) for lane in scope.LANES), path


def git(cwd, *args):
    env = {**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.com',
           'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.com'}
    subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, env=env)


def run_script(cwd, event, **extra):
    output = cwd / 'out.txt'
    output.write_text('')
    env = {**os.environ, 'GITHUB_EVENT_NAME': event, 'GITHUB_OUTPUT': str(output), **extra}
    env.pop('GITHUB_STEP_SUMMARY', None)
    result = subprocess.run(['python3', str(SCRIPT)], cwd=cwd, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return dict(line.split('=', 1) for line in output.read_text().splitlines())


@pytest.fixture
def merge_commit(tmp_path):
    """Build the merge commit that a pull request run checks out: HEAD^1 is the base."""
    git(tmp_path, 'init', '-q', '-b', 'main')
    (tmp_path / 'README.md').write_text('base\n')
    git(tmp_path, 'add', '.')
    git(tmp_path, 'commit', '-q', '-m', 'base')
    git(tmp_path, 'checkout', '-q', '-b', 'change')

    def change(path, text='x\n'):
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        git(tmp_path, 'add', '.')
        git(tmp_path, 'commit', '-q', '-m', path)
        git(tmp_path, 'checkout', '-q', 'main')
        git(tmp_path, 'merge', '-q', '--no-ff', '--no-edit', 'change')
        return tmp_path
    return change


def test_script_reads_the_pull_request_diff_from_the_merge_commit(merge_commit):
    out = run_script(merge_commit('docs/guide.md'), 'pull_request')
    assert out == {'browser': 'false', 'interop': 'false', 'system_installer': 'false',
                   'distributions': 'false', 'container': 'false', 'node': 'false',
                   'python_versions': '["3.11","3.13"]'}


@pytest.mark.parametrize('path,lanes', [
    ('packages/server/src/main.ts', {'node', 'container'}),
    ('pnpm-lock.yaml', {'node', 'container'}),
    ('docker-entrypoint.sh', {'container'}),
    ('package.json', {'node', 'container', 'distributions'}),
])
def test_script_scopes_the_node_workspace_and_the_image(merge_commit, tmp_path, path, lanes):
    out = run_script(merge_commit(path), 'pull_request')
    assert {lane for lane in scope.LANES if out[lane] == 'true'} == lanes


def test_the_node_lane_keeps_the_python_parity_inputs_on():
    for path in ('tests/test_effect_parity_oracle.py', 'tests/fixtures/effect_parity/html_validator.json',
                 'tests/fake_idp.py', 'tailplan_server.py', 'tailplan_ui/css/base.css', 'pressbed_brand.py'):
        assert scope.lane_needed('node', [path]), path
    for path in ('docs/themes.md', 'Dockerfile', 'docker-entrypoint.sh', 'tests/test_install.py'):
        assert not scope.lane_needed('node', [path]), path


def test_script_runs_the_browser_lane_for_a_style_change(merge_commit):
    out = run_script(merge_commit('tailplan_web/static/site.css'), 'pull_request')
    assert out['browser'] == 'true' and out['python_versions'] == '["3.11","3.13"]'


@pytest.mark.parametrize('event', ['push', 'schedule', 'workflow_dispatch', 'workflow_call'])
def test_script_runs_everything_on_every_other_event(merge_commit, event):
    out = run_script(merge_commit('docs/guide.md'), event)
    assert set(out.values()) == {'true', '["3.11","3.12","3.13"]'}


def test_script_runs_everything_when_the_diff_fails(tmp_path):
    git(tmp_path, 'init', '-q', '-b', 'main')
    out = run_script(tmp_path, 'pull_request')
    assert [out[lane] for lane in scope.LANES] == ['true'] * len(scope.LANES)
    assert out['python_versions'] == '["3.11","3.12","3.13"]'
