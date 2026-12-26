import {
  ANTIGRAVITY_MODEL_IDS,
  type HarnessId,
  MUSE_HRCPTY_MODEL_IDS,
} from 'spaces-runtime-contracts'
import type { ExecutionRecipe, HarnessDefinition } from './types.js'

const broker = 'harness-broker/0.2' as const

const antigravityRecipe: ExecutionRecipe = {
  recipeId: 'antigravity-cli',
  builder: 'antigravity-cli-hrcpty',
  driver: 'antigravity-cli-hrcpty',
  protocol: broker,
  hosting: {
    executionTransport: 'pty',
    terminalRequired: true,
    terminalHost: 'hrcpty',
    processExecution: 'supervisor-process',
  },
  presentationFulfillment: 'intrinsic',
}

const museHrcptyRecipe: ExecutionRecipe = {
  recipeId: 'muse-cli',
  builder: 'muse-cli-hrcpty',
  driver: 'muse-cli-hrcpty',
  protocol: broker,
  hosting: {
    executionTransport: 'pty',
    terminalRequired: true,
    terminalHost: 'hrcpty',
    processExecution: 'supervisor-process',
  },
  presentationFulfillment: 'intrinsic',
}

/** The only ordinary-selection harness default. */
export const DEFAULT_HARNESS_ID: HarnessId = 'agent-harness'

/**
 * The sole selection authority. Do not add harness/presentation-to-driver
 * mappings outside this table; projections and resolver output derive from it.
 */
