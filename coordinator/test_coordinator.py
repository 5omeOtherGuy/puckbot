"""Drive the coordinator service over TCP with signed fixtures and the real plugin's registration."""

import asyncio
import hmac
import json
import secrets
import socket
import tempfile
import time
import unittest
from contextlib import ExitStack
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

import httpx

from coordinator import Config, build, serve
from synthetic import PRIMARY, ROUTINE, SCRATCH, PROJECT_IDS
from mailbox_reader import Mailbox


def config():
    return dict(origin='https://inbox.invalid', owner='owner', bots=[
        dict(thread=PRIMARY, project=PROJECT_IDS[PRIMARY], secret=secrets.token_hex(32), sources=[
            dict(name='team', service='slack', subject='T2', channel='C3', secret=secrets.token_hex(16)),
            dict(name='mail', service='email', subject='mailbox-1', secret=secrets.token_hex(32)),
            dict(name='call', service='voice', subject='switch-5', secret=secrets.token_hex(32)),
        ]),
        dict(thread=ROUTINE, project=PROJECT_IDS[ROUTINE], secret=secrets.token_hex(32), sources=[
            dict(name='other', service='email', subject='mailbox-1', secret=secrets.token_hex(32)),
        ]),
    ])


async def publish(client, source, event, *, name=None, offset=0):
    data = json.dumps(event).encode()
    ts = str(int(time.time()) + offset)
    target = name or source['name']
    slack = source['service'] == 'slack'
    prefix = 'v0' if slack else 'v1'
    signed = f'v0:{ts}:' if slack else f'v1:{source["name"]}:{ts}:'
    sig = hmac.digest(source['secret'].encode(), signed.encode() + data, 'sha256').hex()
    service = 'Slack' if slack else 'Bot'
    headers = {f'X-{service}-Request-Timestamp': ts, f'X-{service}-Signature': prefix + '=' + sig,
               'Host': 'inbox.invalid', 'Content-Type': 'application/json'}
    return await client.post('/events/' + target, headers=headers, content=data)


async def slack_filters():
    settings = config()
    team = settings['bots'][0]['sources'][0]
    message = dict(type='message',channel='C3',ts='11.25',thread_ts='10.02',user='U2',text='Three PARCELS')
    reaction = dict(type='reaction_added',user='U7',reaction='eyes',item=dict(type='message',channel='C3',ts='19.43'))
    trials = [
        ('mention', 'C3', [message, message | dict(type='app_mention',text='Check count')]),
        (dict(keyword='parcels'), '*', [message | dict(channel='D1'), message | dict(channel='G1',channel_type='mpim'),
                                        message | dict(text='No match'), message | dict(channel='C9')]),
        (dict(reaction='eyes',user='U7'), 'C3', [reaction | dict(user='U8'),reaction | dict(reaction='wave'),
             reaction | dict(type='reaction_removed'),reaction | dict(item=reaction['item'] | dict(channel='C2')),reaction]),
    ]
    codes = []
    with tempfile.TemporaryDirectory(dir=SCRATCH,prefix='bot-slack-') as folder:
        for index,(match,channel,events) in enumerate(trials):
            team.update(match=match,channel=channel)
            with build(Path(folder),Config.model_validate(settings)) as (identity,app):
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url=identity.origin) as client:
                    for n,event in enumerate(events):
                        payload = dict(type='event_callback',team_id='T2',event_id=f'{index}-{n}',event=event)
                        codes.append((await publish(client,team,payload)).status_code)
                    codes.append((await publish(client,team,payload)).status_code)
                items = identity.routes[PRIMARY].inbox.pending('slack')
        return codes, [[m['address'],m['body']] for m in items]


