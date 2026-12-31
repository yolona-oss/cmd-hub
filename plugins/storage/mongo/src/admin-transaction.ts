import { AsyncLocalStorage } from 'node:async_hooks'
import type { mongo } from 'mongoose'

export const adminTransaction = new AsyncLocalStorage<mongo.ClientSession>()
