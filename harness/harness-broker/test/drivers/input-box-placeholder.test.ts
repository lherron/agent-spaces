import { describe, expect, test } from 'bun:test'
import { selectAntigravityInput } from '../../src/drivers/antigravity-cli-hrcpty/input-box'
import { selectMuseInput } from '../../src/drivers/muse-cli-hrcpty/input-box'
import { type HrcptyCapture, inputSnapshotFrom } from '../../src/runtime/hrcpty'

// Rows recorded from muse 1.5.5 and agy 1.6.6 on hrc-pty's row-aligned capture.
// Each CLI rotates its hints, so a hint is told from a draft by colour alone.
const ESC = '\x1b'
const visible = (row: string) => row.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '')

function snapshot(rows: string[], cursorX = 2) {
  const cursor = { x: cursorX, y: 1, visible: true }
  const size = { cols: 80, rows: rows.length }
  return inputSnapshotFrom(
    { text: rows.map(visible).join('\n'), cursor, ...size } as HrcptyCapture,
    { text: rows.join('\n'), cursor, ...size, layout: 'styled-rows' } as HrcptyCapture
  )
}

const museRule = `${ESC}[0m${ESC}[2m${ESC}[38;2;103;108;116m${'─'.repeat(80)}${ESC}[0m`
const musePrompt = `${ESC}[0m${ESC}[38;2;90;160;255m❯ ${ESC}[0m`
const muse = (rest: string, cursorX?: number) =>
  selectMuseInput(snapshot([museRule, `${musePrompt}${rest}`, museRule], cursorX))
const museTip = (text: string) => `${ESC}[38;2;103;108;116m${text}${ESC}[0m`
const museDraft = (text: string) => `${ESC}[38;2;204;211;219m${text}${ESC}[0m`

describe('Muse input box', () => {
  test('a grey tip leaves the box empty', () => {
    for (const tip of [
      '/goal pins a session objective with a progress bar',
      '/skills browses ready-made skills for repeatable procedures',
    ]) {
      expect(muse(museTip(tip))).toMatchObject({ prompt: true, empty: true })
    }
    expect(muse('')).toMatchObject({ prompt: true, empty: true })
  })

  test('a draft keeps the box even with the cursor moved to its start', () => {
    expect(muse(museDraft('go to the shop')).empty).toBe(false)
    expect(
      selectMuseInput(
        snapshot([
          museRule,
          `${ESC}[0m${ESC}[38;2;90;160;255m❯ /goal${museTip(' [<objective>|clear]')}`,
          museRule,
        ])
      ).empty
    ).toBe(false)
  })
})

const agyRule = '─'.repeat(80)
const agy = (rest: string) =>
  selectAntigravityInput(snapshot([agyRule, `${ESC}[0m${ESC}[38;5;12m>${ESC}[0m ${rest}`, agyRule]))

describe('Antigravity input box', () => {
  test('every grey mode hint leaves the box empty', () => {
    for (const hint of [
      'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      'Plan mode: research & plan only (shift+tab to cycle)',
      'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    ]) {
      expect(agy(`${ESC}[0m${ESC}[38;5;8m${hint}${ESC}[0m`)).toMatchObject({
        prompt: true,
        empty: true,
      })
    }
  })

  test('a draft worded like a hint keeps the box', () => {
    expect(agy('Auto mode: hi').empty).toBe(false)
  })
})
