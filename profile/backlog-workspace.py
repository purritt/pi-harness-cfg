"""Connect selected Git repositories to a local Backlog.md workspace."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess

ROOT = Path.cwd()
CLI = shutil.which("backlog") or str(Path.home() / ".local/bin/backlog")
CONFIGS = ("backlog.config.yml", ".backlog/config.yml", "backlog/config.yml")
DEFAULTS = ("--defaults", "--backlog-dir", ".backlog", "--no-agent-instructions",
            "--check-branches", "false", "--include-remote", "false")


def board_exists(folder):
    for name in CONFIGS:
        path = folder / name
        if path.is_symlink() or path.parent.is_symlink():
            raise SystemExit(f"Check linked board: {path}")
    if any((folder / name).is_file() for name in CONFIGS):
        return True
    if (folder / ".backlog").exists() or (folder / "backlog").exists():
        raise SystemExit(f"Check existing backlog data in {folder}")
    return False


def init_local(repo):
    exclude = Path(subprocess.check_output(
        ["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
        cwd=repo, text=True).strip())
    if exclude.is_symlink():
        raise SystemExit(f"Check linked exclude file: {exclude}")
    exclude.parent.mkdir(exist_ok=True)
    rule = b"/.backlog/"
    if not exclude.exists() or rule not in exclude.read_bytes().splitlines():
        with exclude.open("ab") as out:
            out.write(b"\n" + rule + b"\n")
    subprocess.run([CLI, "init", repo.name, *DEFAULTS], cwd=repo, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--create", action="store_true", help="Allow a new workspace here")
    parser.add_argument("repos", nargs="+", type=Path, help="Direct child Git directories")
    args = parser.parse_args()
    if any((base / ".git").exists() for base in (ROOT, *ROOT.parents)):
        parser.error("Run from the common directory outside Git")
    existing = board_exists(ROOT)
    if existing and not (ROOT / "backlog.config.yml").is_file():
        parser.error("Expected a workspace with backlog.config.yml")
    if not existing and not args.create:
        parser.error("No workspace here. Use --create for the first setup")

    repos = {}
    for folder in args.repos:
        repo = folder.resolve()
        if (repo.parent != ROOT or folder.is_symlink() or not (repo / ".git").exists()
                or repo.name.startswith("-")):
            parser.error(f"Expected a direct child Git repository: {folder}")
        repos[repo] = board_exists(repo)

    if not existing:
        subprocess.run([CLI, "init", "Projects", "--no-git", "--config-location",
                        "root", *DEFAULTS], check=True)
    data = json.loads(subprocess.check_output([CLI, "workspace", "list", "--json"]))
    mounted = {Path(p["path"]).resolve() for p in data["projects"]}
    missing = []
    for repo, has_board in repos.items():
        if not has_board:
            init_local(repo)
        if repo not in mounted:
            missing.append("./" + repo.name)
    if missing:
        subprocess.run([CLI, "workspace", "add", *missing], check=True)
    subprocess.run([CLI, "workspace", "list", "--plain"], check=True)


if __name__ == "__main__":
    main()
