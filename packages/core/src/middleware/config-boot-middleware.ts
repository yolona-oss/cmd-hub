import {
    AppLike,
    IAppMiddleware,
    Phase,
    requireCap,
    CAP_SystemConfigRepo,
    CAP_UserConfigRepo,
} from '@cmd-hub/common'
import { CAP_ConfigRegistry, ConfigRegistry } from '../config-registry'

/**
 * Wires this application’s `ConfigRegistry` to the live system/user-config repos and
 * seeds first-run defaults for every registered non-bootstrap module. Runs
 * after the storage middleware (Phase.Storage + 2) so the repos are already
 * published.
 */
export class ConfigBootMiddleware implements IAppMiddleware {
    readonly name = 'ConfigBootMiddleware'
    readonly phase = (Phase.Storage + 2) as Phase

    async install(app: AppLike): Promise<void> {
        const sys = requireCap(
            app, CAP_SystemConfigRepo,
            'ConfigBootMiddleware needs a storage middleware that provides CAP_SystemConfigRepo + CAP_UserConfigRepo before it',
        )
        const user = requireCap(
            app, CAP_UserConfigRepo,
            'ConfigBootMiddleware needs a storage middleware that provides CAP_SystemConfigRepo + CAP_UserConfigRepo before it',
        )
        const registry = new ConfigRegistry(app.config)
        registry.attachRepos(sys, user)
        await registry.seedSystemDefaults()
        app.provide(CAP_ConfigRegistry, registry)
        registry.attach()
    }

    uninstall(app: AppLike): void {
        app.get(CAP_ConfigRegistry)?.detach()
        app.revoke(CAP_ConfigRegistry)
    }
}