export const HARNESS_CATALOG: Readonly<Record<HarnessId, HarnessDefinition>> = {
  'agent-harness': {
    id: 'agent-harness',
    defaultModelProvider: 'openai-codex',
    supportedModelProviders: [
      {
        id: 'openai-codex',
        defaultModel: 'gpt-5.5',
        supportedModels: [
          'gpt-6.2-sol',
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.1-sol',
          'gpt-6.1-terra',
          'gpt-6-astra',
          'gpt-6-luna',
          'gpt-5.6-sol',
          'gpt-5.6-terra',
          'gpt-5.6-luna',
          'gpt-5.5',
          'gpt-5.3-codex',
          'gpt-5.3',
          'gpt-5.2-codex',
          'gpt-5.2',
        ],
      },
      {
        id: 'openai',
        defaultModel: 'gpt-5.5',
        supportedModels: [
          'gpt-6.2-sol',
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.1-sol',
          'gpt-6.1-terra',
          'gpt-6-astra',
          'gpt-6-luna',
          'gpt-5.6-sol',
          'gpt-5.6-terra',
          'gpt-5.6-luna',
          'gpt-5.5',
          'gpt-5.3-codex',
          'gpt-5.3',
          'gpt-5.2-codex',
          'gpt-5.2',
        ],
      },
      {
        id: 'anthropic',
        defaultModel: 'claude-sonnet-4-5',
        supportedModels: ['claude-sonnet-4-5'],
      },
      {
        id: 'anthropic-max',
        defaultModel: 'claude-sonnet-4-5',
        supportedModels: ['claude-sonnet-4-5'],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'agent-harness-headless',
        builder: 'agent-harness',
        driver: 'agent-harness',
        protocol: broker,
        hosting: {
          executionTransport: 'native-worker',
          terminalRequired: false,
          processExecution: 'native-worker',
        },
        presentationFulfillment: 'birth-variant',
      },
      withPresentation: {
        recipeId: 'agent-harness-tui',
        builder: 'agent-harness-tmux',
        driver: 'agent-harness-tmux',
        protocol: broker,
        hosting: {
          executionTransport: 'native-worker',
          terminalRequired: true,
          terminalHost: 'tmux',
          processExecution: 'native-worker',
        },
        presentationFulfillment: 'birth-variant',
      },
    },
  },
  claude: {
    id: 'claude',
    supportsToolPolicyNone: true,
    defaultModelProvider: 'anthropic',
    supportedModelProviders: [
      {
        id: 'anthropic',
        defaultModel: 'opus[1m]',
        supportedModels: ['opus[1m]', 'opus', 'fable', 'sonnet', 'haiku', 'claude-sonnet-4-5'],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'claude-code',
        builder: 'claude-code-tmux',
        driver: 'claude-code-tmux',
        protocol: broker,
        hosting: {
          executionTransport: 'pty',
          terminalRequired: true,
          terminalHost: 'tmux',
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'intrinsic',
      },
      withPresentation: {
        recipeId: 'claude-code',
        builder: 'claude-code-tmux',
        driver: 'claude-code-tmux',
        protocol: broker,
        hosting: {
          executionTransport: 'pty',
          terminalRequired: true,
          terminalHost: 'tmux',
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'intrinsic',
      },
    },
    processImplementation: { frontend: 'claude-code', provider: 'anthropic' },
  },
  'claude-hrcpty': {
    id: 'claude-hrcpty',
    supportsToolPolicyNone: true,
    defaultModelProvider: 'anthropic',
    supportedModelProviders: [
      {
        id: 'anthropic',
        defaultModel: 'opus[1m]',
        supportedModels: ['opus[1m]', 'opus', 'fable', 'sonnet', 'haiku', 'claude-sonnet-4-5'],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'claude-code',
        builder: 'claude-code-hrcpty',
        driver: 'claude-code-hrcpty',
        protocol: broker,
        hosting: {
          executionTransport: 'pty',
          terminalRequired: true,
          terminalHost: 'hrcpty',
          processExecution: 'supervisor-process',
        },
        presentationFulfillment: 'intrinsic',
      },
      withPresentation: {
        recipeId: 'claude-code',
        builder: 'claude-code-hrcpty',
        driver: 'claude-code-hrcpty',
        protocol: broker,
        hosting: {
          executionTransport: 'pty',
          terminalRequired: true,
          terminalHost: 'hrcpty',
          processExecution: 'supervisor-process',
        },
        presentationFulfillment: 'intrinsic',
      },
    },
    processImplementation: { frontend: 'claude-code', provider: 'anthropic' },
  },
  codex: {
    id: 'codex',
    defaultModelProvider: 'openai-codex',
    supportedModelProviders: [
      {
        id: 'openai-codex',
        defaultModel: 'terra',
        supportedModels: [
          'gpt-5.6-terra',
          'gpt-6.2-sol',
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.1-sol',
          'gpt-6.1-terra',
          'gpt-6-astra',
          'gpt-6-luna',
          'gpt-5.6-sol',
          'gpt-5.6-luna',
          'gpt-5.5',
        ],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'codex-app-server',
        builder: 'codex-app-server',
        driver: 'codex-app-server',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: false,
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'attachable',
      },
      withPresentation: {
        recipeId: 'codex-app-server',
        builder: 'codex-app-server',
        driver: 'codex-app-server',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: true,
          terminalHost: 'tmux',
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'attachable',
        presentationSurface: { transport: 'websocket-unix', terminalHost: 'tmux' },
      },
    },
    processImplementation: { frontend: 'codex-cli', provider: 'openai' },
  },
  'codex-hrcpty': {
    id: 'codex-hrcpty',
    defaultModelProvider: 'openai-codex',
    supportedModelProviders: [
      {
        id: 'openai-codex',
        defaultModel: 'terra',
        supportedModels: [
          'gpt-5.6-terra',
          'gpt-6.2-sol',
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.1-sol',
          'gpt-6.1-terra',
          'gpt-6-astra',
          'gpt-6-luna',
          'gpt-5.6-sol',
          'gpt-5.6-luna',
          'gpt-5.5',
        ],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'codex-app-server',
        builder: 'codex-app-server',
        driver: 'codex-app-server',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: true,
          terminalHost: 'hrcpty',
          processExecution: 'supervisor-process',
        },
        presentationFulfillment: 'attachable',
        presentationSurface: { transport: 'websocket-unix', terminalHost: 'hrcpty' },
      },
      withPresentation: {
        recipeId: 'codex-app-server',
        builder: 'codex-app-server',
        driver: 'codex-app-server',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: true,
          terminalHost: 'hrcpty',
          processExecution: 'supervisor-process',
        },
        presentationFulfillment: 'attachable',
        presentationSurface: { transport: 'websocket-unix', terminalHost: 'hrcpty' },
      },
    },
    processImplementation: { frontend: 'codex-cli', provider: 'openai' },
  },
  'antigravity-hrcpty': {
    id: 'antigravity-hrcpty',
    defaultModelProvider: 'google',
    supportedModelProviders: [
      {
        id: 'google',
        defaultModel: ANTIGRAVITY_MODEL_IDS[0],
        supportedModels: ANTIGRAVITY_MODEL_IDS,
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: antigravityRecipe,
      withPresentation: antigravityRecipe,
    },
    processImplementation: { frontend: 'antigravity-cli', provider: 'google' },
  },
  antigravity: {
    id: 'antigravity',
    defaultModelProvider: 'google',
    supportedModelProviders: [
      {
        id: 'google',
        defaultModel: ANTIGRAVITY_MODEL_IDS[0],
        supportedModels: ANTIGRAVITY_MODEL_IDS,
      },
    ],
    presentationDefault: false,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'antigravity-acp',
        builder: 'antigravity-acp',
        driver: 'antigravity-acp',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: false,
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'birth-variant',
      },
      withPresentation: { ...antigravityRecipe, presentationFulfillment: 'birth-variant' },
    },
    processImplementation: { frontend: 'antigravity-cli', provider: 'google' },
  },
  'muse-hrcpty': {
    id: 'muse-hrcpty',
    defaultModelProvider: 'meta',
    supportedModelProviders: [
      {
        id: 'meta',
        defaultModel: MUSE_HRCPTY_MODEL_IDS[0],
        supportedModels: MUSE_HRCPTY_MODEL_IDS,
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: museHrcptyRecipe,
      withPresentation: museHrcptyRecipe,
    },
    processImplementation: { frontend: 'muse-cli', provider: 'meta' },
  },
  muse: {
    id: 'muse',
    defaultModelProvider: 'meta',
    supportedModelProviders: [
      {
        id: 'meta',
        defaultModel: 'muse-spark-1.3',
        supportedModels: ['muse-spark-1.3'],
      },
    ],
    presentationDefault: true,
    executionVariants: {
      withoutPresentation: {
        recipeId: 'muse-serve',
        builder: 'muse-serve',
        driver: 'muse-serve',
        protocol: broker,
        hosting: {
          executionTransport: 'jsonrpc-stdio',
          terminalRequired: false,
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'birth-variant',
      },
      withPresentation: {
        recipeId: 'muse-tui',
        builder: 'muse-cli-tmux',
        driver: 'muse-cli-tmux',
        protocol: broker,
        hosting: {
          executionTransport: 'pty',
          terminalRequired: true,
          terminalHost: 'tmux',
          processExecution: 'broker-process',
        },
        presentationFulfillment: 'birth-variant',
      },
    },
    processImplementation: { frontend: 'muse-cli', provider: 'meta' },
  },
}

export const HARNESS_IDS = Object.freeze(Object.keys(HARNESS_CATALOG) as HarnessId[])
