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
    'system-installer': 'system_installer',
    'browser': 'browser',
    'interop': 'interop',
    'distributions': 'distributions',
    'container': 'container',
    'node': 'node',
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
    results = {'scope': {'result': 'success', 'outputs': outputs},
               'lint': {'result': 'success'}, 'tests': {'result': 'success'}}
    for name, key in SCOPED_JOBS.items():
        results[name] = {'result': 'success' if outputs[key] == 'true' else 'skipped'}
    for name, result in overrides.items():
        results[name.replace('_', '-')] = {'result': result}
    return results


def test_required_gate_covers_every_lane_and_rejects_skips():
    jobs = workflow('ci.yml')['jobs']
    gate = jobs['quality-gate']
    assert set(gate['needs']) == set(jobs) - {'quality-gate'}
    assert gate['if'] == 'always()'
    assert 'continue-on-error' not in str(jobs)
    for name, key in SCOPED_JOBS.items():
        assert jobs[name]['needs'] == 'scope'
        assert jobs[name]['if'] == f"needs.scope.outputs.{key} == 'true'"
    for name in ('tests', 'lint', 'scope'):
        assert 'if' not in jobs[name]


def test_gate_passes_a_full_run_and_a_fully_scoped_run():
    assert run_gate(gate_results()).returncode == 0
    scoped_out = {key: 'false' for key in SCOPED_JOBS.values()}
    assert run_gate(gate_results(scoped_out)).returncode == 0


@pytest.mark.parametrize('job', ['scope', 'lint', 'tests'])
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
    results['scope'] = {'result': 'failure', 'outputs': {}}
    for name in SCOPED_JOBS:
        results[name] = {'result': 'skipped'}
    assert run_gate(results).returncode != 0
    results = gate_results()
    del results['scope']['outputs']['browser']
    assert run_gate(results).returncode != 0
    missing = gate_results()
    del missing['browser']
    assert run_gate(missing).returncode != 0


def test_pull_requests_are_scoped_and_every_other_event_runs_everything():
    ci = workflow('ci.yml')
    assert 'push' not in ci['on']
    assert {'pull_request', 'workflow_call', 'workflow_dispatch', 'schedule'} <= set(ci['on'])
    assert ci['on']['schedule'] == [{'cron': '17 6 * * 1'}]
    assert ci['jobs']['scope']['outputs']['python_versions'] == '${{ steps.scope.outputs.python_versions }}'
    scope = ci['jobs']['scope']
    assert 'python3 .github/scripts/ci_scope.py' in commands(scope)
    assert next(s for s in scope['steps'] if s.get('uses', '').startswith('actions/checkout@'))['with']['fetch-depth'] == '2'
    matrix = ci['jobs']['tests']['strategy']['matrix']['python-version']
    assert matrix == '${{ fromJSON(needs.scope.outputs.python_versions) }}'


def test_standalone_lint_workflows_are_folded_into_ci():
    assert not (ROOT / '.github/workflows/workflow-lint.yml').exists()
    assert not (ROOT / '.github/workflows/pr-body.yml').exists()
    lint = workflow('ci.yml')['jobs']['lint']
    script = commands(lint)
    assert 'actionlint' in script and 'ACTIONLINT_SHA256' in str(lint) and 'ci_scope.py --self-test' in script
    body = next(step for step in lint['steps'] if 'PR_BODY' in str(step.get('env', '')))
    assert body['if'] == "github.event_name == 'pull_request' && github.event.pull_request.user.type != 'Bot'"


def test_unit_tests_run_in_parallel_and_dependabot_is_monthly():
    unit = commands(workflow('ci.yml')['jobs']['tests'])
    assert 'pytest -n auto ' in unit and '--minimum 1700' in unit
    assert 'pytest-xdist' in (ROOT / 'pyproject.toml').read_text()
    assert 'name = "pytest-xdist"' in (ROOT / 'uv.lock').read_text()
    dependabot = yaml.safe_load((ROOT / '.github/dependabot.yml').read_text())
    assert {u['schedule']['interval'] for u in dependabot['updates']} == {'monthly'}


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
        if name in {'tests', 'system-installer', 'browser'}:
            assert 'uv sync --locked' in commands(job)


