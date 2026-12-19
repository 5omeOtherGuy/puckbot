"""Hold the next absolute deadline for each opt-in bot routine. Cron stays in the orb."""

import asyncio
import re
import time

from accounts import Principal


class Timers:
    def __init__(self, inbox):
        self.inbox = inbox
        self.account = inbox.box.connected(Principal('clock', 'coordinator', 'Routine timers'))
        self.changed = asyncio.Event()
        inbox.db.execute('''CREATE TABLE IF NOT EXISTS timers(
            thread TEXT NOT NULL, timer TEXT NOT NULL, revision INTEGER NOT NULL,
            deadline INTEGER, fired INTEGER NOT NULL, PRIMARY KEY(thread,timer))''')

    def set(self, timer, revision, deadline):
        if not re.fullmatch('[0-9a-f]{32}', timer) or not 0 < revision < 2**53:
            raise ValueError('Invalid timer or revision')
        if deadline is not None and (not 0 < deadline < 2**53 or deadline % 60000):
            raise ValueError('Expected a whole UTC minute in milliseconds')
        with self.inbox.db as db:
            db.execute('''INSERT INTO timers VALUES(?,?,?,?,0) ON CONFLICT(thread,timer) DO UPDATE SET
                revision=excluded.revision,deadline=excluded.deadline,fired=0
                WHERE timers.revision<excluded.revision''', (self.inbox.thread, timer, revision, deadline))
            current = db.execute('SELECT revision,deadline FROM timers WHERE thread=? AND timer=?',
                                 (self.inbox.thread, timer)).fetchone()
            if tuple(current) != (revision, deadline):
                raise ValueError('Stale or conflicting timer update')
        self.changed.set()

    def dispatch(self):
        now = time.time_ns() // 1_000_000
        thread = self.inbox.thread
        with self.inbox.db as db:
            db.execute('BEGIN IMMEDIATE')
            due = db.execute('''UPDATE timers SET fired=1 WHERE thread=? AND NOT fired AND deadline<=?
                RETURNING timer,revision,deadline''', (thread, now)).fetchall()
            db.executemany('''INSERT INTO inbound(thread,account,event,address,body) VALUES(?,?,?,?,?)''',
                           [(thread, self.account, f'{key}:{revision}', f'clock:{key}:{revision}', str(deadline))
                            for key,revision,deadline in due])
            next_time = db.execute('SELECT min(deadline) FROM timers WHERE thread=? AND NOT fired', (thread,)).fetchone()[0]
        if due:
            self.inbox.wakes.available.set()
        return next_time

    async def serve(self):
        while True:
            self.changed.clear()
            deadline = self.dispatch()
            if deadline is None:
                await self.changed.wait()
            else:
                # Recheck wall time after clock adjustments or a suspended host.
                try:
                    await asyncio.wait_for(self.changed.wait(), min(60, deadline/1000 - time.time()))
                except TimeoutError:
                    pass
