const refresh = document.querySelector('#refresh')
const main = document.querySelector('main')
const notice = document.querySelector('#status')

function add(parent, tag, text = '') {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
}

function card(section, thread, item) {
    const article = add(section, 'article')
    const actions = document.createElement('div')
    actions.className = 'actions'
    const error = document.createElement('p')
    error.setAttribute('role', 'alert')
    function button(title, payload, style = '') {
        const button = add(actions, 'button', title)
        button.className = style
        button.onclick = async () => {
            const controls = article.querySelectorAll('button,textarea,input')
            controls.forEach(control => control.disabled = true)
            error.textContent = ''
            try {
                const response = await fetch('/cards', {
                    method:'POST', headers:{'Content-Type':'application/json','X-Owner-Desk':'1'},
                    body:JSON.stringify({thread, id:item.id, ...payload()}),
                })
                const message = await response.json()
                if (!response.ok) {
                    error.textContent = message
                    return
                }
                article.remove()
                if (!section.querySelector('article')) section.remove()
                notice.textContent = message + (main.childElementCount ? '' : ' No more requests.')
                const next = main.querySelector('button') || refresh
                next.focus({preventScroll:true})
            } catch {
                error.textContent = 'Connection lost. Refresh to check the result before trying again.'
            } finally {
                controls.forEach(control => control.disabled = false)
            }
        }
    }
    const discard = () => button('Discard', () => ({action:'discard'}), 'danger')
    switch (item.kind) {
        case 'draft': {
            const slack = item.service === 'slack'
            add(article, 'h3', slack ? 'Review Slack reply' : 'Review email')
            const info = add(article, 'dl')
            for (const [key, value] of [['From',item.sender],[slack ? 'Thread' : 'To',item.destination],['File',item.attachment]]) {
                if (value) {
                    add(info, 'dt', key)
                    add(info, 'dd', value)
                }
            }
            let subject
            if (!slack) {
                subject = add(add(article, 'label', 'Subject'), 'input')
                subject.value = item.subject
                subject.maxLength = 512
            }
            const body = add(add(article, 'label', 'Message'), 'textarea')
            body.value = item.body
            body.maxLength = slack ? 4000 : 12000
            let remember
            if (!slack && !item.attachment) {
                const option = add(article, 'label')
                option.className = 'remember'
                remember = add(option, 'input')
                remember.type = 'checkbox'
                add(option, 'span', `Skip review when I request mail from ${item.sender} to ${item.destination} through this desk. Bot drafts still need review.`)
            }
            button(slack ? 'Reply in thread' : 'Send email', () => ({action:'send', subject:subject?.value ?? '', body:body.value, remember:!!remember?.checked}), 'primary')
            discard()
            break
        }
        case 'choice':
            add(article, 'h3', item.prompt)
            for (const choice of item.options) button(choice, () => ({action:'choice', choice}))
            button('Skip', () => ({action:'choice', choice:'skipped'}), 'danger')
            break
        case 'connect': {
            const accounts = Object.entries(item.options)
            const choose = accounts.length > 1
            add(article, 'h3', choose ? 'Choose an email account' : 'Check email connection')
            add(article, 'p', choose ? 'Verify the account to use. No email will be sent.' :
                `Verify that ${accounts[0][1]} can sign in. No email will be sent.`)
            for (const [choice, sender] of accounts) {
                const sameAddress = accounts.some(([id, address]) => id !== choice && address === sender)
                const label = sameAddress ? `${sender} (${choice.slice(-8)})` : sender
                button(choose ? label : 'Verify connection', () => ({action:'connect', choice}), choose ? '' : 'primary')
            }
            break
        }
        case 'calendar': {
            add(article, 'h3', `Add to ${item.calls[0].calendar}`)
            add(article, 'p', 'No invitations will be sent. This request expires after 20 minutes.')
            const fields = item.calls.map(call => {
                const start = new Date(call.start)
                const end = new Date(call.end)
                const date = new Intl.DateTimeFormat(undefined, {
                    day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit',
                    second:start.getUTCSeconds() || end.getUTCSeconds() ? '2-digit' : undefined,
                    timeZone:'UTC', hourCycle:'h23',
                })
                const group = add(article, 'section')
                add(group, 'strong', `${date.formatRange(start, end)} UTC`)
                const title = add(add(group, 'label', 'Title'), 'input')
                title.value = call.title
                title.maxLength = 256
                const notes = add(add(group, 'label', 'Notes'), 'textarea')
                notes.value = call.notes
                notes.maxLength = 2000
                return {title, notes}
            })
            button(fields.length === 1 ? 'Save event' : `Save ${fields.length} events`, () => ({
                action:'save_calendar', edits:fields.map(({title, notes}) => ({title:title.value, notes:notes.value})),
            }), 'primary')
            button('Decline', () => ({action:'deny', tool:item.tool}), 'danger')
            break
        }
        case 'approval':
            add(article, 'h3', item.tool)
            for (const call of item.calls) {
                const details = add(article, 'dl')
                for (const [key,value] of Object.entries(call)) {
                    add(details, 'dt', key[0].toUpperCase() + key.slice(1))
                    add(details, 'dd', typeof value === 'string' ? value : JSON.stringify(value))
                }
            }
            button('Allow once', () => ({action:'allow', tool:item.tool}), 'primary')
            if (item.calls.length === 1) {
                add(article, 'p', 'A saved rule applies only when you request this action for the same account and target.')
                button('Allow and save rule', () => ({action:'remember', tool:item.tool}))
            }
            button('Decline', () => ({action:'deny', tool:item.tool}), 'danger')
            break
        case 'rule':
            add(article, 'h3', 'Saved rule')
            add(article, 'p', item.tool.startsWith('Send email from ')
                ? `${item.tool} to ${item.id} without review when you request it through this desk.`
                : `${item.tool} for ${item.id}${item.account ? ` using ${item.account}` : ''} when you request it.`)
            button('Remove rule', () => ({action:'revoke', tool:item.tool, account:item.account}))
            break
        case 'unavailable':
            add(article, 'h3', 'Sending account unavailable')
            add(article, 'p', `Reconnect ${item.sender} before sending.`)
            discard()
            break
        case 'unconfirmed':
            add(article, 'h3', 'Delivery unconfirmed')
            add(article, 'p', `Check ${item.sender} for request ${item.id}. The bot will not resend it.`)
            break
    }
    article.append(actions, error)
}

async function load() {
    refresh.disabled = true
    try {
        const response = await fetch('/cards')
        if (!response.ok) throw Error()
        const projects = await response.json()
        const list = document.createDocumentFragment()
        for (const bot of projects) {
            if (!bot.cards.length) continue
            const section = add(list, 'section')
            add(section, 'h2', bot.project)
            for (const item of bot.cards) card(section, bot.thread, item)
        }
        main.replaceChildren(list)
        notice.textContent = main.childElementCount ? '' : 'No requests to review.'
    } catch {
        notice.textContent = 'Could not load requests. Check your connection and refresh.'
    } finally {
        refresh.disabled = false
    }
}
refresh.onclick = load
load()
