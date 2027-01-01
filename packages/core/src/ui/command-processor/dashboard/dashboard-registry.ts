import type { BaseUIContext } from '@cmd-hub/common'
import type { ServiceDashboard } from './service-dashboard'

/** Hub-side index of live dashboards keyed by (userId, serviceName).
 *  RemoteCmdInvoker registers each dashboard it spawns so UI callback
 *  handlers (telegram, web) and built-ins (`/dashboard`, `/wipe_chat`)
 *  can find them — local `active_services` only ever holds in-process
 *  services, so it can't be the lookup table for remote dashboards. */
export interface IDashboardRegistry<UICtx extends BaseUIContext = BaseUIContext> {
    setDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<UICtx>): void
    getDashboard(userId: string, serviceName: string): ServiceDashboard<UICtx> | undefined
    removeDashboard(userId: string, serviceName: string): void
    listUserDashboards(userId: string): Array<{ serviceName: string; dashboard: ServiceDashboard<UICtx> }>
    trackRunDashboard?(userId: string, serviceName: string, dashboard: ServiceDashboard<UICtx>): () => void
}

export class DashboardRegistry<Ctx extends BaseUIContext> implements IDashboardRegistry<Ctx> {
    private readonly services = new Map<string, Map<string, ServiceDashboard<Ctx>>>()
    private readonly runs = new Map<string, Map<ServiceDashboard<Ctx>, string>>()

    setDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<Ctx>): void {
        const services = this.services.get(userId) ?? new Map()
        services.set(serviceName, dashboard)
        this.services.set(userId, services)
    }

    removeDashboard(userId: string, serviceName: string): void {
        const services = this.services.get(userId)
        if (services?.delete(serviceName) && !services.size) this.services.delete(userId)
    }

    trackRunDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<Ctx>): () => void {
        const runs = this.runs.get(userId) ?? new Map()
        runs.set(dashboard, serviceName)
        this.runs.set(userId, runs)
        return () => this.untrack(userId, dashboard)
    }

    private untrack(userId: string, dashboard: ServiceDashboard<Ctx>): void {
        const runs = this.runs.get(userId)
        if (runs?.delete(dashboard) && !runs.size) this.runs.delete(userId)
    }

    getDashboard(userId: string, serviceName: string): ServiceDashboard<Ctx> | undefined {
        let latest = this.services.get(userId)?.get(serviceName)
        for (const [dashboard, name] of this.runs.get(userId) ?? []) {
            if (name === serviceName) latest = dashboard
        }
        return latest
    }

    listUserDashboards(userId: string) {
        const entries = Array.from(this.services.get(userId) ?? [], ([serviceName, dashboard]) => ({ serviceName, dashboard }))
        for (const [dashboard, serviceName] of this.runs.get(userId) ?? []) {
            entries.push({ serviceName, dashboard })
        }
        return entries
    }

    private async destroy(userId: string, serviceName: string, dashboard: ServiceDashboard<Ctx>): Promise<void> {
        await dashboard.destroy()
        // A new service may have replaced this dashboard while destruction was pending.
        if (this.services.get(userId)?.get(serviceName) === dashboard) this.removeDashboard(userId, serviceName)
        this.untrack(userId, dashboard)
    }

    async destroyDashboard(userId: string, serviceName: string): Promise<void> {
        const dashboard = this.getDashboard(userId, serviceName)
        if (dashboard) await this.destroy(userId, serviceName, dashboard)
    }

    async destroyAllDashboards(userId: string): Promise<void> {
        for (const [dashboard, name] of Array.from(this.runs.get(userId) ?? [])) {
            await this.destroy(userId, name, dashboard)
        }
        for (const [name, dashboard] of Array.from(this.services.get(userId) ?? [])) {
            await this.destroy(userId, name, dashboard)
        }
    }
}
