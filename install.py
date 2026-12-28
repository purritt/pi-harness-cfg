#!/usr/bin/env python3
"""Install this Pi profile in the current user's home, keeping local credentials."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
HOME = Path.home()
AGENT = HOME / ".pi/agent"
PROFILE = ROOT / "profile"
POCOCK = "pocock-skills-1.3.2"
ARCHIVE = "https://codeload.github.com/mattpocock/skills/tar.gz/refs/tags/v1.3.2"
DIGEST = "74c155a89776b00c5a0d9bd196cc8b8208d45890bf0665f0619b4fafdf74c7bc"
NPM = ["npm", "--ignore-scripts", "--no-audit", "--no-fund"]


def dump(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def prepare_skills(tmp, target):
    archive = tmp / "skills.tgz"
    with urlopen(ARCHIVE, timeout=60) as response:
        archive.write_bytes(response.read())
    if hashlib.sha256(archive.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Unexpected Pocock archive digest")
    with tarfile.open(archive, "r:gz") as tar:
        tar.extractall(tmp, filter="data")
    root = tmp / "skills-1.3.2"
    sources = sorted((root / "skills").glob("*/*/SKILL.md"))
    if len(sources) != 38:
        raise ValueError("Expected 38 Pocock skills")
    for item in sources:
        shutil.copytree(item.parent, target / "skills" / item.parent.name)
    shutil.copy2(root / "LICENSE", target)
    dump(target / "package.json", {
        "name": "pocock-skills-local", "version": "1.3.2", "private": True,
        "license": "MIT", "pi": {"skills": ["./skills"]},
    })


def settings():
    file = AGENT / "settings.json"
    old = json.loads(file.read_text()) if file.exists() else {}
    new = json.loads((PROFILE / "settings.json").read_text())
    def key(item):
        src = item["source"] if isinstance(item, dict) else item
        if src.startswith("npm:") and "@" in src[5:]:
            return src.rsplit("@", 1)[0]
        return src
    managed = {key(p) for p in new["packages"]}
    extra = [p for p in old.get("packages", []) if key(p) not in managed]
    new["packages"] += extra
    new["subagents"] = {**old.get("subagents", {}), **new["subagents"]}
    retry = old.get("retry", {})
    provider = {**retry.get("provider", {}), **new["retry"]["provider"]}
    new["retry"] = {**retry, **new["retry"], "provider": provider}
    overrides = dict(old.get("modelThinkingLevels", {}))
    if "openai-codex/gpt-6.3-astra" in overrides:
        overrides["openai-codex/gpt-6.3-astra"] = "high"
        new["modelThinkingLevels"] = overrides
    return {**old, **new}


def install():
    if os.geteuid() == 0:
        raise SystemExit("Run as the target Pi user, without sudo")
    AGENT.mkdir(parents=True, exist_ok=True)
    desired = settings()
    existing = AGENT / "npm/package.json"
    deps = json.loads((ROOT / "deps/package.json").read_text())["dependencies"]
    if existing.exists():
        extra = set(json.loads(existing.read_text()).get("dependencies", {})) - set(deps)
        if extra:
            raise SystemExit(f"Unmanaged Pi dependencies found. Merge manually: {sorted(extra)}")
    elif (AGENT / "npm").exists():
        raise SystemExit("Unmanaged npm directory. Merge manually.")
    with tempfile.TemporaryDirectory(dir=AGENT.parent, prefix="build-") as work:
        tmp = Path(work)
        build = tmp / "agent"
        shutil.copytree(PROFILE, build)
        dump(build / "settings.json", desired)
        prepare_skills(tmp, build / "packages" / POCOCK)
        shutil.copytree(ROOT / "deps", build / "npm", ignore=shutil.ignore_patterns("node_modules"))
        subprocess.run(NPM + ["ci", "--legacy-peer-deps", "--omit=dev"], cwd=build / "npm", check=True)
        local = HOME / ".local"
        backlog = local / "bin/backlog"
        if not backlog.is_file():
            subprocess.run(NPM + ["install", "-g", "--prefix", str(local), "backlog.md@2.0.6"], check=True)
        subprocess.run([backlog, "--version"], check=True)
        targets = [p.relative_to(PROFILE) for p in sorted(PROFILE.rglob("*"))
                   if p.is_file() and p.name != "settings.json"]
        targets += [Path("npm"), Path("packages") / POCOCK, Path("settings.json")]
        for rel in targets:
            path = AGENT / rel
            if path.is_symlink() or not path.resolve().is_relative_to(AGENT.resolve()):
                raise SystemExit(f"Check linked destination: {path}")
        backups = AGENT.parent / "profile-backups"
        backups.mkdir(mode=0o700, exist_ok=True)
        backup = Path(tempfile.mkdtemp(dir=backups, prefix="before-"))
        print("Backup:", backup, flush=True)
        dump(backup / "managed-files.json", [str(rel) for rel in targets])
        updated = []
        try:
            for rel in targets:
                path = AGENT / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                prev = backup / rel
                if path.exists():
                    prev.parent.mkdir(parents=True, exist_ok=True)
                    path.rename(prev)
                updated.append(rel)
                (build / rel).rename(path)
        except BaseException:
            for rel in reversed(updated):
                path, prev = AGENT / rel, backup / rel
                if path.exists():
                    path.rename(build / rel)
                if prev.exists():
                    prev.rename(path)
            raise
        for name in ("pbb", "pil"):
            link = local / "bin" / name
            if not link.exists() and not link.is_symlink():
                link.symlink_to(AGENT / "npm/node_modules/.bin" / name)
        print("Installed:", AGENT)


if __name__ == "__main__":
    install()
