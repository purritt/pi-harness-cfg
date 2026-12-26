"""Connect Git projects and their linked worktrees to a local Backlog.md workspace."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path.cwd()
CLI = shutil.which('backlog') or str(Path.home() / '.local/bin/backlog')
CONFIGS = ('backlog.config.yml', '.backlog/config.yml', 'backlog/config.yml')
DEFAULTS = ('--defaults', '--backlog-dir', '.backlog', '--no-agent-instructions',
            '--check-branches', 'false', '--include-remote', 'false')


def board_exists(folder):
    for name in CONFIGS:
        path = folder / name
        if path.is_symlink() or path.parent.is_symlink():
            raise ValueError(f'Check linked board: {path}')
    if any((folder / name).is_file() for name in CONFIGS):
        return True
    if any((folder / name).exists() for name in ('.backlog', 'backlog', 'backlog.config.yml')):
        raise ValueError(f'Check existing backlog data in {folder}')
    return False


def git(repo, *args):
    return subprocess.check_output(['git', *args], cwd=repo, timeout=30)


def exclude_board(repo):
    # Without a trailing slash Git ignores both the directory and worktree links.
    exclude = Path(os.fsdecode(git(repo, 'rev-parse', '--path-format=absolute',
                                   '--git-path', 'info/exclude').rstrip(b'\n')))
    if exclude.is_symlink() or exclude.parent.is_symlink():
        raise ValueError(f'Check linked exclude file: {exclude}')
    exclude.parent.mkdir(exist_ok=True)
    if not exclude.exists() or b'/.backlog' not in exclude.read_bytes().splitlines():
        with exclude.open('ab') as out:
            out.write(b'\n/.backlog\n')


def init_local(repo):
    if git(repo, 'ls-files', '--', '.backlog', 'backlog.config.yml', 'backlog/config.yml'):
        raise ValueError(f'Check missing tracked board in {repo}')
    exclude_board(repo)
    # Even --no-agent-instructions can refresh old AGENTS.md sections. Generate
    # the standard config away from project files, then install only the board.
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        subprocess.run(['git', 'init', '-q'], cwd=tmp, check=True)
        subprocess.run([CLI, 'init', repo.name, *DEFAULTS], cwd=tmp, check=True)
        if not board_exists(repo):
            (Path(tmp) / '.backlog').rename(repo / '.backlog')


def link_worktrees(repo):
    board = repo / '.backlog'
    if not (board / 'config.yml').is_file() or (repo / 'backlog.config.yml').exists():
        return  # Do not reinterpret custom layouts or tracked boards.
    if git(repo, 'ls-files', '--', '.backlog'):
        return
    for record in git(repo, 'worktree', 'list', '--porcelain', '-z').split(b'\0\0'):
        if not record.startswith(b'worktree ') or b'\0prunable' in record or b'\0locked' in record:
            continue
        tree = Path(os.fsdecode(record.split(b'\0', 1)[0][len(b'worktree '):]))
        if tree == repo or not (tree / '.git').is_file():
            continue
        try:
            link = tree / '.backlog'
            if link.is_symlink() or board_exists(tree):
                continue
            common = git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir')
            if Path(os.fsdecode(common.rstrip(b'\n'))) != repo / '.git':
                continue
            if git(tree, 'ls-files', '--', '.backlog', 'backlog.config.yml', 'backlog/config.yml'):
                continue
            exclude_board(repo)
            link.symlink_to(board, target_is_directory=True)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            print(f'{tree}: {exc}', file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--create', action='store_true', help='Allow a new workspace here')
    parser.add_argument('--sync', action='store_true', help='Discover direct Git repos and link their worktrees')
    parser.add_argument('repos', nargs='*', type=Path, help='Direct child Git directories')
    args = parser.parse_args()
    if args.sync == bool(args.repos):
        parser.error('Choose --sync or specify repositories')
    if any((base / '.git').exists() for base in (ROOT, *ROOT.parents)):
        parser.error('Run from the common directory outside Git')
    existing = board_exists(ROOT)
    if existing and not (ROOT / 'backlog.config.yml').is_file():
        parser.error('Expected a workspace with backlog.config.yml')
    if not existing and not args.create:
        parser.error('No workspace here. Use --create for the first setup')

    folders = args.repos
    if args.sync:
        folders = sorted(p for p in ROOT.iterdir() if not p.name.startswith(('.', '-'))
                         and not p.is_symlink() and (p / '.git').is_dir() and not (p / '.git').is_symlink())
    repos = {}
    for folder in folders:
        repo = folder.resolve()
        if (repo.parent != ROOT or folder.is_symlink() or not (repo / '.git').exists()
                or repo.name.startswith('-')):
            parser.error(f'Expected a direct child Git repository: {folder}')
        try:
            repos[repo] = board_exists(repo)
        except ValueError as exc:
            if not args.sync:
                raise
            print(exc, file=sys.stderr)

    if not existing:
        subprocess.run([CLI, 'init', 'Projects', '--no-git', '--config-location',
                        'root', *DEFAULTS], check=True)
    data = json.loads(subprocess.check_output([CLI, 'workspace', 'list', '--json']))
    mounted = {Path(p['path']).resolve() for p in data['projects']}
    for repo, has_board in repos.items():
        try:
            if not has_board:
                init_local(repo)
            if repo not in mounted:
                subprocess.run([CLI, 'workspace', 'add', './' + repo.name], check=True)
            if args.sync:
                link_worktrees(repo)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            if not args.sync:
                raise
            print(f'{repo}: {exc}', file=sys.stderr)
    if not args.sync:
        subprocess.run([CLI, 'workspace', 'list', '--plain'], check=True)


if __name__ == '__main__':
    lock = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
    finally:
        os.close(lock)
