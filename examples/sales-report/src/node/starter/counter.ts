import { setTimeout as delay } from 'node:timers/promises'
import { BaseCommandService, CmdArg, CmdService, CmdServiceData, GlobalServiceArgs, GlobalServiceIntercom } from '@cmd-hub/common'

class CounterArgs extends GlobalServiceArgs {
    @CmdArg({ description: 'Number of steps per run', choices: ['3', '10', '30'], default: '10' })
    steps?: string
}

class CounterIntercom extends GlobalServiceIntercom {}
type CounterData = CmdServiceData<CounterArgs, CounterIntercom, { count?: number }>

@CmdService({
    name: 'counter',
    description: 'Watch progress, pause a run, and resume the saved count',
    compatibilityId: 'cmd-hub.example.counter',
    version: '1.0.0',
    args: CounterArgs,
    intercom: CounterIntercom,
})
export class Counter extends BaseCommandService<CounterData> {
    private paused = false
    private savedCount?: number
    private readonly abort = new AbortController()

    constructor(userId: string, input: Partial<CounterData>, command: string) {
        super(userId, new CmdServiceData(new CounterArgs(), new CounterIntercom()), input, command)
    }

    clone(userId: string, input: Partial<CounterData> = {}) {
        return new Counter(userId, input, this.name)
    }

    async receiveMsg(action: string): Promise<void> {
        if (action === 'stop') await this.terminate()
        if (action === 'pause' || action === 'resume') {
            this.paused = action === 'pause'
            this.emit('progressStatus', 'Counter', this.paused ? 'Paused' : 'Counting')
        }
        if (action === 'show-count') this.sendToWorld(`Saved count: ${this.savedCount ?? this.data.state.count ?? 0}`)
    }

    protected async terminateWrapper(): Promise<void> {
        this.abort.abort()
    }

    protected async runWrapper(): Promise<void> {
        const steps = Number(this.data.args.steps ?? '10')
        const { signal } = this.abort
        let count = this.data.state.count ?? 0
        this.sendToWorld(`Starting from ${count}`)
        this.registerIntercom({ id: 'resume', label: 'Resume' })
        this.registerIntercom({ id: 'show-count', label: 'Saved count' })
        this.emit('progress', 'Counter', 0, steps)
        try {
            for (let step = 1; step <= steps; step++) {
                await delay(800, undefined, { signal })
                while (this.paused) await delay(200, undefined, { signal })
                await this.setState({ count: ++count })
                this.savedCount = count
                if (signal.aborted) return
                this.emit('progress', 'Counter', step, steps)
            }
            this.sendToWorld(`Saved count: ${count}`)
        } catch (error) {
            if (!signal.aborted) throw error
        }
    }
}
