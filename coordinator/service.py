"""Seal private coordinator settings on stdin or start that instance under user systemd."""

import argparse
import fcntl
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from tempfile import NamedTemporaryFile, mkdtemp

from coordinator import Config, private_directory


def configure(root, raw):
    Config.model_validate_json(raw)
    private_directory(root)
    with NamedTemporaryFile(dir=root, delete_on_close=False) as sealed:
        subprocess.run(['systemd-creds', 'encrypt', '--user', '--name=inbox', '-', '-'],
                       input=raw, stdout=sealed, check=True)
        os.fsync(sealed.fileno())
        os.replace(sealed.name, root / 'inbox.cred')


def start(root, port, *, persistent=False, directory=None):
    private_directory(root)
    root = root.resolve(strict=True)
    credential = root / 'inbox.cred'
    if not credential.is_file() or credential.is_symlink() or credential.stat().st_mode & 0o077:
        raise ValueError('Configure this instance first')
    if not 1024 <= port <= 65535:
        raise ValueError('Choose an unprivileged port')
    unit = f'amp-bots-{port}.service'
    project = directory or Path(__file__).resolve().parent
    if not project.is_absolute() or not (project / 'coordinator.py').is_file():
        raise ValueError('Run the service from a coordinator directory')
    # Restarting during an automatic restart leaves LoadCredential's directory behind on systemd 262, and every
    # later start fails until an explicit stop. Decrypting in the command keeps restarts independent.
    settings = ('Type=exec', 'Restart=always', 'RestartSec=3', 'RestartSteps=5', 'RestartMaxDelaySec=60',
                'UMask=0077', 'NoNewPrivileges=yes', 'LimitCORE=0', f'WorkingDirectory={project}')
    redirect = 'c=$1; shift; systemd-creds --user decrypt --name=inbox "$c" - | exec "$@"'
    command = [str(credential), '/usr/bin/uv', 'run', '--offline', '--no-project', '--python', '3.12', '--with-requirements',
               'requirements.txt', 'python', '-B', 'coordinator.py', '--state', str(root), '--port', str(port)]
    if persistent:
        if not all(re.fullmatch(r'[a-zA-Z0-9_./-]+', str(path)) for path in (project,root)):
            raise ValueError('Use plain absolute paths for the installed service')
        path = root / unit
        control = ['systemctl','--user']

        def installed():
            fragment = subprocess.check_output([*control,'show',unit,'-p','FragmentPath','--value'],text=True).strip()
            return Path(fragment).resolve() if fragment else None

        if installed() not in (None, path):
            raise ValueError('A different service already owns this port')
        # uv returns 128 + SIGTERM on a systemctl stop.
        body = '\n'.join(['[Unit]', 'StartLimitIntervalSec=0', '', '[Service]', *settings, 'SuccessExitStatus=143',
                         f"ExecStart=:/usr/bin/sh -ec '{redirect}' amp-bots "+' '.join(command),
                         '', '[Install]', 'WantedBy=default.target', ''])
        if path.is_symlink():
            raise ValueError('A different service file exists in this directory')
        if not path.exists() or path.read_text() != body:
            with NamedTemporaryFile('w',dir=root,delete_on_close=False) as tmp:
                tmp.write(body)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name,path)
            subprocess.run([*control,'daemon-reload'],check=True)
        subprocess.run([*control,'enable','--quiet',path],check=True)
        if installed() != path:
            raise RuntimeError('systemd did not load the requested service file')
        subprocess.run([*control,'start',unit],check=True)
        return unit
    subprocess.run([
        'systemd-run', '--user', '--quiet', '--collect', '--expand-environment=no', '--unit', unit,
        *('--property='+setting for setting in ('StartLimitIntervalSec=0', *settings)),
        '/usr/bin/sh', '-ec', redirect, 'amp-bots', *command,
    ], check=True)
    return unit


