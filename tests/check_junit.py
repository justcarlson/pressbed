"""Reject empty, skipped, failed, or errored required test lanes."""
import argparse
from pathlib import Path
import xml.etree.ElementTree as ET


def check_report(path: Path) -> int:
    root = ET.parse(path).getroot()
    cases = list(root.iter('testcase'))
    if not cases:
        raise ValueError('Expected at least 1 test; found 0')
    if any(case.find(tag) is not None for case in cases
           for tag in ('failure', 'error', 'skipped')):
        raise ValueError('Required tests failed, errored, or skipped')
    return len(cases)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    print(f'{check_report(args.report)} required tests passed')