class Coordinator(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bot-channel-')))
        self.config = config()
        self.stack = self.enterContext(ExitStack())
        self.open()

    def open(self):
        self.stack.close()
        self.identity, self.app = self.stack.enter_context(build(self.root, Config.model_validate(self.config)))
        self.bot, self.peer = self.identity.routes.values()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=self.identity.origin)
        self.addAsyncCleanup(self.client.aclose)

    async def post(self, source, event, *, name=None, offset=0, client=None):
        return await publish(client or self.client, source, event, name=name, offset=offset)

    async def test_signed_sources_do_not_cross_accounts(self):
        team, mail, voice = self.config['bots'][0]['sources']
        event = dict(event='a', address='email:sender', body='fixture')
        self.assertEqual((await self.post(mail, event, name='other')).status_code, 401)
        self.assertEqual((await self.post(mail, event, offset=-360)).status_code, 401)
        self.assertEqual((await self.post(mail, event | dict(thread=ROUTINE))).status_code, 400)
        self.assertEqual((await self.post(voice, event)).status_code, 400)
        self.assertEqual((await self.post(mail, event | dict(body='x'*70000))).status_code, 413)
        for _ in range(2):
            self.assertEqual((await self.post(mail, event)).status_code, 202)
        self.assertEqual((await self.post(mail, event | dict(body='different'))).status_code, 409)
        self.assertEqual((await self.post(voice, event | dict(address='voice:id'))).status_code, 202)
        verify = await self.post(team, dict(type='url_verification', challenge='sample'))
        self.assertEqual(verify.json(), {'challenge': 'sample'})
        msg = dict(type='message', channel='C3', ts='11.25', thread_ts='10.02', user='U2', text='hi')
        slack = dict(type='event_callback', team_id='T2', event_id='Ev1', event=msg)
        for change in [dict(team_id='T9'), dict(event=msg | {'channel':'D8'}), dict(event=msg | {'bot_id':'B1'})]:
            await self.post(team, slack | change)
        self.assertFalse(self.bot.inbox.pending('slack'))
        self.assertEqual((await self.post(team, slack)).status_code, 202)
        self.open()
        self.assertEqual(self.peer.inbox.pending('email'), [])
        self.assertEqual([m['body'] for m in self.bot.inbox.pending('email')], ['fixture'])
        self.assertEqual([m['address'] for m in self.bot.inbox.pending('slack')], ['slack:C3:10.02'])
        self.assertEqual([m['address'] for m in self.bot.inbox.pending('voice')], ['voice:id'])
        self.config['bots'][0]['sources'].remove(mail)
        self.open()
        self.assertFalse(self.bot.inbox.pending('email'))
        self.config['owner'] = 'someone-else'
        with self.assertRaises(ValueError):
            self.open()

    async def test_listener_scope(self):
        codes, inbox = await slack_filters()
        self.assertEqual(codes, [204,202,202,204,204,204,202,202,204,204,204,204,202,202])
        self.assertEqual(inbox, [['slack:C3:10.02','U2: Check count'],['slack:C9:10.02','U2: Three PARCELS'],
                                 ['slack:C3:19.43','U7: reacted :eyes:']])
        team, mail, _ = self.config['bots'][0]['sources']
        for source, change in [(team,dict(match=dict(reaction='eyes',keyword='ship'))),
                               (team,dict(match=dict(keyword=' '))), (mail,dict(match='mention'))]:
            with self.assertRaises(ValueError):
                from coordinator import Source
                Source.model_validate(source | change)

    async def test_github_scope(self):
        from github_listener import GitHub
        source = dict(service='github', name='build', subject='demo/print', secret=secrets.token_hex(32), events=['ci'])
        for change in [{}, dict(subject='*/print',pr=1), dict(pr=1,ciBranch='other'), dict(pr=1,events=['issue-opened']),
                       dict(events=[]), dict(pr=1,logins=[]), dict(events=['unknown'])]:
            with self.assertRaises(ValueError):
                GitHub.model_validate(source | change)
        watch = GitHub.model_validate(source | dict(pr=42,events=['pr-closed','ci']))
        base = dict(repository=dict(full_name='demo/print'),sender=dict(login='editor'))
        def select(**change):
            return watch.select(json.dumps(base | change).encode())
        self.assertIsNone(select(action='closed',pull_request=dict(number=42,merged=True)))
        self.assertEqual(select(action='closed',pull_request=dict(number=42,merged=False))[1],'github:build:pr-closed:final')
        refs = [dict(number=11),dict(number=42)]
        self.assertEqual(select(action='completed',workflow_run=dict(id=91,pull_requests=refs))[1],'github:build:ci')
        watch = GitHub.model_validate(source | dict(events=['issue-opened','issue-comment']))
        self.assertEqual(select(action='opened',issue=dict(number=3))[1],'github:build:issue-opened')
        self.assertIsNone(select(action='created',issue=dict(number=3,pull_request={}),comment=dict(body='PR')))
        self.assertEqual(select(action='created',issue=dict(number=3),comment=dict(body='issue'))[1],'github:build:issue-comment')

    async def test_webhook_is_tied_to_one_route_and_cannot_reply(self):
        stock = dict(name='stock', service='webhook', subject='stockroom', secret=secrets.token_hex(32))
        self.config['bots'][0]['sources'].append(stock)
        self.open()
        event = dict(address='webhook:stock',event='delivery-12',body='quantity: 17')
        self.assertEqual((await self.post(stock, event, name='other')).status_code, 401)
        for address in ('email:stock', 'webhook:other', 'voice:stock'):
            self.assertEqual((await self.post(stock, event | dict(address=address))).status_code, 400)
        self.assertEqual((await self.post(stock, event)).status_code, 202)
        self.open()
        self.assertEqual((await self.post(stock, event)).status_code, 202)
        self.assertEqual((await self.post(stock, event | dict(body='changed'))).status_code, 409)
        self.assertFalse(self.peer.inbox.pending('webhook'))
        item, = self.bot.inbox.pending('webhook')
        self.assertEqual(item['body'],event['body'])
        with self.assertRaises(PermissionError):
            self.bot.inbox.finish(item['seq'], 'automatic reply')
        self.assertTrue(self.bot.inbox.finish(item['seq']))
        self.assertFalse(self.bot.inbox.replies())

    async def test_duplicate_configuration_fails_closed(self):
        for field in ('thread', 'project', 'secret'):
            data = config()
            data['bots'][1][field] = data['bots'][0][field]
            with self.assertRaises(ValueError):
                Config.model_validate(data)
        for field in ('name', 'secret'):
            data = config()
            data['bots'][1]['sources'][0][field] = data['bots'][0]['sources'][1][field]
            with self.assertRaises(ValueError):
                Config.model_validate(data)

    def test_mail_needs_dmarc_or_aligned_authentication(self):
        box = Mailbox(host='imap.example.org', username='owner@example.org', password='p', authserv_id='mx.example.org',
                      sender_pattern=r'(?i)@(client\.example|nodmarc\.example)$')

        def read(sender, results):
            raw = f'Authentication-Results: mx.example.org; {results}\r\nFrom: {sender}\r\nSubject: S\r\n\r\nHi\r\n'
            return box.message(raw.encode())
        aligned = 'dkim=pass header.i=@mail.nodmarc.example; spf=none smtp.mailfrom=x@nodmarc.example'
        self.assertEqual(read('a@client.example', 'dkim=pass header.d=other.example; dmarc=pass header.from=client.example')[0],
                         'email:a@client.example')
        self.assertTrue(read('a@nodmarc.example', aligned))
        self.assertTrue(read('a@nodmarc.example', 'spf=pass smtp.mailfrom=bounce@nodmarc.example; dmarc=bestguesspass'))
        for sender, results in [('a@nodmarc.example', aligned + '; dmarc=fail header.from=nodmarc.example'),
                                ('a@nodmarc.example', 'spf=pass smtp.mailfrom=x@evilnodmarc.example; dkim=pass header.d=evil.example'),
                                ('a@nodmarc.example', 'dkim=fail header.d=nodmarc.example'),
                                ('a@other.example', 'dkim=pass header.d=other.example; dmarc=pass')]:
            self.assertIsNone(read(sender, results), results)

    async def test_plugin_enrollment_starts_durable_dispatch(self):
        module = Path(__file__).resolve().parents[1] / 'bots/inbox.ts'
        hook = dict(owner='owner', thread=PRIMARY, secret=self.config['bots'][0]['secret'],
                    url='https://ampcode.com/fixture/' + secrets.token_hex(16))
        process = await asyncio.create_subprocess_exec('bun', '-e', '''
            const {bindInbox} = await import(process.argv[1]);
            await bindInbox({call:async (name, input) => {
                if (name !== 'inbox.bind_wake') throw Error('wrong route');
                process.stdout.write(input.envelope);
                return {structuredContent:{bound:true}};
            }}, 'inbox', await Bun.stdin.json());
        ''', str(module), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        sealed, _ = await process.communicate(json.dumps(hook).encode())
        self.assertEqual(process.returncode, 0)
        self.assertFalse(hook['url'].encode() in sealed or hook['secret'].encode() in sealed)
        mail = self.config['bots'][0]['sources'][1]
        event = dict(event='1', address='email:sender', body='message one')
        self.assertEqual((await self.post(mail, event)).status_code, 202)
        self.bot.registration.bind(sealed.decode())
        self.open()
        calls = asyncio.Queue()
        loop = asyncio.get_running_loop()
        with patch('wakes.HTTPSConnection') as connection, socket.create_server(('127.0.0.1', 0)) as listener:
            conn = connection.return_value
            conn.getresponse.return_value.status = 200
            conn.getresponse.return_value.getheader.return_value = ''
            conn.request.side_effect = lambda *args: loop.call_soon_threadsafe(calls.put_nowait, args)
            port = listener.getsockname()[1]
            import uvicorn
            server = uvicorn.Server(uvicorn.Config(self.app, access_log=False, log_level='warning', ws='none'))
            async with asyncio.TaskGroup() as group:
                group.create_task(serve(self.identity, server, sockets=[listener]))
                try:
                    async with asyncio.timeout(10):
                        async with httpx.AsyncClient(base_url=f'http://127.0.0.1:{port}', trust_env=False) as client:
                            one = await calls.get()
                            self.assertEqual((await self.post(mail, event, client=client)).status_code, 202)
                            second = event | dict(event='2', body='message two')
                            self.assertEqual((await self.post(mail, second, client=client)).status_code, 202)
                            two = await calls.get()
                        for (_, path, body, headers), expected in [(one,'message one'), (two,'message two')]:
                            self.assertTrue(hook['url'].endswith(path))
                            self.assertEqual(set(json.loads(body)), {'at','nonce'})
                            digest = hmac.digest(hook['secret'].encode(), PRIMARY.encode()+b'\n'+body, 'sha256').hex()
                            self.assertTrue(hmac.compare_digest(digest, headers['x-bot-signature']))
                            receipt = sha256(json.loads(body)['nonce'].encode()).hexdigest()
                            self.assertEqual([r['body'] for r in self.bot.inbox.wakes.messages(receipt)], [expected])
                            self.assertFalse(self.peer.inbox.wakes.messages(receipt))
                finally:
                    server.should_exit = True
            self.assertTrue(calls.empty())
        self.open()
        self.assertEqual([b['unread'] for b in self.bot.inbox.wakes.pending()], [1,1])
