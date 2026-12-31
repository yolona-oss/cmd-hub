import {
    CAP_AccountRepo, CAP_AdminAudit, CAP_CmdAliasRepo, CAP_ManagerRepo, CAP_OperatorStatements, CAP_PendingDeleteRepo, CAP_SessionLogRepo,
} from '@cmd-hub/common'
import { CAP_OperatorNodes, CmdHubApp, operatorSettlementSchema } from '@cmd-hub/core'
import { z } from 'zod'
import { TelegramUI } from '../telegram-ui'

it('attaches hub admin and federation commands after the real Telegram dispatcher initializes', async () => {
    const ui = new TelegramUI('123:fixture')
    const run = jest.spyOn(ui, 'run').mockResolvedValue(undefined)
    const hub = new CmdHubApp({
        configPath: '', name: 'telegram-hub-attach-test', baseSchema: z.object({}),
        inlineConfig: { telegram: { botToken: '123:fixture' } },
    }).useUI(ui).use({
        name: 'FixtureStorage', phase: 10,
        install: app => {
            app.provide(CAP_AccountRepo, {} as never)
            app.provide(CAP_CmdAliasRepo, {} as never)
            app.provide(CAP_ManagerRepo, {} as never)
            app.provide(CAP_PendingDeleteRepo, {} as never)
            app.provide(CAP_SessionLogRepo, {} as never)
            app.provide(CAP_OperatorStatements, {} as never)
            app.provide(CAP_AdminAudit, { append: async () => {} })
            app.provide(CAP_OperatorNodes, { listOwnedNodes: async () => [], settlement: operatorSettlementSchema.parse({}) })
        },
    })
    await hub.Initialize()
    try {
        await hub.run()
        expect(run).toHaveBeenCalledTimes(1)
        expect(ui.dispatcher.isInitialized()).toBe(true)
        for (const command of ['admin_prepare', 'admin_confirm', 'mynode', 'my_payout', 'my_payout_confirm']) {
            expect(ui.dispatcher.tryGetInvokable(command)?.seqBounded).toBe(false)
        }
    } finally {
        await hub.terminate()
    }
})
