"""Exercise coordinator-backed peer mail over MCP, WakeQueue restarts and the real Bun plugin."""

import asyncio
import json
import secrets
import socket
import tempfile
import time
import unittest
from base64 import b64encode
from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

import httpx
import jwt
import uvicorn
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from connector import ISSUER
from coordinator import Config, build
from synthetic import PRIMARY, PROJECT_IDS, ROUTINE, SCRATCH
from test_wakes import Endpoint

ORIGIN = 'https://peer-mail.invalid'
PRIMARY_PROJECT = PROJECT_IDS[PRIMARY]
ROUTINE_PROJECT = PROJECT_IDS[ROUTINE]
THIRD = 'T-30000000-3333-4333-8333-333333333333'
THIRD_PROJECT = '33333333-3333-4333-8333-333333333333'


class PeerMailCoordinator(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.signer = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    async def asyncSetUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bot-peer-mail-')))
        self.secrets = {PRIMARY: secrets.token_hex(32), ROUTINE: secrets.token_hex(32), THIRD: secrets.token_hex(32)}
        self.config = dict(origin=ORIGIN, owner='owner', bots=[
            dict(thread=PRIMARY, project=PRIMARY_PROJECT, secret=self.secrets[PRIMARY], sources=[
                dict(name='mail', service='email', subject='mailbox-1', secret=secrets.token_hex(32)),
            ]),
            dict(thread=ROUTINE, project=ROUTINE_PROJECT, secret=self.secrets[ROUTINE], sources=[]),
            dict(thread=THIRD, project=THIRD_PROJECT, secret=self.secrets[THIRD], sources=[]),
        ])
        self.projects = {PRIMARY: PRIMARY_PROJECT, ROUTINE: ROUTINE_PROJECT, THIRD: THIRD_PROJECT}
        self.stack = self.enterContext(ExitStack())
        await self.boot()

    async def boot(self):
        self.stack.close()
        self.identity, self.app = self.stack.enter_context(build(self.root, Config.model_validate(self.config)))
        key = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.signer.public_key()))
        self.identity.keys.fetch_data = lambda: {'keys': [dict(key, kid='fixture', alg='RS256')]}
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN,
            headers={'Accept': 'application/json, text/event-stream'},
        ))

    def sign(self, thread):
        now = int(time.time())
        project = self.projects[thread]
        data = dict(
            iss=ISSUER, aud=ORIGIN, jti=uuid4().hex, exp=now + 300, iat=now, token_use='mcp',
            thread_id=thread, user_id='owner', project_id=project,
            thread_visibility='private', thread_multiplayer=False, thread_non_owner_can_influence=False,
            sub=f'project:{project}:user:owner:thread:{thread}',
        )
        return jwt.encode(data, self.signer, algorithm='RS256', headers={'kid': 'fixture'})

    async def call_raw(self, thread, name, args):
        body = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name=name, arguments=args))
        response = await self.client.post('/mcp', headers={'Authorization': 'Bearer ' + self.sign(thread)}, json=body)
        self.assertEqual(response.status_code, 200)
        return response.json()['result']

    async def call(self, thread, name, args):
        result = await self.call_raw(thread, name, args)
        self.assertFalse(result.get('isError'), result)
        return result['structuredContent']

    async def call_err(self, thread, name, args):
        result = await self.call_raw(thread, name, args)
        self.assertTrue(result.get('isError'), result)
        return result['content'][0]['text']

    def bind(self, thread):
        key = self.secrets[thread]
        url = f'https://ampcode.com/hook/{secrets.token_hex(16)}'
        iv = secrets.token_bytes(12)
        aes = HKDF(SHA256(), 32, None, b'amp-bot-registration-v1').derive(key.encode())
        envelope = b64encode(iv + AESGCM(aes).encrypt(iv, url.encode(), f'owner\n{thread}'.encode())).decode()
        self.identity.routes[thread].registration.bind(envelope)

    async def test_mutual_links_quiet_vs_urgent_wakes_and_receipts(self):
        async with self.app.router.lifespan_context(self.app):
            # Default closed: neither bot linked, inbox disabled.
            self.assertIn('Link the recipient', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='m1', body='hello', priority=False)))
            # Sender links recipient (with sender's own inbox still disabled).
            await self.call(ROUTINE, 'set_peer_inbox', dict(enabled=False, peers=[PRIMARY], revision=1))
            self.assertIn('not accepting', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='m1', body='hello', priority=False)))
            # Recipient links sender but inbox is still disabled.
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=False, peers=[ROUTINE], revision=1))
            self.assertIn('not accepting', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='m1', body='hello', priority=False)))
            # Self-send and invalid IDs rejected.
            self.assertIn('same bot', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=ROUTINE, id='m1', body='self', priority=False)))
            self.assertTrue((await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='   ', body='hello', priority=False))))
            # Recipient enables inbox.
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=2))
            # Sender with enabled=False still rejects incoming mail.
            self.assertIn('not accepting', await self.call_err(PRIMARY, 'send_peer_mail', dict(
                recipient=ROUTINE, id='x1', body='nope', priority=False)))
            # Third unlinked bot cannot send or read.
            await self.call(THIRD, 'set_peer_inbox', dict(enabled=True, peers=[PRIMARY], revision=1))
            self.assertIn('not accepting', await self.call_err(THIRD, 'send_peer_mail', dict(
                recipient=PRIMARY, id='x2', body='intruder', priority=False)))

            # Quiet mail: stored in DB, zero inbound rows, zero wake calls.
            quiet = await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='A', body='Held message', priority=False))
            self.assertEqual(quiet, dict(id='A', result='queued'))
            primary_inbox = self.identity.routes[PRIMARY].inbox
            self.assertEqual(primary_inbox.db.execute('SELECT count(*) FROM inbound').fetchone()[0], 0)
            target = Endpoint(PRIMARY)
            self.assertIsNone(await primary_inbox.wakes.dispatch(target))
            self.assertEqual(target.calls, [])

            # Urgent mail before webhook registration.
            urgent = await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='B', body='Urgent secret text', priority=True))
            self.assertEqual(urgent, dict(id='B', result='queued; wake pending registration'))
            # Internal inbound wake stub must not contain message body.
            stub, = primary_inbox.db.execute('SELECT body FROM inbound').fetchall()
            self.assertNotIn('Urgent secret text', stub[0])

            # Retry returns pending without adding a second wake; conflicting body/priority rejected.
            self.assertEqual(await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='B', body='Urgent secret text', priority=True)), dict(id='B', result='pending'))
            self.assertIn('different', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='B', body='Different', priority=True)))
            self.assertIn('different', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='B', body='Urgent secret text', priority=False)))
            self.assertEqual(primary_inbox.db.execute('SELECT count(*) FROM inbound').fetchone()[0], 1)

            # Bind webhook and verify next urgent mail returns 'wake queued'.
            self.bind(PRIMARY)
            urgent2 = await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='C', body='Second urgent', priority=True))
            self.assertEqual(urgent2, dict(id='C', result='wake queued'))

        # Restart coordinator and confirm both quiet and urgent survive and wake dispatches once.
        await self.boot()
        primary_inbox = self.identity.routes[PRIMARY].inbox
        target = Endpoint(PRIMARY)
        self.assertEqual(await primary_inbox.wakes.dispatch(target), 0)
        self.assertIsNone(await primary_inbox.wakes.dispatch(target))
        self.assertEqual(len(target.calls), 1)
        receipt = target.receipt()

        async with self.app.router.lifespan_context(self.app):
            # Peer stubs are hidden from pending_wakes, wake_events, unread('peer'), and acknowledge.
            self.assertEqual((await self.call(PRIMARY, 'pending_wakes', {}))['result'], [])
            self.assertEqual((await self.call(PRIMARY, 'wake_events', dict(receipt=receipt)))['result'], [])
            self.assertIn('peer_mail_inbox', await self.call_err(PRIMARY, 'unread', dict(service='peer')))
            stub_seq = primary_inbox.db.execute('SELECT seq FROM inbound LIMIT 1').fetchone()[0]
            self.assertIn('turn completes', await self.call_err(PRIMARY, 'acknowledge', dict(receipt=receipt, seq=stub_seq)))

            # Urgent messages arrive first; quiet waits for the next batch.
            first = await self.call(PRIMARY, 'peer_mail_inbox', {})
            self.assertEqual(first['enabled'], True)
            self.assertEqual([(m['id'], m['priority'], m['body']) for m in first['messages']], [
                ('B', True, 'Urgent secret text'),
                ('C', True, 'Second urgent'),
            ])
            # Sender cannot ack recipient's rows.
            self.assertEqual(await self.call(ROUTINE, 'peer_mail_ack', dict(seqs=[first['messages'][0]['seq']])), dict(changed=0))
            # Recipient acks urgent batch -> bodies cleared, inbound stubs cleared, receipts report 'received'.
            seqs = [m['seq'] for m in first['messages']]
            self.assertEqual(await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=seqs)), dict(changed=2))
            self.assertEqual(await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=seqs)), dict(changed=0))
            bodies = [r[0] for r in primary_inbox.db.execute("SELECT body FROM peer_mail WHERE id IN ('B','C')")]
            self.assertEqual(bodies, [None, None])
            self.assertEqual(primary_inbox.db.execute('SELECT count(*) FROM inbound WHERE NOT acknowledged').fetchone()[0], 0)
            self.assertEqual(await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='B', body='Urgent secret text', priority=True)), dict(id='B', result='received'))

            # Next batch delivers quiet message.
            second = await self.call(PRIMARY, 'peer_mail_inbox', {})
            self.assertEqual([(m['id'], m['priority'], m['body']) for m in second['messages']], [('A', False, 'Held message')])

            # Unlinking keeps honest receipt for already-accepted ID 'A' and blocks new IDs.
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[], revision=3))
            self.assertEqual(await self.call(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='A', body='Held message', priority=False)), dict(id='A', result='pending'))
            self.assertIn('not accepting', await self.call_err(ROUTINE, 'send_peer_mail', dict(
                recipient=PRIMARY, id='D', body='Blocked', priority=False)))
            # Re-linking delivers the still-pending quiet message.
            self.assertEqual((await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages'], [])
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=4))
            resumed = await self.call(PRIMARY, 'peer_mail_inbox', {})
            self.assertEqual([m['id'] for m in resumed['messages']], ['A'])

    async def test_batch_limit_mixed_wake_early_ack_and_revisions(self):
        self.bind(PRIMARY)
        primary_inbox = self.identity.routes[PRIMARY].inbox
        email_account = primary_inbox.box.select('email')['id']
        async with self.app.router.lifespan_context(self.app):
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=1))
            await self.call(ROUTINE, 'set_peer_inbox', dict(enabled=False, peers=[PRIMARY], revision=1))
            # Stale and conflicting revisions rejected; identical revision accepted.
            self.assertEqual(await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=1)), dict(revision=1))
            self.assertIn('Conflicting', await self.call_err(PRIMARY, 'set_peer_inbox', dict(enabled=False, peers=[], revision=1)))
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE, THIRD], revision=2))
            self.assertIn('Stale', await self.call_err(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=1)))

            # Early read & ack cancels pending urgent wake before dispatch.
            await self.call(ROUTINE, 'send_peer_mail', dict(recipient=PRIMARY, id='early', body='read fast', priority=True))
            early_msg, = (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']
            await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=[early_msg['seq']]))
            target = Endpoint(PRIMARY)
            self.assertIsNone(await primary_inbox.wakes.dispatch(target))
            self.assertEqual(target.calls, [])

            # Mixed batch: email + urgent peer mail; peer_mail_ack leaves email intact.
            email_seq = primary_inbox.receive(email_account, 'ev-1', 'email:sender', 'external')
            await self.call(ROUTINE, 'send_peer_mail', dict(recipient=PRIMARY, id='mix', body='internal', priority=True))
            await primary_inbox.wakes.dispatch(target)
            receipt = target.receipt()
            self.assertEqual([m['body'] for m in (await self.call(PRIMARY, 'wake_events', dict(receipt=receipt)))['result']], ['external'])
            self.assertEqual((await self.call(PRIMARY, 'pending_wakes', {}))['result'], [dict(receipt=receipt, state='queued', unread=1)])
            mix_msg, = (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']
            await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=[mix_msg['seq']]))
            self.assertEqual([m['seq'] for m in (await self.call(PRIMARY, 'wake_events', dict(receipt=receipt)))['result']], [email_seq])
            await self.call(PRIMARY, 'acknowledge', dict(receipt=receipt, seq=email_seq))

            # Batch limit: 10 urgent + 2 quiet -> 8 urgent, 2 urgent, 2 quiet.
            for i in range(10):
                await self.call(ROUTINE, 'send_peer_mail', dict(recipient=PRIMARY, id=f'u{i}', body=f'U{i}', priority=True))
            for i in range(2):
                await self.call(ROUTINE, 'send_peer_mail', dict(recipient=PRIMARY, id=f'q{i}', body=f'Q{i}', priority=False))
            b1 = (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']
            self.assertEqual([m['id'] for m in b1], [f'u{i}' for i in range(8)])
            await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=[m['seq'] for m in b1]))
            b2 = (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']
            self.assertEqual([m['id'] for m in b2], ['u8', 'u9'])
            await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=[m['seq'] for m in b2]))
            b3 = (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']
            self.assertEqual([m['id'] for m in b3], ['q0', 'q1'])
            await self.call(PRIMARY, 'peer_mail_ack', dict(seqs=[m['seq'] for m in b3]))

            # Disabling inbox suppresses unsent urgent wake stub while keeping row.
            self.assertEqual(len(target.calls), 1)
            await self.call(ROUTINE, 'send_peer_mail', dict(recipient=PRIMARY, id='muted', body='later', priority=True))
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=False, peers=[ROUTINE], revision=3))
            self.assertIsNone(await primary_inbox.wakes.dispatch(target))
            self.assertEqual(len(target.calls), 1)  # only mix; u0..u9 were acked before dispatch and muted was suppressed
            await self.call(PRIMARY, 'set_peer_inbox', dict(enabled=True, peers=[ROUTINE], revision=4))
            self.assertEqual([m['id'] for m in (await self.call(PRIMARY, 'peer_mail_inbox', {}))['messages']], ['muted'])

    async def test_bun_plugin_wire_roundtrip(self):
        self.bind(PRIMARY)
        mail_ts = Path(__file__).resolve().parents[1] / 'bots/peer.ts'
        script = '''
            import { Database } from 'bun:sqlite';
            import { strict as assert } from 'node:assert';
            const { syncInbox, send, receive, acknowledge } = await import(process.argv[1]);
            const cfg = await Bun.stdin.json();
            function client(token) {
                return {
                    async call(name, args) {
                        const tool = name.slice('coord.'.length);
                        const res = await fetch(`http://127.0.0.1:${cfg.port}/mcp`, {
                            method: 'POST',
                            headers: {
                                Host: 'peer-mail.invalid',
                                Authorization: `Bearer ${token}`,
                                'Content-Type': 'application/json',
                                Accept: 'application/json, text/event-stream',
                            },
                            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
                        });
                        assert.equal(res.status, 200);
                        return (await res.json()).result;
                    },
                };
            }
            function makeDb(inbox, peer) {
                const db = new Database(':memory:');
                db.exec(`CREATE TABLE profile (id INTEGER PRIMARY KEY, name TEXT, instructions TEXT, accounts TEXT, wake TEXT, settings TEXT NOT NULL DEFAULT '{}');
                         CREATE TABLE roster (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE, thread TEXT UNIQUE);`);
                db.run('INSERT INTO profile VALUES (1,?,?,?,?,?)', ['Bot', 'Job.', '', '', JSON.stringify({ inbox })]);
                db.run('INSERT INTO roster (name, thread) VALUES (?,?)', ['Peer', peer]);
                return db;
            }
            const aDb = makeDb(true, cfg.routine), bDb = makeDb(false, cfg.primary);
            const aTools = client(cfg.primaryToken), bTools = client(cfg.routineToken);
            const signal = new AbortController().signal;
            assert.equal(await syncInbox(aDb, aTools, 'coord'), true);
            assert.deepEqual(await send(bDb, cfg.primary, { id: 'q1', body: 'Quiet wire', priority: false }, bTools, signal, 'coord'),
                { id: 'q1', result: 'queued' });
            assert.deepEqual(await send(bDb, cfg.primary, { id: 'u1', body: 'Urgent wire', priority: true }, bTools, signal, 'coord'),
                { id: 'u1', result: 'wake queued' });
            await assert.rejects(send(bDb, cfg.primary, { id: 'u1', body: 'Changed', priority: true }, bTools, signal, 'coord'), /different/);
            const first = await receive(aDb, aTools, 'coord');
            assert.deepEqual(first.batch.map(m => [m.id, m.body]), [['u1', 'Urgent wire']]);
            await acknowledge(aTools, 'coord', first);
            assert.deepEqual(await send(bDb, cfg.primary, { id: 'u1', body: 'Urgent wire', priority: true }, bTools, signal, 'coord'),
                { id: 'u1', result: 'received' });
            const second = await receive(aDb, aTools, 'coord');
            assert.deepEqual(second.batch.map(m => [m.id, m.body]), [['q1', 'Quiet wire']]);
            await acknowledge(aTools, 'coord', second);
            // Simulate a restored clean orb (empty peer_sync, local revision resets to 1 while coordinator is at 1).
            const restored = makeDb(true, cfg.routine);
            assert.equal(await syncInbox(restored, aTools, 'coord'), true);
            console.log('ok');
        '''
        with socket.create_server(('127.0.0.1', 0)) as listener:
            port = listener.getsockname()[1]
            server = uvicorn.Server(uvicorn.Config(self.app, access_log=False, log_level='warning', ws='none'))
            task = asyncio.create_task(server.serve(sockets=[listener]))
            try:
                while not server.started:
                    await asyncio.sleep(0.02)
                proc = await asyncio.create_subprocess_exec(
                    'bun', '-e', script, str(mail_ts),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                )
                payload = json.dumps(dict(
                    port=port, primary=PRIMARY, routine=ROUTINE,
                    primaryToken=self.sign(PRIMARY), routineToken=self.sign(ROUTINE),
                )).encode()
                out, err = await asyncio.wait_for(proc.communicate(payload), timeout=15)
                self.assertEqual(proc.returncode, 0, err.decode())
                self.assertEqual(out.decode().strip(), 'ok')
            finally:
                server.should_exit = True
                await task


if __name__ == '__main__':
    unittest.main()
