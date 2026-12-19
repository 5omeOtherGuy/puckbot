"""Run the two synthetic inboxes on loopback behind a dedicated HTTPS origin."""

import argparse
import sqlite3
from contextlib import closing
from pathlib import Path

import uvicorn

from accounts import Outbox
from channels import Channels
from connector import Route, WorkloadIdentity, application
from synthetic import PRIMARY, PROJECT_IDS, ROUTINE
from test_delivery import Receiver


def probe(db, root, owner, primary_job, routine_job, origin, *, workspace=None):
    receiver = Receiver()
    routes = []
    for bot, caller, messages in (
        (PRIMARY, primary_job, [('a', 'violet'), ('b', 'yellow')]),
        (ROUTINE, routine_job, [('c', 'green')]),
    ):
        inbox = Channels(Outbox(db, bot, root, receiver))
        for sender, body in messages:
            account = receiver.connect(inbox.box, sender)
            inbox.receive(account, 'event', 'email:sender', body)
        routes.append(Route(owner, PROJECT_IDS[bot], caller, inbox, workspace))
    return WorkloadIdentity(origin, routes)


def server(identity, port):
    return uvicorn.Server(uvicorn.Config(
        application(identity), host='127.0.0.1', port=port, access_log=False,
        proxy_headers=False, log_level='warning', ws='none',
    ))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', required=True)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--owner', required=True)
    parser.add_argument('--workspace')
    parser.add_argument('--primary-job', required=True)
    parser.add_argument('--routine-job', required=True)
    args = parser.parse_args()
    with closing(sqlite3.connect(':memory:')) as db:
        identity = probe(db, Path.cwd(), args.owner, args.primary_job, args.routine_job, args.origin,
                         workspace=args.workspace)
        server(identity, args.port).run()