def test_browser_lane_is_cross_engine_and_keeps_failure_evidence():
    job = workflow('ci.yml')['jobs']['browser']
    assert set(job['strategy']['matrix']['browser']) == {'chromium', 'webkit'}
    script = commands(job)
    for required in ('--browser', '--tracing retain-on-failure', '--screenshot only-on-failure',
                     '--junitxml=test-results/browser.xml', 'check_junit.py', '--minimum 531'):
        assert required in script
    run = next(step for step in job['steps'] if 'tests/test_theme_browser.py' in step.get('run', ''))
    assert 'tests/test_duo_themes.py' in run['run'] and 'tests/test_oidc_browser.py' in run['run']
    assert 'tests/test_dashboard_interactive.py' in run['run'] and 'tests/test_tailplan_ui_wireframes_browser.py' in run['run']
    assert 'tests/test_ui_gallery_browser.py' in run['run']
    assert 'tests/test_chrome_bar_browser.py' in run['run']
    assert 'tests/test_share_duo_browser.py' in run['run']
    assert run['env']['TAILPLAN_BROWSER_TESTS'] == '1'
    upload = next(step for step in job['steps'] if step.get('uses', '').startswith('actions/upload-artifact@'))
    assert upload['if'] == 'always()'
    assert upload['with']['path'] == 'test-results/'
    assert upload['with']['if-no-files-found'] == 'error'


def test_interop_lane_signs_in_through_keycloak_and_rejects_skips():
    jobs = workflow('ci.yml')['jobs']
    script = commands(jobs['interop'])
    run = next(step for step in jobs['interop']['steps'] if 'test_oidc_interop.py' in step.get('run', ''))
    assert run['env']['TAILPLAN_INTEROP_DOCKER'] == '1'
    assert 'check_junit.py test-results/interop.xml' in script
    unit = commands(jobs['tests'])
    for gated in ('test_theme_browser.py', 'test_duo_themes.py', 'test_oidc_browser.py', 'test_dashboard_interactive.py',
                  'test_oidc_interop.py', 'test_tailplan_ui_wireframes_browser.py', 'test_ui_gallery_browser.py',
                  'test_chrome_bar_browser.py', 'test_share_duo_browser.py'):
        assert f'--ignore=tests/{gated}' in unit


def test_node_lane_runs_the_packages_and_the_parity_tests_against_the_node_server():
    job = workflow('ci.yml')['jobs']['node']
    script = commands(job)
    for required in ('npm install --global pnpm@12.23.0', 'pnpm install --frozen-lockfile', 'pnpm run ci',
                     'tests/test_effect_parity_oracle.py', 'tests/test_postplan_006.py',
                     '--junitxml=test-results/effect-parity.xml',
                     'check_junit.py test-results/effect-parity.xml --minimum 80'):
        assert required in script, required
    assert 'uv sync --locked' in script
    setup = next(step for step in job['steps'] if step.get('uses', '').startswith('actions/setup-node@'))
    assert setup['with']['node-version'] == '26'
    ci = next(step for step in job['steps'] if step.get('run') == 'pnpm run ci')
    assert ci['env']['PRESSBED_PYTHON'] == '${{ github.workspace }}/.venv/bin/python'
    parity = next(step for step in job['steps'] if 'test_effect_parity_oracle.py' in step.get('run', ''))
    assert parity['env']['TAILPLAN_SERVER_CMD'] == 'node packages/server/src/main.ts'
    upload = next(step for step in job['steps'] if step.get('uses', '').startswith('actions/upload-artifact@'))
    assert upload['if'] == 'always()' and upload['with']['if-no-files-found'] == 'error'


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


def test_packaging_cannot_be_satisfied_by_checkout_imports():
    script = commands(workflow('ci.yml')['jobs']['distributions'])
    for required in ('uv build', 'dist/*.whl dist/*.tar.gz', 'uv venv', 'uv pip install',
                     'cd "$RUNNER_TEMP"', '" -I ', 'check_distribution.py'):
        assert required in script


def test_signed_release_runs_the_same_quality_workflow_before_publishing():
    jobs = workflow('release.yml')['jobs']
    assert jobs['quality']['needs'] == 'verify-tag'
    assert jobs['quality']['uses'] == './.github/workflows/ci.yml'
    assert set(jobs['release']['needs']) == {'verify-tag', 'quality'}


@pytest.mark.parametrize('content,minimum', [
    ('<testsuites/>', 1),
    ('<testsuite><testcase/></testsuite>', 2),
    *[(f'<testsuite><testcase><{tag}/></testcase></testsuite>', 1)
      for tag in ('failure', 'error', 'skipped')],
])
def test_report_gate_rejects_incomplete_runs(tmp_path, content, minimum):
    report = tmp_path / 'results.xml'
    report.write_text(content)
    with pytest.raises(ValueError):
        check_report(report, minimum)


def test_report_gate_accepts_complete_pass_and_rejects_missing_or_corrupt_files(tmp_path):
    report = tmp_path / 'results.xml'
    with pytest.raises(FileNotFoundError):
        check_report(report)
    report.write_text('<testsuites><testsuite><testcase/><testcase/></testsuite></testsuites>')
    assert check_report(report, 2) == 2
    report.write_text('broken')
    with pytest.raises(ET.ParseError):
        check_report(report)
