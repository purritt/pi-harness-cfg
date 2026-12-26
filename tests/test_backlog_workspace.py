"""Exercise the installed, unmodified Backlog.md CLI in disposable Git repos."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'profile/backlog-workspace.py'


def run(cwd, *args):
    return subprocess.check_output(args, cwd=cwd, text=True, timeout=30)


class WorkspaceTest(unittest.TestCase):
    def test_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'projects'
            root.mkdir()
            app = root / 'app'
            run(root, 'git', 'init', '-q', app)
            run(app, 'git', '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
                'commit', '-qm', 'init', '--allow-empty')
            sync = [sys.executable, SCRIPT, '--sync']
            run(root, *sync, '--create')
            tree = Path(tmp) / 'orca copy'
            run(app, 'git', 'worktree', 'add', '-q', '--detach', tree)
            run(root, 'git', 'init', '-q', 'new project')
            (root / 'alias').symlink_to(app)
            run(root, *sync)
            run(tree, 'backlog', 'task', 'create', 'Shared task')
            self.assertIn('Shared task', run(app, 'backlog', 'task', 'list', '--plain'))
            run(root, *sync)
            projects = json.loads(run(root, 'backlog', 'workspace', 'list', '--json'))['projects']
            self.assertCountEqual([p['relativePath'] for p in projects], ['.', './app', './new project'])
            self.assertEqual(next(p for p in projects if p['relativePath'] == './app')['openTasks'], 1)
            for path in (tree, app, root / 'new project'):
                self.assertEqual(run(path, 'git', 'status', '--porcelain'), '')

            other = Path(tmp) / 'existing'
            run(app, 'git', 'worktree', 'add', '-q', '--detach', other)
            (other / '.backlog').mkdir()
            (other / '.backlog/keep').touch()
            later = Path(tmp) / 'later'
            run(app, 'git', 'worktree', 'add', '-q', '--detach', later)
            run(root, *sync)
            self.assertTrue((later / '.backlog').samefile(app / '.backlog'))
            self.assertFalse((other / '.backlog').is_symlink())
            self.assertTrue((other / '.backlog/keep').exists())
            self.assertEqual((app / '.git/info/exclude').read_text().splitlines().count('/.backlog'), 1)


if __name__ == '__main__':
    unittest.main()
