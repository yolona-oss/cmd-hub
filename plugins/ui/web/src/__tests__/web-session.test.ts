import { createHash, createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import type { AppLike, ManagerRecord } from '@cmd-hub/common'
import { CAP_YooKassaNotifications, CmdDispatcher } from '@cmd-hub/core'
import type { WebContext } from '../types/context'
import { WebUI } from '../web-ui'

const origin = 'https://cmd-hub.test'
const token = 'widget-test-token'
const manager: ManagerRecord = {
    id: 'manager-id', userId: 456, identities: [{ kind: 'telegram', externalId: '456' }],
    locale: 'en', name: 'First', status: 'active', accountId: 'account-id',
    online: false, useGreeting: false, messageWidth: null,
}

function assertion(authDate: number) {
    const data = `auth_date=${authDate}\nfirst_name=First\nid=456`
    const key = createHash('sha256').update(token).digest()
    const hash = createHmac('sha256', key).update(data).digest('hex')
    return { id: 456, auth_date: authDate, first_name: 'First', hash }
}

it('binds Widget login to a browser attempt and revokes sessions on logout or ban', async () => {
    let record = manager
    const repo = {
        signupWithTelegram: jest.fn(async () => record),
        findById: jest.fn(async () => record),
    }
    const app = {
        config: { web: { port: 0, origin, botUsername: 'TestBot', botToken: token } },
        get: (key: string) => key === 'common.managerRepo' ? repo : {},
    } as unknown as AppLike
    const ui = new WebUI()
    await ui.onAppAttach(app)
    expect(ui.dispatcher.isInitialized()).toBe(true)
    await ui.run()
    try {
        const { port } = ((ui as unknown as { server: Server }).server.address() as AddressInfo)
        const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/api/auth/${path}`, init)
        const startLogin = async () => {
            const response = await request('attempt', { method: 'POST', headers: { origin } })
            const data = await response.json() as { attempt: string }
            return { attempt: data.attempt, cookie: response.headers.get('set-cookie')!.split(';')[0] }
        }
        const signIn = (attempt: string, cookie: string, user: ReturnType<typeof assertion>) => request('telegram', {
            method: 'POST',
            headers: { origin, cookie, 'content-type': 'application/json' },
            body: JSON.stringify({ attempt, user }),
        })
        const date = Math.floor(Date.now() / 1000)
        const first = await startLogin()
        const other = await startLogin()
        expect((await signIn(first.attempt, other.cookie, assertion(date))).status).toBe(401)
        const signedIn = await signIn(first.attempt, first.cookie, assertion(date))
        expect(signedIn.status).toBe(200)
        expect(signedIn.headers.get('set-cookie')).toContain('HttpOnly')
        const cookie = signedIn.headers.get('set-cookie')!.match(/__Host-cmdhub-session=[a-f0-9]+/)![0]
        expect((await request('session', { headers: { cookie } })).status).toBe(200)
        expect((await signIn(other.attempt, other.cookie, assertion(date))).status).toBe(401)
        expect(repo.signupWithTelegram).toHaveBeenCalledTimes(1)

        expect((await request('logout', { method: 'POST', headers: { origin: 'https://other.test', cookie } })).status).toBe(403)
        expect((await request('logout', { method: 'POST', headers: { origin, cookie } })).status).toBe(200)
        expect((await request('session', { headers: { cookie } })).status).toBe(401)

        const next = await startLogin()
        const nextSignIn = await signIn(next.attempt, next.cookie, assertion(date + 1))
        expect(nextSignIn.status).toBe(200)
        const nextCookie = nextSignIn.headers.get('set-cookie')!.match(/__Host-cmdhub-session=[a-f0-9]+/)![0]
        record = { ...manager, status: 'banned' }
        expect((await request('session', { headers: { cookie: nextCookie } })).status).toBe(401)
    } finally {
        await ui.terminate()
    }
})

it.each([false, true])('exposes the YooKassa webhook only when enabled (%s)', async enabled => {
    const accept = jest.fn(async (_payload: unknown) => 200)
    const app = {
        config: { web: { origin, botUsername: 'TestBot', botToken: token } },
        get: (key: string) => key === CAP_YooKassaNotifications ? (enabled ? { accept } : undefined) : {},
    } as unknown as AppLike
    const ui = new WebUI(0, new CmdDispatcher<WebContext>())
    await ui.onAppAttach(app)
    await ui.run()
    try {
        const { port } = ((ui as unknown as { server: Server }).server.address() as AddressInfo)
        const webhook = (body: string) => fetch(`http://127.0.0.1:${port}/api/billing/yookassa/notifications`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body,
        })
        expect((await webhook('{malformed')).status).toBe(enabled ? 400 : 404)
        expect(accept).not.toHaveBeenCalled()
        const payload = { type: 'notification', event: 'payment.succeeded', object: { id: 'fixture' } }
        expect((await webhook(JSON.stringify(payload))).status).toBe(enabled ? 200 : 404)
        if (enabled) expect(accept).toHaveBeenCalledWith(payload)
        else expect(accept).not.toHaveBeenCalled()
    } finally {
        await ui.terminate()
    }
})

it('rejects a conflicting constructor port', async () => {
    const app = {
        config: { web: { port: 8080, origin, botUsername: 'TestBot', botToken: token } },
        get: () => ({}),
    } as unknown as AppLike
    await expect(new WebUI(3000).onAppAttach(app)).rejects.toThrow('web.port')
})
