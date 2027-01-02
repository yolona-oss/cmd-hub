import 'reflect-metadata'
import { reportCommands } from './sales/commands'
import { Counter } from './starter/counter'
import { greet } from './starter/greet'

export const commands = [...reportCommands, greet, Counter] as const
