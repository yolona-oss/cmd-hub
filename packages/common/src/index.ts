export const COMMON_VERSION = '2.1.0'

export * from './command'
export * from './types'
export * from './service'
export * from './ui'
export * from './ui-message'
export * from './utils'
export * from './constants'

// Application / lock / logger
export * from './application/application'
export { argument, readArguments, type ApplicationArguments, type StartupOptions } from './application/arguments'
export * from './application/phase'
export * from './application/middleware-types'
export * from './application/capability'
export * from './application/manifest'
export * from './application/lock-manager'
export * from './application/config-keys'
export { log, reportUnexpectedError } from './application/logger'

// Middleware
export * from './middleware/proxy-middleware'
export * from './middleware/app-lock-middleware'
export * from './middleware/capabilities'

// Storage + file abstractions (contracts only; impls live in driver packages)
export * from './storage'
export * from './files'
