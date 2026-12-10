"""Keep required CI lanes and failure evidence wired to the release gate."""
import json
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

import pytest
import yaml

from check_junit import check_report

ROOT = Path(__file__).parents[1]


def workflow(name):
    return yaml.load((ROOT / '.github/workflows' / name).read_text(), Loader=yaml.BaseLoader)


def commands(job):
    return '\n'.join(step.get('run', '') for step in job.get('steps', []))


SCOPED_JOBS = {
    'python-cli': 'python_cli',
    'container': 'container',
}


def run_gate(results):
    """Run the gate script from ci.yml against fake `needs` results."""
    script = next(step['run'] for step in workflow('ci.yml')['jobs']['quality-gate']['steps']
                  if 'run' in step)
    body = script.split("<<'PY'\n", 1)[1].rsplit('\nPY', 1)[0]
    return subprocess.run([sys.executable, '-I', '-c', body], env={'RESULTS': json.dumps(results)},
                          capture_output=True, text=True)


def gate_results(scope_outputs=None, **overrides):
    """Return `needs` results where every job passed and every scoped job ran."""
    outputs = {key: 'true' for key in SCOPED_JOBS.values()} | (scope_outputs or {})
    results = {'lint': {'result': 'success', 'outputs': outputs}, 'node': {'result': 'success'}}
    for name, key in SCOPED_JOBS.items():
        results[name] = {'result': 'success' if outputs[key] == 'true' else 'skipped'}
    for name, result in overrides.items():
        results[name.replace('_', '-')] = {'result': result}
    return results


def test_required_gate_covers_every_lane_and_rejects_skips():
    jobs = workflow('ci.yml')['jobs']
    gate = jobs['quality-gate']
    assert set(jobs) == {'lint', 'node', 'python-cli', 'container', 'quality-gate'}
    assert set(gate['needs']) == set(jobs) - {'quality-gate'}
    assert gate['if'] == 'always()'
    assert 'continue-on-error' not in str(jobs)
    for name, key in SCOPED_JOBS.items():
        assert jobs[name]['needs'] == 'lint'
        assert jobs[name]['if'] == f"needs.lint.outputs.{key} == 'true'"
    for name in ('lint', 'node'):
        assert 'if' not in jobs[name]


def test_gate_passes_a_full_run_and_a_fully_scoped_run():
    assert run_gate(gate_results()).returncode == 0
    scoped_out = {key: 'false' for key in SCOPED_JOBS.values()}
    assert run_gate(gate_results(scoped_out)).returncode == 0


@pytest.mark.parametrize('job', ['lint', 'node'])
@pytest.mark.parametrize('result', ['failure', 'cancelled', 'skipped'])
def test_gate_rejects_any_unscoped_job_that_did_not_pass(job, result):
    assert run_gate(gate_results(**{job: result})).returncode != 0


@pytest.mark.parametrize('job', SCOPED_JOBS)
@pytest.mark.parametrize('result', ['failure', 'cancelled', 'skipped'])
def test_gate_rejects_a_required_scoped_job_that_did_not_pass(job, result):
    assert run_gate(gate_results(**{job: result})).returncode != 0


@pytest.mark.parametrize('job', SCOPED_JOBS)
def test_gate_accepts_a_skip_only_when_scope_said_false(job):
    key = SCOPED_JOBS[job]
    assert run_gate(gate_results({key: 'false'})).returncode == 0
    for result in ('failure', 'cancelled', 'success'):
        assert run_gate(gate_results({key: 'false'}, **{job: result})).returncode != 0


def test_gate_fails_closed_when_scope_gave_no_answer():
    results = gate_results()
    results['lint'] = {'result': 'failure', 'outputs': {}}
    for name in SCOPED_JOBS:
        results[name] = {'result': 'skipped'}
    assert run_gate(results).returncode != 0
    results = gate_results()
    del results['lint']['outputs']['python_cli']
    assert run_gate(results).returncode != 0
    missing = gate_results()
    del missing['python-cli']
    assert run_gate(missing).returncode != 0


def test_pull_requests_are_scoped_and_the_cache_warmer_watches_only_lockfiles():
    ci = workflow('ci.yml')
    assert ci['on']['pull_request']['types'] == ['opened', 'reopened', 'synchronize', 'ready_for_review']
    assert 'schedule' not in ci['on']
    assert ci['on']['push'] == {'branches': ['main'], 'paths': ['pnpm-lock.yaml', 'uv.lock']}
    assert {'pull_request', 'push', 'workflow_call', 'workflow_dispatch'} == set(ci['on'])
    lint = ci['jobs']['lint']
    assert lint['outputs'] == {'python_cli': '${{ steps.scope.outputs.python_cli }}',
                               'container': '${{ steps.scope.outputs.container }}'}
    assert 'python3 .github/scripts/ci_scope.py' in commands(lint)
    assert next(s for s in lint['steps'] if s.get('uses', '').startswith('actions/checkout@'))['with']['fetch-depth'] == '2'


def test_standalone_lint_workflows_are_folded_into_ci():
    assert not (ROOT / '.github/workflows/workflow-lint.yml').exists()
    assert not (ROOT / '.github/workflows/pr-body.yml').exists()
    lint = workflow('ci.yml')['jobs']['lint']
    script = commands(lint)
    assert 'actionlint' in script and 'ACTIONLINT_SHA256' in str(lint) and 'ci_scope.py --self-test' in script
    assert 'tests/check_ste100.py' in script
    body = next(step for step in lint['steps'] if 'PR_BODY' in str(step.get('env', '')))
    assert body['if'] == "github.event_name == 'pull_request' && github.event.pull_request.user.type != 'Bot'"


