"""Run the coordinator as a public Amp Box service. Read its private configuration from the PUCKBOT_CONFIG secret."""
import asyncio
import errno
import json
import os
import sys
from pathlib import Path

import uvicorn

from coordinator import Config, build, serve

if __name__ == '__main__':
    os.umask(0o077)
    try:
        raw = json.loads(os.environ.pop('PUCKBOT_CONFIG'))
        raw.setdefault('origin', os.environ['AMP_DEPLOYMENT_URL'].rstrip('/'))
        config = Config.model_validate_json(json.dumps(raw))
    except (KeyError, ValueError):
        sys.exit('Set PUCKBOT_CONFIG to a valid private bot configuration')
    if config.desk:
        sys.exit('The owner desk needs a workstation. Remove desk and outbound channels from the Box configuration')
    # The data directory's default ACL shares new files with the Box account and overrides the umask. Strip it from
    # all coordinator state, including files an earlier run created under it, and keep that state owner-only.
    state = Path(os.environ['AMP_DEPLOYMENT_DATA_DIRECTORY']) / 'state'
    state.mkdir(mode=0o700, exist_ok=True)
    for folder, _, files in os.walk(state):
        for path in [folder] + [os.path.join(folder, name) for name in files]:
            if os.path.islink(path):
                continue
            for acl in ('system.posix_acl_default', 'system.posix_acl_access'):
                try:
                    os.removexattr(path, acl)
                except OSError as error:
                    if error.errno != errno.ENODATA:
                        raise
            os.chmod(path, 0o700 if os.path.isdir(path) else 0o600)
    with build(state, config) as (identity, app):
        server = uvicorn.Server(uvicorn.Config(app, host='0.0.0.0', port=int(os.environ['PORT']), access_log=False,
                                               proxy_headers=False, log_level='warning', ws='none'))
        asyncio.run(serve(identity, server))
