"""Keep the CI scope rules fail-closed and in step with the workflow."""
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


def test_the_rules_pass_their_own_self_test():
    scope.self_test()


def test_every_scoped_lane_in_the_workflow_has_a_rule_and_an_output():
    ci = yaml.load((ROOT / '.github/workflows/ci.yml').read_text(), Loader=yaml.BaseLoader)
    assert set(ci['jobs']['lint']['outputs']) == set(scope.LANES)
    assert set(scope.RULES) == set(scope.LANES)


def test_an_unnamed_path_runs_every_lane():
    for path in ('brand-new-top-level-file', '.github/scripts/other.py', '.github/workflows/ci.yml'):
        assert all(scope.lane_needed(lane, [path]) for lane in scope.LANES), path


def test_every_python_file_the_cli_tests_read_keeps_the_python_lane_on():
    for path in sorted(ROOT.glob('tests/*.py')) + [ROOT / 'tailplan_cli.py', ROOT / 'pressbed_cli.py',
                                                  ROOT / 'pressbed_brand.py', ROOT / 'pyproject.toml',
                                                  ROOT / 'uv.lock', ROOT / 'docker-entrypoint.sh',
                                                  ROOT / 'README.md', ROOT / 'package.json']:
        relative = path.relative_to(ROOT).as_posix()
        assert scope.lane_needed('python_cli', [relative]), relative


def test_the_retired_python_server_stays_gone():
    for path in ('tailplan_server.py', 'pressbed_server.py', 'tailplan_themes/__init__.py',
                 'tailplan_web/render.py'):
        assert not (ROOT / path).exists(), path


def git(cwd, *args):
    env = {**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.com',
           'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.com'}
    subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, env=env)


def run_script(cwd, event, **extra):
    output = cwd / 'out.txt'
    output.write_text('')
    env = {k: v for k, v in os.environ.items() if k not in {'GITHUB_STEP_SUMMARY', 'GITHUB_REF'}}
    env.update({'GITHUB_EVENT_NAME': event, 'GITHUB_OUTPUT': str(output), **extra})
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
    assert out == {'python_cli': 'false', 'container': 'false'}


@pytest.mark.parametrize('path,lanes', [
    ('packages/server/src/main.ts', {'container'}),
    ('pnpm-lock.yaml', {'container'}),
    ('packages/evals-ui/package.json', {'container'}),
    ('packages/evals-ui/src/checks.ts', set()),
    ('packages/evals-ui/test/evals-ui.test.ts', set()),
    ('evals/ui/rubric.json', set()),
    ('Dockerfile', {'container'}),
    ('uv.lock', {'python_cli'}),
    ('tailplan_cli.py', {'python_cli'}),
    ('docker-entrypoint.sh', {'python_cli', 'container'}),
    ('package.json', {'python_cli', 'container'}),
])
def test_script_scopes_the_cli_and_the_image(merge_commit, path, lanes):
    out = run_script(merge_commit(path), 'pull_request')
    assert {lane for lane in scope.LANES if out[lane] == 'true'} == lanes


@pytest.mark.parametrize('event,ref', [('workflow_dispatch', ''), ('workflow_call', ''),
                                       ('push', 'refs/tags/v1.0.0'), ('schedule', '')])
def test_script_runs_everything_on_every_other_event(merge_commit, event, ref):
    out = run_script(merge_commit('docs/guide.md'), event, GITHUB_REF=ref)
    assert out == {'python_cli': 'true', 'container': 'true'}


def test_script_warms_only_the_install_lanes_on_a_branch_push(merge_commit):
    out = run_script(merge_commit('uv.lock'), 'push', GITHUB_REF='refs/heads/main')
    assert out == {'python_cli': 'true', 'container': 'false'}


def test_script_runs_everything_when_the_diff_fails(tmp_path):
    git(tmp_path, 'init', '-q', '-b', 'main')
    out = run_script(tmp_path, 'pull_request')
    assert [out[lane] for lane in scope.LANES] == ['true'] * len(scope.LANES)