def healthy(unit, port, *, settle=10, limit=120):
    """Wait until the unit answers HTTP on loopback and keeps the same process for the settle period."""
    def show():
        output = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'ActiveState', '-p', 'MainPID',
                                          '-p', 'NRestarts'], text=True)
        values = dict(line.split('=', 1) for line in output.splitlines())
        return values['ActiveState'], (values['MainPID'], values['NRestarts'])

    def answers():
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{port}/mcp', timeout=3)
        except urllib.error.HTTPError:
            return True
        except OSError:
            return False
        return True

    deadline = time.monotonic() + limit
    restarts = show()[1][1]
    while time.monotonic() < deadline:
        state, process = show()
        if process[1] != restarts:
            return False
        if state == 'active' and answers():
            time.sleep(settle)
            return show() == ('active', process) and answers()
        time.sleep(1)
    return False


def deploy(root, port, revision, base):
    """Run a reviewed commit from origin/main as the installed service, or keep the previous release."""
    repo = Path(__file__).resolve().parent.parent

    def git(*args):
        return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True).stdout

    releases = base / 'releases'
    releases.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (base / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        git('fetch', '--quiet', 'origin', 'main')
        commit = git('rev-parse', '--verify', revision + '^{commit}').decode().strip()
        if subprocess.run(['git', '-C', str(repo), 'merge-base', '--is-ancestor', commit, 'origin/main']).returncode:
            raise ValueError('Deploy only reviewed commits on origin/main')
        release = releases / commit
        if not release.exists():
            staging = Path(mkdtemp(dir=releases, prefix='.staging-'))
            subprocess.run(['tar', '-x', '-C', str(staging)], input=git('archive', commit, 'coordinator'), check=True)
            for path in sorted(staging.rglob('*'), reverse=True) + [staging]:
                path.chmod(path.stat().st_mode & ~0o222)
            staging.rename(release)
        uv = ['/usr/bin/uv', 'run', '--no-project', '--python', '3.12', '--with-requirements', 'requirements.txt', 'python', '-B']
        subprocess.run([*uv, 'coordinator.py', '--help'], cwd=release / 'coordinator', check=True, stdout=subprocess.DEVNULL)
        current = base / 'current'
        previous = current.readlink() if current.is_symlink() else None
        unit = f'amp-bots-{port}.service'

        def switch(target):
            link = base / '.current'
            link.unlink(missing_ok=True)
            link.symlink_to(target)
            link.replace(current)

        switch(release.relative_to(base))
        try:
            start(root, port, persistent=True, directory=current / 'coordinator')
            subprocess.run(['systemctl', '--user', 'restart', unit], check=True)
            failure = None if healthy(unit, port) else 'did not stay up'
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            failure = f'failed to start ({error})'
        if failure:
            if not previous:
                raise RuntimeError(f'{commit[:12]} {failure}; no earlier release to restore')
            switch(previous)
            subprocess.run(['systemctl', '--user', 'restart', unit], check=False)
            state = 'restored' if healthy(unit, port) else 'could not restore'
            raise RuntimeError(f'{commit[:12]} {failure}; {state} {previous.name[:12]}')
        keep = {release, base / previous if previous else None}
        for old in sorted(releases.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)[3:]:
            if old not in keep:
                for path in [old, *old.rglob('*')]:
                    path.chmod(path.stat().st_mode | 0o200)
                shutil.rmtree(old)
        return commit


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state', type=Path, required=True)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('configure')
    launch = commands.add_parser('start')
    launch.add_argument('--port', type=int, required=True)
    launch.add_argument('--persistent',action='store_true',help='Enable startup with the systemd user manager. Keep the state directory in place.')
    launch.add_argument('--directory', type=Path, help='Coordinator directory the unit runs from. Default: this file\'s directory.')
    release = commands.add_parser('deploy', help='Install a commit on origin/main as a read-only release and restart into it.')
    release.add_argument('--port', type=int, required=True)
    release.add_argument('--revision', default='origin/main')
    release.add_argument('--releases', type=Path, default=Path.home() / '.local/share/puckbot')
    args = parser.parse_args()
    root = args.state.absolute()
    if args.action == 'configure':
        if sys.stdin.isatty():
            parser.error('Pipe the configuration from the vault')
        try:
            configure(root, sys.stdin.buffer.read())
        except ValueError:
            parser.error('Invalid private bot configuration')
    elif args.action == 'deploy':
        print(deploy(root, args.port, args.revision, args.releases.absolute()))
    else:
        print(start(root, args.port, persistent=args.persistent, directory=args.directory))
