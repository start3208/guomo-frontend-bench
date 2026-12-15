"""Check blobs in Git's index before committing. Print filenames and rule names only."""
import html
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
RULES = {
    'local path': rb'(?:/|\\)(?:Users|home|Volumes|private/(?:tmp|var)|var/folders|mnt/(?:c|d)|opt/homebrew|Applications|tmp|workspace|root)(?:/|\\)[^\s<>"\x27]+',
    'Windows path': rb'[A-Za-z]:[\\/](?:Users|Documents and Settings|Projects|workspace|Program Files)[\\/]',
    'local profile': rb'(?:\.minimax|\.ssh|\.aws)[\\/](?:v2|auth|config|credentials|id_rsa)',
    'session id': rb'mvs_[a-f0-9]{24,}',
    'private key': rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----',
    'credential': rb'(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-[A-Za-z0-9_-]{32,}|AKIA[A-Z0-9]{16})',
}
PATTERNS = [(label, re.compile(rule, re.I)) for label, rule in RULES.items()]
EXCLUDED_DIRS = {'.cache', '.dev', 'node_modules', '_build', '__pycache__', 'restore-output'}
EXCLUDED_SUFFIXES = {'.mov', '.mp4', '.flac', '.m4a', '.mp3', '.wav', '.log', '.pem', '.key'}

def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT)

def inspect():
    issues = []
    count = 0
    for record in git('ls-files', '--stage', '-z').split(b'\0'):
        if not record:
            continue
        meta, raw_name = record.split(b'\t', 1)
        mode, oid, stage = meta.split()
        name = raw_name.decode('utf-8', 'surrogateescape')
        path = PurePosixPath(name)
        count += 1
        if stage != b'0' or mode not in {b'100644', b'100755'}:
            issues.append((name, 'unmerged, link or submodule'))
            continue
        if EXCLUDED_DIRS.intersection(path.parts) or path.suffix.lower() in EXCLUDED_SUFFIXES or path.name.startswith('.env'):
            issues.append((name, 'local artifact filename'))
        blob = git('cat-file', 'blob', oid.decode('ascii'))
        data = raw_name + b'\n' + blob
        # Read escaped JSON slashes and URL-encoded filenames as their literal values.
        if b'\x00' not in blob:
            text = data.decode('utf-8', 'replace').replace('\\/', '/')
            text = re.sub(r'\\u00(2f|5c)', lambda m: chr(int(m[1],16)), text, flags=re.I)
            data = html.unescape(unquote(text)).encode('utf-8')
        for label, pattern in PATTERNS:
            if pattern.search(data):
                issues.append((name, label))
    for name, label in issues:
        print(f'{name}: {label}')
    print(f'{count} indexed files, {len(issues)} findings')
    return int(bool(issues))

if __name__ == '__main__':
    sys.exit(inspect())
