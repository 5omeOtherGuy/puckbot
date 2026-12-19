"""Post to a signed thread or a channel explicitly assigned to a routine."""

import asyncio
import re
import time
from hashlib import sha256

import httpx
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from accounts import NotDelivered


class SlackRefused(NotDelivered):
    """Slack declined the reply before posting it."""


class LoginChanged(SlackRefused):
    pass


class SlackLogin(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True)
    user: str = Field(pattern=r'^[UW][A-Z0-9]+$')
    token: SecretStr = Field(min_length=1)
    reports: list[str] = Field(default_factory=list)


class Report(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True)
    routine: str = Field(min_length=1, max_length=100)
    account: str
    channel: str
    post: str = Field(pattern=r'^routine-[0-9a-f]{64}$')
    body: str = Field(max_length=4000, pattern=r'\S')
    at: int


async def deliver(inbox, report):
    binding = inbox.reports.get((report.routine, report.channel))
    if not binding or binding[0] != report.account:
        raise PermissionError('Check the report destination and account')
    inbox.box.select('slack', report.account)
    key = (inbox.thread,report.post,report.channel)
    digest = sha256(report.body.encode()).hexdigest()
    with inbox.db as db:
        claimed = db.execute('''INSERT OR IGNORE INTO slack_reports VALUES(?,?,?,?,?,?, 'unconfirmed')''',
                             (*key,report.routine,report.account,digest)).rowcount
        if not claimed:
            row = db.execute('''SELECT routine,account,digest,state FROM slack_reports
                              WHERE thread=? AND post=? AND channel=?''', key).fetchone()
            if row[:3] != (report.routine,report.account,digest):
                raise ValueError('Conflicting report')
            return row['state']
        if abs(report.at - time.time()*1000) > 300000:
            raise PermissionError('Check the report timestamp')
    try:
        await asyncio.to_thread(binding[1].post, report.body)
        state = 'sent'
    except LoginChanged:
        state = 'needs_auth'
    except SlackRefused:
        state = 'refused'
    except RuntimeError:
        return 'unconfirmed'
    with inbox.db as db:
        db.execute('UPDATE slack_reports SET state=? WHERE thread=? AND post=? AND channel=?', (state,*key))
    return state


class Slack:
    def __init__(self, team, channel, login):
        self.team = team
        self.channel = channel
        self.login = login

    def accepts(self, address):
        return bool(re.fullmatch(rf'slack:{self.channel}:\d+\.\d+', address))

    def client(self):
        return httpx.Client(base_url='https://slack.com/api/', timeout=10, trust_env=False,
                            headers={'Authorization': 'Bearer ' + self.login.token.get_secret_value()})

    def verify(self, client):
        try:
            auth = client.post('auth.test').raise_for_status().json()
            if not (isinstance(auth, dict) and auth.get('ok') is True and auth.get('team_id') == self.team
                    and auth.get('user_id') == self.login.user):
                raise LoginChanged('Slack account changed')
            info = client.get('conversations.info', params={'channel': self.channel}).raise_for_status().json()
            channel = info.get('channel') if isinstance(info, dict) else None
            if not (isinstance(channel, dict) and info.get('ok') is True and channel.get('id') == self.channel
                    and channel.get('is_member') is True and channel.get('is_archived') is False):
                raise SlackRefused('Slack channel is unavailable')
        except (httpx.HTTPError, ValueError):
            raise SlackRefused('Could not verify Slack access') from None

    def check(self):
        with self.client() as client:
            self.verify(client)

    def send(self, draft):
        _, channel, timestamp = draft.destination.split(':')
        if channel != self.channel:
            raise SlackRefused('Slack channel changed')
        message_id = self.post(draft.body, timestamp)
        return dict(sender=draft.sender, destination=draft.destination, body=draft.body, message_id=message_id)

    def post(self, body, timestamp=None):
        with self.client() as client:
            self.verify(client)
            message = dict(channel=self.channel, text=body, mrkdwn=False, unfurl_links=False, unfurl_media=False)
            if timestamp:
                message['thread_ts'] = timestamp
            try:
                reply = client.post('chat.postMessage', json=message).raise_for_status().json()
            except (httpx.HTTPError, ValueError):
                raise RuntimeError('Check Slack before retrying') from None
        if isinstance(reply, dict) and reply.get('ok') is False and reply.get('error') in ('invalid_auth','token_revoked'):
            raise LoginChanged('Reconnect Slack')
        if isinstance(reply, dict) and reply.get('ok') is False and reply.get('error') in {
                'channel_not_found','not_in_channel','is_archived',
                'missing_scope','thread_not_found','msg_too_long','no_text','restricted_action'}:
            raise SlackRefused('Slack refused this reply')
        if not (isinstance(reply, dict) and reply.get('ok') is True and reply.get('channel') == self.channel
                and isinstance(reply.get('ts'), str) and reply['ts']):
            raise RuntimeError('Slack delivery unconfirmed')
        return reply['ts']
