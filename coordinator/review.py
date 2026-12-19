"""Per-bot review state. The host supplies the authenticated origin, never the model."""

import asyncio
import json
import time
from uuid import uuid4


def encode(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(',', ':'))


class Review:
    def __init__(self, db, thread, clock=time.time):
        self.db = db
        self.thread = thread
        self.clock = clock
        self.changed = asyncio.Event()
        db.executescript("""
            CREATE TABLE IF NOT EXISTS review(
                thread TEXT NOT NULL, request TEXT NOT NULL, tool TEXT NOT NULL,
                payload TEXT NOT NULL, state TEXT NOT NULL, expires REAL NOT NULL,
                PRIMARY KEY(thread,request,tool));
            CREATE TABLE IF NOT EXISTS scoped_policies(
                thread TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, target TEXT NOT NULL,
                mode TEXT NOT NULL CHECK(mode IN ('ask','allow','block')),
                PRIMARY KEY(thread,tool,account,target));
            CREATE TABLE IF NOT EXISTS questions(
                thread TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
                options TEXT NOT NULL, outcome TEXT, PRIMARY KEY(thread,id));
        """)
        if not db.execute("SELECT 1 FROM pragma_table_info('questions') WHERE name='prompt'").fetchone():
            db.execute("ALTER TABLE questions ADD COLUMN prompt TEXT NOT NULL DEFAULT ''")
        if not db.execute("SELECT 1 FROM pragma_table_info('review') WHERE name='result'").fetchone():
            db.execute('ALTER TABLE review ADD COLUMN result TEXT')
        if not db.execute("SELECT 1 FROM pragma_table_info('review') WHERE name='explicit'").fetchone():
            db.execute('ALTER TABLE review ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0')
        with db:
            db.execute("""UPDATE questions SET options=json_object(json_extract(options,'$[0]'),prompt),prompt=''
                WHERE thread=? AND kind='connect' AND json_type(options)='array' AND json_array_length(options)=1""",
                (thread,))

    def ask(self, kind, options, *, prompt='', request=None):
        if (not isinstance(options, {'connect': dict, 'choice': list}.get(kind, ()))
                or not options or 'skipped' in options or len(set(options)) != len(options)):
            raise ValueError('Invalid question')
        key = request if request is not None else uuid4().hex
        values = (kind, encode(options), prompt)
        with self.db:
            self.db.execute(
                'INSERT OR IGNORE INTO questions(thread,id,kind,options,prompt) VALUES(?,?,?,?,?)', (self.thread, key, *values)
            )
            stored = self.db.execute('SELECT kind,options,prompt FROM questions WHERE thread=? AND id=?',
                                     (self.thread, key)).fetchone()
            if tuple(stored) != values:
                raise ValueError('Already asked a different question with this ID')
        return key

    def unanswered(self):
        return [dict(id=key, kind=kind, options=json.loads(options), prompt=prompt)
                for key,kind,options,prompt in self.db.execute(
                    'SELECT id,kind,options,prompt FROM questions WHERE thread=? AND outcome IS NULL ORDER BY rowid',
                    (self.thread,))]

    def answer(self, key, kind, choice):
        with self.db:
            row = self.db.execute(
                'SELECT options FROM questions WHERE thread=? AND id=? AND kind=?', (self.thread, key, kind)
            ).fetchone()
            if not row or (
                choice not in json.loads(row[0]) and not (kind == 'choice' and choice == 'skipped')
            ):
                raise ValueError('Unexpected answer')
            return (
                self.db.execute(
                    """UPDATE questions SET outcome=? WHERE thread=? AND id=? AND outcome IS NULL""",
                    (choice, self.thread, key),
                ).rowcount
                == 1
            )

    def results(self):
        return dict(
            self.db.execute(
                'SELECT id,outcome FROM questions WHERE thread=? AND outcome IS NOT NULL', (self.thread,)
            )
        )

    def policy(self, tool, target, account=''):
        row = self.db.execute(
            'SELECT mode FROM scoped_policies WHERE thread=? AND tool=? AND account=? AND target=?',
            (self.thread, tool, account, target)
        ).fetchone()
        return row[0] if row else 'ask'

    def set_policy(self, tool, target, mode, account=''):
        with self.db:
            self.db.execute(
                'INSERT OR REPLACE INTO scoped_policies VALUES(?,?,?,?,?)', (self.thread, tool, account, target, mode)
            )

    def rules(self):
        return self.db.execute("SELECT tool,account,target FROM scoped_policies WHERE thread=? AND mode='allow'", (self.thread,))

    def revoke(self, tool, account, target):
        with self.db:
            scope = (self.thread, tool, account, target)
            if self.db.execute("DELETE FROM scoped_policies WHERE thread=? AND tool=? AND account=? AND target=? AND mode='allow'",
                               scope).rowcount:
                self.db.execute("""UPDATE review SET state='denied' WHERE thread=? AND tool=? AND state='allowed'
                    AND NOT explicit AND EXISTS (SELECT 1 FROM json_each(review.payload)
                    WHERE coalesce(value->>'account','')=? AND value->>'target'=?)""", scope)

    def request(self, source, request, tool, calls):
        if source not in ('owner', 'proposal') or not calls:
            return 'denied'
        payload = encode(calls)
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            modes = {self.policy(tool, c['target'], c.get('account', '')) for c in calls}
            allowed = source == 'owner' and modes == {'allow'}
            state = 'denied' if 'block' in modes else 'allowed' if allowed else 'pending'
            self.db.execute(
                'INSERT OR IGNORE INTO review(thread,request,tool,payload,state,expires) VALUES(?,?,?,?,?,?)',
                (self.thread, request, tool, payload, state, self.clock() + 1200),
            )
            self.changed.set()
            saved, current, expires = self.db.execute(
                """SELECT payload,state,expires FROM review
                WHERE thread=? AND request=? AND tool=?""",
                (self.thread, request, tool),
            ).fetchone()
            if saved != payload or current in ('pending', 'allowed') and self.clock() >= expires:
                return 'denied'
            return current

    async def expire(self, resume):
        while True:
            self.changed.clear()
            with self.db:
                changed = self.db.execute("""UPDATE review SET state='denied' WHERE thread=?
                    AND state='pending' AND expires<=?""", (self.thread, self.clock())).rowcount
            if changed:
                resume()
            deadline, = self.db.execute("SELECT min(expires) FROM review WHERE thread=? AND state='pending'",
                                        (self.thread,)).fetchone()
            try:
                await asyncio.wait_for(self.changed.wait(), None if deadline is None else deadline - self.clock())
            except TimeoutError:
                continue

    def pending(self):
        return [
            (request, tool, json.loads(payload))
            for request, tool, payload in self.db.execute(
                """
            SELECT request,tool,payload FROM review WHERE thread=? AND state='pending' AND expires>?""",
                (self.thread, self.clock()),
            )
        ]

    def decide(self, request, tool, allow, *, remember=False):
        with self.db:
            row = self.db.execute(
                """UPDATE review SET state=?,explicit=1 WHERE thread=? AND request=? AND tool=?
                AND state='pending' AND expires>? RETURNING payload""",
                ('allowed' if allow else 'denied', self.thread, request, tool, self.clock()),
            ).fetchone()
            if not row:
                return False
            if remember:
                call, = json.loads(row[0])
                account = call.get('account', '')
                if not allow or self.policy(tool, call['target'], account) != 'ask':
                    raise PermissionError('Rule changed')
                self.db.execute('INSERT INTO scoped_policies VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET mode=excluded.mode',
                                (self.thread, tool, account, call['target'], 'allow'))
            return True

    def claim(self, request, tool, calls, *, owner_click=False):
        with self.db:
            for call in calls:
                if self.policy(tool, call['target'], call.get('account', '')) == 'block':
                    raise PermissionError('Blocked by current policy')
            if not self.db.execute(
                """UPDATE review SET state='claimed' WHERE thread=? AND request=? AND tool=?
                AND payload=? AND state=? AND expires>?""",
                (self.thread, request, tool, encode(calls), 'pending' if owner_click else 'allowed', self.clock()),
            ).rowcount:
                raise PermissionError('No active authorization for these actions')

    def finish(self, request, tool, receipts):
        with self.db:
            self.db.execute("""UPDATE review SET state=?,result=? WHERE thread=? AND request=?
                AND tool=? AND state='claimed'""", ('completed' if receipts else 'unconfirmed',
                encode(receipts), self.thread, request, tool))

    def execute(self, request, tool, calls, provider):
        self.claim(request, tool, calls)
        results = []
        for call in calls:
            result = provider.read(tool, call)
            if result is None:
                result = provider.write(tool, call)
            results.append(result)
        self.finish(request, tool, results)
        return results
