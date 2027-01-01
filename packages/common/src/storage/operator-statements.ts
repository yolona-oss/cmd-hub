import { defineCapability } from '../application/capability'

export interface OperatorPeriod {
    id: string
    startsAt: Date
    endsAt: Date
    currency: string
    operatorSharePercent: number
    minimumPayoutMinorUnits: number
    netMinorUnits: string
    poolMinorUnits: string
    undistributedMinorUnits: string
    rates: Array<{ currency: string; numerator: string; denominator: string }>
    revenue: Array<{ currency: string; netMinorUnits: string; feesMinorUnits: string }>
    allocations: Array<{ operatorManagerId: string; minorUnits: string }>
}

export interface OperatorStatement {
    periodId: string
    operatorManagerId: string
    currency: string
    minorUnits: string
    minimumPayoutMinorUnits: number
    state: 'draft' | 'approved' | 'processing' | 'paid'
    payoutReference?: string
}

export interface OperatorPayoutPreference {
    currency: string
    method: 'manual' | 'automatic'
    /** Recipient identifier issued by the configured transfer provider. */
    recipient?: string
    route?: string
    provider?: string
    capMinorUnits?: number
}

export interface OperatorTransfer {
    id: string
    managerId: string
    provider: string
    currency: string
    recipient: string
    route?: string
    reservedAt?: Date
    providerReference?: string
    minorUnits: string
}

export type OperatorTransferOutcome = { status: 'pending'; reference?: string } | { status: 'paid'; reference: string } | { status: 'rejected' }

export interface OperatorPayoutRoute {
    senderCountry: string
    recipientCountry: string
    currency: string
    method: string
    opaque: boolean
    accepts(recipient: string, minorUnits?: bigint): boolean
}

export interface OperatorTransferProvider {
    id: string
    currencies: readonly string[]
    routes?: readonly OperatorPayoutRoute[]
    /** Deduplicate repeated submissions by transfer ID and honor the abort signal.
     * Report rejected only when the provider confirms that no transfer can settle. */
    transfer(input: OperatorTransfer, signal: AbortSignal): Promise<OperatorTransferOutcome>
}

export const CAP_OperatorTransferProvider = defineCapability<OperatorTransferProvider>('hub.operatorTransferProvider')

export interface OperatorStatements {
    getPreference(managerId: string, currency: string): Promise<OperatorPayoutPreference | undefined>
    setPreference(managerId: string, preference: OperatorPayoutPreference): Promise<void>
    automaticCandidates(provider: string): Promise<Array<{ managerId: string; currency: string }>>
    reserveTransfer(managerId: string, currency: string, provider: string, allowed?: (transfer: OperatorTransfer) => boolean): Promise<OperatorTransfer | undefined>
    rememberTransferReference?(id: string, reference: string): Promise<void>
    finishTransfer(id: string, outcome: Exclude<OperatorTransferOutcome, { status: 'pending' }>): Promise<void>
    closePeriod(period: OperatorPeriod): Promise<boolean>
    listForOperator(managerId: string, periodId?: string): Promise<OperatorStatement[]>
    drafts(): Promise<OperatorStatement[]>
    approve(periodId: string, managerId: string): Promise<boolean>
    payoutBalance(managerId: string, currency: string): Promise<{ minorUnits: string; minimum: number }>
    recordManualPayout(managerId: string, currency: string, reference: string, expectedMinorUnits: string): Promise<string | undefined>
}

export const CAP_OperatorStatements = defineCapability<OperatorStatements>('common.operatorStatements')
