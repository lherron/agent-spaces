import {
  type MuseSessionLogNormalizer,
  createMuseSessionLogNormalizer,
  parseMuseSessionLine,
} from '../muse-session-log/log-events'
import { MUSE_CLI_TMUX_DRIVER_KIND } from './native-types'

export { MUSE_CLI_TMUX_DRIVER_KIND, parseMuseSessionLine }

export type MuseCliTmuxLogEventNormalizer = MuseSessionLogNormalizer

export type MuseCliTmuxLogEventNormalizerOptions = {
  invocationId: string
  now: () => Date
}

export function createMuseCliTmuxLogEventNormalizer(
  options: MuseCliTmuxLogEventNormalizerOptions
): MuseCliTmuxLogEventNormalizer {
  return createMuseSessionLogNormalizer({
    ...options,
    driverKind: MUSE_CLI_TMUX_DRIVER_KIND,
    continuationProvider: 'muse',
  })
}
