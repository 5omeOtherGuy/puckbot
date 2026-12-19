"""Select repository events from signed GitHub webhook bodies."""

import json
from hashlib import sha256
from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator

from accounts import Principal


Kind = Literal['pr-opened','pr-updated','pr-closed','pr-merged','review','pr-comment',
               'issue-opened','issue-closed','issue-comment','ci']


class GitHub(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True, str_min_length=1)

    name: str = Field(pattern=r'^[a-z][a-z0-9-]{0,62}$')
    secret: SecretStr = Field(min_length=32)
    service: Literal['github']
    subject: str = Field(pattern=r'^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}$')
    events: list[Kind] = Field(min_length=1)
    pr: int | None = Field(default=None, gt=0)
    ciBranch: str | None = None
    logins: list[str] | None = Field(default=None, min_length=1)

    @model_validator(mode='after')
    def scope(self) -> Self:
        if self.subject.split('/')[1] in ('.','..'):
            raise ValueError('Specify one GitHub repository')
        if self.pr and any(kind.startswith('issue-') for kind in self.events):
            raise ValueError('An issue cannot match a pull request filter')
        if ('ci' in self.events and not self.pr) != bool(self.ciBranch):
            raise ValueError('Set ciBranch for CI without a pull request number only')
        return self

    def principal(self):
        return Principal('github', json.dumps([self.subject.lower(),self.name,self.pr,self.ciBranch]), self.name)

    def select(self, raw):
        # GitHub signs the body, not the event type or delivery ID headers.
        data = json.loads(raw)
        if not isinstance(data,dict):
            raise ValueError('Expected a GitHub event')
        repository, sender = data.get('repository'), data.get('sender')
        if not isinstance(repository,dict) or not isinstance(sender,dict):
            return None
        name, login = repository.get('full_name'), sender.get('login')
        if (not isinstance(name,str) or name.lower()!=self.subject.lower() or not isinstance(login,str) or not login
                or (self.logins and login.lower() not in {s.lower() for s in self.logins})):
            return None
        action = data.get('action')
        pr, issue, run = data.get('pull_request'), data.get('issue'), data.get('workflow_run')
        comment, review = data.get('comment'), data.get('review')
        if isinstance(run,dict) and action=='completed':
            if self.pr:
                refs = run.get('pull_requests')
                if not isinstance(refs,list) or not any(isinstance(p,dict) and p.get('number')==self.pr for p in refs):
                    return None
            elif run.get('head_branch')!=self.ciBranch:
                return None
            kind, item, number = 'ci', run, run.get('id')
        elif isinstance(pr,dict):
            number = pr.get('number')
            if isinstance(review,dict) and action=='submitted':
                kind, item = 'review', review
            elif isinstance(comment,dict) and action=='created':
                kind, item = 'pr-comment', comment
            elif action=='closed' and type(pr.get('merged')) is bool:
                kind, item = ('pr-merged' if pr['merged'] else 'pr-closed'), pr
            elif action in ('opened','synchronize','reopened'):
                kind, item = ('pr-updated' if action=='synchronize' else 'pr-opened'), pr
            else:
                return None
        elif isinstance(issue,dict):
            number = issue.get('number')
            if isinstance(comment,dict) and action=='created':
                kind, item = ('pr-comment' if 'pull_request' in issue else 'issue-comment'), comment
            elif 'pull_request' not in issue and action in ('opened','closed'):
                kind, item = 'issue-'+action, issue
            else:
                return None
        else:
            return None
        if kind not in self.events or (self.pr and kind!='ci' and self.pr!=number):
            return None
        if type(number) is not int or number<=0:
            raise ValueError('Missing GitHub item number')
        summary = dict(repository=name, event=kind, number=number, sender=login)
        for key in ('html_url','title','state','conclusion','head_branch','head_sha','body'):
            value = item.get(key)
            if isinstance(value,str):
                summary[key] = value[:8000 if key=='body' else 512]
        body = json.dumps(summary,ensure_ascii=False)
        if len(body)>16000:
            raise ValueError('GitHub summary too long')
        final = ':final' if self.pr and kind in ('pr-merged','pr-closed') else ''
        canonical = json.dumps(data,sort_keys=True,separators=(',',':')).encode()
        return sha256(canonical).hexdigest(), f'github:{self.name}:{kind}{final}', body