def test_no_job_uses_a_ratchet_or_a_matrix():
    text = (ROOT / '.github/workflows/ci.yml').read_text()
    assert '--minimum' not in text
    assert 'matrix' not in text
    for name in ('check_junit.py',):
        assert name in text
    assert 'minimum' not in (ROOT / 'tests/check_junit.py').read_text()


def test_ci_permissions_actions_and_locked_dependencies():
    ci = workflow('ci.yml')
    assert ci['permissions'] == {'contents': 'read'}
    assert 'workflow_call' in ci['on']
    for name, job in ci['jobs'].items():
        assert int(job['timeout-minutes']) <= 15
        for step in job.get('steps', []):
            if 'uses' in step:
                assert re.fullmatch(r'[\w-]+/[\w-]+@[0-9a-f]{40}', step['uses'])
            if step.get('uses', '').startswith('actions/checkout@'):
                assert step['with']['persist-credentials'] == 'false'
    assert 'uv sync --locked' in commands(ci['jobs']['python-cli'])
    assert 'pnpm install --frozen-lockfile' in commands(ci['jobs']['node'])
    dependabot = yaml.safe_load((ROOT / '.github/dependabot.yml').read_text())
    assert {u['schedule']['interval'] for u in dependabot['updates']} == {'monthly'}


def test_node_lane_runs_every_package_test_and_rejects_skips():
    job = workflow('ci.yml')['jobs']['node']
    script = commands(job)
    for required in ('npm install --global pnpm@12.23.0', 'pnpm install --frozen-lockfile', 'pnpm run ci',
                     'check_junit.py test-results/vitest.xml'):
        assert required in script, required
    assert 'python' not in script.replace('python3 tests/check_junit.py', '')
    setup = next(step for step in job['steps'] if step.get('uses', '').startswith('actions/setup-node@'))
    assert setup['with']['node-version'] == '26'
    package = json.loads((ROOT / 'package.json').read_text())
    assert '--reporter=junit' in package['scripts']['test:ci']
    assert 'test-results/vitest.xml' in package['scripts']['test:ci']
    assert package['scripts']['ci'].endswith('pnpm run test:ci')
    assert 'pnpm run build:cli && git diff --exit-code npm/bin/pressbed.mjs' in script
    assert 'bash .github/scripts/npm-smoke.sh' in script


def test_python_cli_lane_runs_one_python_and_rejects_skips():
    job = workflow('ci.yml')['jobs']['python-cli']
    script = commands(job)
    assert 'strategy' not in job
    setup = next(step for step in job['steps'] if step.get('uses', '').startswith('actions/setup-python@'))
    assert setup['with']['python-version'] == '3.13'
    for required in ('pytest -q -rs --strict-config --strict-markers', '--junitxml=test-results/unit.xml',
                     'check_junit.py test-results/unit.xml', 'check_junit.py test-results/system.xml',
                     'bash tests/smoke.sh', 'check_distribution.py', 'pressbed" --version'):
        assert required in script, required
    for retired in ('pressbed-server', 'playwright', '--extra oidc', '-n auto'):
        assert retired not in script, retired
    assert 'system_publisher_installer' in script


def test_packaging_cannot_be_satisfied_by_checkout_imports():
    script = commands(workflow('ci.yml')['jobs']['python-cli'])
    for required in ('uv build', 'dist/*.whl dist/*.tar.gz', 'uv venv', 'uv pip install',
                     'cd "$RUNNER_TEMP"', '" -I ', 'check_distribution.py'):
        assert required in script


def test_container_lane_smoke_tests_the_hardened_image_without_python():
    script = commands(workflow('ci.yml')['jobs']['container'])
    for required in ('docker build', "command -v python || command -v python3",
                     '--read-only', '--cap-drop=ALL', '--cap-add=SETUID', '--cap-add=SETGID',
                     'no-new-privileges:true', '--tmpfs /tmp', '--tmpfs /run/tailplan',
                     '10001 10001 10001 10001', '400 10001:10001', 'touch /app/should-fail',
                     'pressbed-server healthcheck', 'tailplan-server --help',
                     '/api/uploads', '/share', '--request DELETE'):
        assert required in script, required
    assert 'python' not in script.replace("command -v python || command -v python3", '')


def test_signed_release_runs_the_same_quality_workflow_before_publishing():
    jobs = workflow('release.yml')['jobs']
    assert jobs['quality']['needs'] == 'verify-tag'
    assert jobs['quality']['uses'] == './.github/workflows/ci.yml'
    assert set(jobs['release']['needs']) == {'verify-tag', 'quality'}


@pytest.mark.parametrize('content', [
    '<testsuites/>',
    *[f'<testsuite><testcase><{tag}/></testcase></testsuite>' for tag in ('failure', 'error', 'skipped')],
])
def test_report_gate_rejects_incomplete_runs(tmp_path, content):
    report = tmp_path / 'results.xml'
    report.write_text(content)
    with pytest.raises(ValueError):
        check_report(report)


def test_report_gate_accepts_complete_pass_and_rejects_missing_or_corrupt_files(tmp_path):
    report = tmp_path / 'results.xml'
    with pytest.raises(FileNotFoundError):
        check_report(report)
    report.write_text('<testsuites><testsuite><testcase/><testcase/></testsuite></testsuites>')
    assert check_report(report) == 2
    report.write_text('broken')
    with pytest.raises(ET.ParseError):
        check_report(report)
