"""Drive MCP over loopback and in-process HTTP. The issuer, accounts and receiver are synthetic."""

import asyncio
import json
import secrets
import socket
import sqlite3
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from connector import ISSUER, Registration, WorkloadIdentity, application
from synthetic import PRIMARY, PROJECT_IDS, ROUTINE, SCRATCH
from inbox_probe import probe, server
from test_wakes import Endpoint
from timers import Timers

ORIGIN = 'https://connector.invalid:8443'
PRIMARY_PROJECT, ROUTINE_PROJECT = PROJECT_IDS[PRIMARY], PROJECT_IDS[ROUTINE]
JOB_A, JOB_B = 'job-a', 'job-b'
TOOLS = {'senders', 'unread', 'prepare_mail', 'wake_events', 'acknowledge'}


class Connector(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.signer = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.other = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    async def asyncSetUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bots-http-')))
        await self.boot(JOB_A)
        self.box = self.identity.routes[JOB_A].inbox.box
        self.peer = self.identity.routes[JOB_B].inbox.box
        self.account, self.second = [r['id'] for r in self.box.choices('email')]
        self.other_account = self.peer.select('email')['id']

    async def boot(self, primary_job, *, workspace=None):
        db = sqlite3.connect(self.root / 'bot.db')
        self.addCleanup(db.close)
        self.identity = probe(db, self.root, 'owner', primary_job, JOB_B, ORIGIN, workspace=workspace)
        key = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.signer.public_key()))
        self.identity.keys.fetch_data = lambda: {'keys': [dict(key, kid='fixture', alg='RS256')]}
        self.app = application(self.identity)
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN,
            headers={'Accept': 'application/json, text/event-stream'},
        ))

    def sign(self, *, other=False, **claims):
        now = int(time.time())
        data = dict(iss=ISSUER, aud=ORIGIN, jti=uuid4().hex,
                    exp=now+300, iat=now, token_use='mcp', thread_id=JOB_A, user_id='owner',
                    project_id=PRIMARY_PROJECT, thread_visibility='private', thread_multiplayer=False,
                    thread_non_owner_can_influence=False) | claims
        data.setdefault('sub', f"project:{data['project_id']}:user:{data['user_id']}:thread:{data['thread_id']}")
        return jwt.encode(data, self.other if other else self.signer, algorithm='RS256', headers={'kid': 'fixture'})

    async def request(self, name=None, args=None, **claims):
        signed = self.sign(**claims)
        body = dict(jsonrpc='2.0', id=1, method='tools/list')
        if name:
            body.update(method='tools/call', params=dict(name=name, arguments=args))
        response = await self.client.post('/mcp', headers={'Authorization': 'Bearer ' + signed}, json=body)
        self.assertFalse(signed in response.text)
        return response

    async def test_only_bound_private_workloads_can_discover_tools(self):
        async with self.app.router.lifespan_context(self.app):
            await self.check_workloads()

    async def test_personal_project_in_an_active_workspace(self):
        await self.boot(JOB_A, workspace='team')
        subject = f'workspace:team:project:{PRIMARY_PROJECT}:user:owner:thread:{JOB_A}'
        async with self.app.router.lifespan_context(self.app):
            ok = await self.request(workspace_id='team', sub=subject)
            self.assertEqual(ok.status_code, 200)
            for claims in [{}, {'workspace_id': 'team'}, {'sub': subject},
                           {'workspace_id': 'elsewhere', 'sub': subject.replace('team:', 'elsewhere:')}]:
                self.assertEqual((await self.request(**claims)).status_code, 401)

    async def check_workloads(self):
        response = await self.request()
        self.assertEqual(response.status_code, 200)
        tools = response.json()['result']['tools']
        self.assertEqual({t['name'] for t in tools}, TOOLS)
        for invalid in [
            {'other': True}, {'exp': int(time.time()) - 1}, {'exp': int(time.time()) + 650},
            {'aud': ORIGIN + '/mcp'}, {'aud': [ORIGIN]}, {'iss': 'https://example.invalid'},
            {'user_id': 'other'}, {'thread_id': JOB_B}, {'thread_id': PRIMARY}, {'workspace_id': 'other'},
            {'sub': f'project:{PRIMARY_PROJECT}:user:owner:thread:{JOB_B}'}, {'jti': ''},
            {'project_id': None}, {'token_use': 'exchanged'}, {'thread_visibility': 'public_unlisted'},
            {'thread_multiplayer': True}, {'thread_non_owner_can_influence': True}, {'thread_multiplayer': None},
        ]:
            with self.subTest(field=next(iter(invalid))):
                self.assertEqual((await self.request(**invalid)).status_code, 401)

    async def test_one_active_job_per_bot(self):
        first, second = self.identity.routes.values()
        for extra in (replace(first, caller='replacement'), replace(second, caller=first.caller)):
            with self.assertRaises(ValueError):
                WorkloadIdentity(ORIGIN, [first, extra])
        async with self.app.router.lifespan_context(self.app):
            await self.check_inboxes()
        self.box.db.close()
        await self.boot('replacement')
        async with self.app.router.lifespan_context(self.app):
            self.assertEqual((await self.request('unread', {'service': 'email'})).status_code, 401)
            result = await self.request('senders', {'service': 'email'}, thread_id='replacement')
            senders = result.json()['result']['structuredContent']['result']
            self.assertEqual([s['id'] for s in senders], [self.account, self.second])
            new = self.identity.routes['replacement'].inbox
            self.assertEqual(new.thread, PRIMARY)
            self.assertEqual(list(new.box.pending()), ['draft-47'])
            self.assertEqual(len(new.pending('email')), 2)

    async def test_only_the_recipient_can_read_and_acknowledge_a_wake(self):
        target = Endpoint()
        channel = self.identity.routes[JOB_A].inbox
        await channel.wakes.dispatch(target)
        request = {'receipt': target.receipt()}
        peer = dict(thread_id=JOB_B, project_id=ROUTINE_PROJECT)

        async def call(name, args, **caller):
            response = await self.request(name, args, **caller)
            return response.json()['result']['structuredContent']

        async with self.app.router.lifespan_context(self.app):
            messages = (await call('wake_events', request))['result']
            self.assertEqual([m['body'] for m in messages], ['violet', 'yellow'])
            self.assertEqual((await call('wake_events', request, **peer))['result'], [])
            ack = dict(request, seq=messages[1]['seq'])
            self.assertFalse((await call('acknowledge', ack, **peer))['changed'])
            self.assertFalse((await call('acknowledge', dict(ack, receipt='wrong')))['changed'])
            self.assertTrue((await call('acknowledge', ack))['changed'])
            self.assertFalse((await call('acknowledge', ack))['changed'])
            self.assertEqual((await call('wake_events', request))['result'], messages[:1])
            self.assertEqual(channel.replies(), [])

    async def test_acknowledge_cannot_drop_a_pending_voice_answer(self):
        inbox = self.identity.routes[JOB_A].inbox
        relay = self.box.provider.connect(self.box, 'live', 'voice')
        one_way = self.box.provider.connect(self.box, 'memo', 'voice')
        inbox.voice_returns.add(relay)
        call = inbox.receive(relay, 'q', 'voice:call', 'What is the count?')
        memo = inbox.receive(one_way, 'info', 'voice:memo', 'Received.')
        target = Endpoint()
        await inbox.wakes.dispatch(target)
        async with self.app.router.lifespan_context(self.app):
            wake = await self.request('wake_events', dict(receipt=target.receipt()))
            events = wake.json()['result']['structuredContent']['result']
            self.assertEqual([(m['seq'], m.get('voice_return')) for m in events if m['service'] == 'voice'],
                             [(call, True), (memo, False)])
            args = dict(receipt=target.receipt(), seq=call)
            response = await self.request('acknowledge', args)
            self.assertTrue(response.json()['result']['isError'])
            self.assertFalse(inbox.voice_status(relay, 'voice:call', 'q')['done'])
            response = await self.request('acknowledge', args | dict(seq=memo))
            self.assertTrue(response.json()['result']['structuredContent']['changed'])
            self.assertEqual([item['seq'] for item in inbox.pending('voice')], [call])

    async def test_registration_is_private_and_survives_restart(self):
        from base64 import b64encode
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.hazmat.primitives.kdf.hkdf import HKDF
        from cryptography.hazmat.primitives.hashes import SHA256

        key = secrets.token_hex(32)
        route = self.identity.routes.pop(JOB_A)
        slot = Registration(route.inbox, 'owner', key)
        slot.timers = Timers(route.inbox)
        with self.assertRaises(ValueError):
            replace(route, registration=slot)
        self.identity.routes[PRIMARY] = replace(route, caller=PRIMARY, registration=slot)
        self.app = application(self.identity)
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN,
            headers={'Accept': 'application/json, text/event-stream'},
        ))
        self.assertIsNone(slot.target)
        suffix = secrets.token_hex(32)
        url = 'https://ampcode.com/fake/' + suffix

        def seal(value, caller=PRIMARY):
            iv = secrets.token_bytes(12)
            aes = HKDF(SHA256(), 32, None, b'amp-bot-registration-v1').derive(key.encode())
            return b64encode(iv + AESGCM(aes).encrypt(iv, value.encode(), f'owner\n{caller}'.encode())).decode()

        async def register(envelope, **scope):
            scope.setdefault('thread_id', PRIMARY)
            response = await self.request('bind_wake', {'envelope': envelope}, **scope)
            self.assertFalse(suffix in response.text or key in response.text)
            return response.json()['result'].get('structuredContent')

        async with self.app.router.lifespan_context(self.app):
            for invalid in ['bad', seal(url, JOB_B), seal('https://example.invalid/test')]:
                self.assertIsNone(await register(invalid))
            self.assertIsNone(await register(seal(url), thread_id=JOB_B, project_id=ROUTINE_PROJECT))
            self.assertIsNone(slot.target)
            alarm = dict(timer='a'*32, revision=1, deadline=60000)
            closed = await self.request('set_timer', alarm, thread_id=PRIMARY)
            self.assertTrue(closed.json()['result']['isError'])
            for _ in range(2):
                self.assertEqual(await register(seal(url)), {'bound': True})
            self.assertIsNone(await register(seal(url + '/other')))
            target = Endpoint()
            await route.inbox.wakes.dispatch(target)
            result = await self.request('pending_wakes', {}, thread_id=PRIMARY)
            self.assertEqual(result.json()['result']['structuredContent']['result'],
                             [dict(receipt=target.receipt(), state='queued', unread=2)])
            other = await self.request('set_timer', alarm, thread_id=JOB_B, project_id=ROUTINE_PROJECT)
            self.assertTrue(other.json()['result']['isError'])
            for fields in [alarm, alarm | dict(revision=2,deadline=None)]:
                ok = await self.request('set_timer', fields, thread_id=PRIMARY)
                self.assertEqual(ok.json()['result']['structuredContent'], {'revision': fields['revision']})
            stale = await self.request('set_timer', alarm, thread_id=PRIMARY)
            self.assertTrue(stale.json()['result']['isError'])
            self.assertIsNone(slot.timers.dispatch())
            self.assertFalse(route.inbox.pending('clock'))
        self.box.db.close()
        self.assertFalse(suffix.encode() in (self.root / 'bot.db').read_bytes())
        await self.boot(PRIMARY)
        restored = Registration(self.identity.routes[PRIMARY].inbox, 'owner', key)
        self.assertTrue(restored.target.path.endswith(suffix))
        self.assertEqual(restored.target.thread, PRIMARY)
        with self.assertRaises(ValueError):
            Registration(self.identity.routes[PRIMARY].inbox, 'owner', secrets.token_hex(32))

    async def test_two_clients_over_loopback(self):
        listener = self.enterContext(socket.create_server(('127.0.0.1', 0)))
        host, port = listener.getsockname()
        instance = server(self.identity, port)

        async def read(job, project):
            headers = {'Host': 'connector.invalid:8443', 'Authorization': 'Bearer ' + self.sign(thread_id=job, project_id=project)}
            async with httpx.AsyncClient(headers=headers, trust_env=False) as client:
                async with streamable_http_client(f'http://{host}:{port}/mcp', http_client=client) as (rx, tx, _):
                    async with ClientSession(rx, tx) as session:
                        await session.initialize()
                        tools = await session.list_tools()
                        self.assertEqual({t.name for t in tools.tools}, TOOLS)
                        items = await session.call_tool('unread', {'service': 'email'})
                        return [r['body'] for r in items.structuredContent['result']]

        async with asyncio.TaskGroup() as group:
            group.create_task(instance.serve(sockets=[listener]))
            try:
                async with asyncio.timeout(15):
                    results = await asyncio.gather(read(JOB_A, PRIMARY_PROJECT), read(JOB_B, ROUTINE_PROJECT))
                self.assertEqual(results, [['violet', 'yellow'], ['green']])
                self.assertEqual(self.peer.thread, ROUTINE)
            finally:
                instance.should_exit = True

    async def check_inboxes(self):
        first, second, filtered = await asyncio.gather(
            self.request('unread', {'service': 'email'}),
            self.request('unread', {'service': 'email'}, thread_id=JOB_B, project_id=ROUTINE_PROJECT),
            self.request('unread', {'service': 'email', 'account': self.second}),
        )
        for response, expected in [(first, ['violet', 'yellow']), (second, ['green']), (filtered, ['yellow'])]:
            self.assertEqual([r['body'] for r in response.json()['result']['structuredContent']['result']], expected)
        draft = dict(request='draft-47', account=self.second, sender='b', destination='receiver-b', subject='Test', body='hi')
        for change in [dict(account=self.other_account), dict(sender='a'), dict(destination='receiver-a')]:
            result = await self.request('prepare_mail', draft | change)
            self.assertTrue(result.json()['result']['isError'])
        self.assertFalse(self.box.pending())
        for _ in range(2):
            result = await self.request('prepare_mail', draft)
            self.assertEqual(result.json()['result']['structuredContent'], dict(request='draft-47', state='pending'))
        self.assertEqual(list(self.box.pending()), ['draft-47'])
        self.assertFalse(self.peer.pending())
        self.assertFalse(self.box.provider.sent)
