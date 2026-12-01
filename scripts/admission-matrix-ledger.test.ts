import { expect, test } from 'bun:test'
import type {
  EventProvenance,
  InvocationEventEnvelope,
  InvocationId,
  TurnId,
} from 'spaces-harness-broker-protocol'
import { checkBracketMinting } from './lib/admission-matrix/ledger'

const start: InvocationEventEnvelope<'turn.started'> = {
  invocationId: 'inv_matrix' as InvocationId,
  turnId: 'turn_matrix' as TurnId,
  seq: 1,
  time: '2026-12-01T00:00:00.000Z',
  type: 'turn.started',
  payload: { turnId: 'turn_matrix' as TurnId, source: 'broker-delivery' },
}

test.each(['hook', 'provider-jsonrpc'] as const)(
  'harness-evidence accepts a broker-owned prompt with a captured %s start',
  (sourceKind) => {
    const provenance: EventProvenance = {
      sourceKind,
      rawRecordId: 'raw_000001',
      normalizer: { name: 'antigravity-acp', version: '0.1.0' },
    }
    expect(checkBracketMinting([{ ...start, provenance }], 'harness-evidence', []).ok).toBe(true)
  }
)

test('harness-evidence rejects an asserted start without a captured provider record', () => {
  expect(checkBracketMinting([start], 'harness-evidence', []).ok).toBe(false)
  const provenance: EventProvenance = {
    sourceKind: 'broker',
    normalizer: { name: 'broker', version: '0.1.0' },
  }
  expect(checkBracketMinting([{ ...start, provenance }], 'harness-evidence', []).ok).toBe(false)
})
