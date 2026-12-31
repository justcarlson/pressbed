"""Reject zero executed, skipped, failed, or errored required test lanes."""
import argparse
from pathlib import Path
import xml.etree.ElementTree as ET


def check_report(path: Path) -> int:
    root = ET.parse(path).getroot()
    cases = list(root.iter('testcase'))
    passed = [
        case for case in cases
        if not any(case.find(tag) is not None
                   for tag in ('failure', 'error', 'skipped'))
    ]
    if not passed:
        raise ValueError('Expected at least 1 executed and passed test; found 0')
    if len(passed) != len(cases):
        raise ValueError('Required tests failed, errored, or skipped')
    return len(passed)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    print(f'{check_report(args.report)} required tests passed')
