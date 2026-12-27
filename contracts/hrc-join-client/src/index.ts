export type {
  ExpectedPredecessor,
  HrcSocketPath,
  JoinArgs,
  JoinAttachAttached,
  JoinAttachRefused,
  JoinAttachRequest,
  JoinAttachResult,
  JoinPrepareInput,
  JoinRegisterRefused,
  JoinRegisterRegistered,
  JoinRegisterRequest,
  JoinResult,
  RegisteredIdentity,
} from './types'
export type { JoinRequestOptions } from './client'
export { HRC_JOIN_CLIENT_VERSION } from './client'
export {
  attachParticipant,
  isAttachConflict,
  isAttachEpochStale,
  isHostBindingConflict,
  isIncarnationBoundElsewhere,
  isScopeForeign,
  isScopeOccupied,
  isScopeRetired,
  joinAsParticipant,
  registerParticipant,
} from './client'
