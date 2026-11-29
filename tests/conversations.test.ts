import { describe, expect, it, vi } from 'vitest'
import {
  SessionAlreadyExistsError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ConversationManager } from '../src/conversations.js'
import { sessionIdFor } from '../src/util.js'
import { testConfig } from './fixtures.js'

const downloadPort = { downloadFile: vi.fn() as never }

function textMessage(userid: string, msgid: string, content = 'hello'): never {
  return {
    msgid,
    aibotid: 'bot',
    chattype: 'single',
    from: { userid },
    msgtype: 'text',
    text: { content },
  } as never
}

describe('ConversationManager', () => {
  it('creates a preset-composed Harness agent with WeCom-scoped instructions', async () => {
    const config = testConfig()
    const events: unknown[] = []
    let promptText: (() => string) | undefined
    let promptDuringTurn = ''
    const section = vi.fn((value: { text: string | (() => string) }) => {
      if (typeof value.text === 'function') promptText = value.text
      return vi.fn()
    })
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
      ctx: { on: vi.fn(() => vi.fn()) },
      followup: vi.fn(() => {
        promptDuringTurn = promptText?.() ?? ''
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'Harness reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => undefined),
    }
    const dispose = vi.fn(async () => undefined)
    const mount = vi.fn(async () => ({ id: 'standard' }))
    const register = vi.fn(() => vi.fn())
    const create = vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
      await options.setup?.({ systemPrompt: { section }, tools: { register } } as never)
      return { agent, dispose }
    })
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { create, get: vi.fn() },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    const reply = await manager.process(textMessage('u1', 'm1'), downloadPort)

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      meta: { cwd: '/tmp/wecom-test', agentPreset: 'standard' },
      setup: expect.any(Function),
    }))
    expect(mount).toHaveBeenCalledWith(expect.anything(), 'standard')
    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:wecom', order: 190 }))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'wecom_send_file' }))
    expect(promptDuringTurn).toBe(config.systemPrompt)
    expect(promptText?.()).toBe('')
    expect(agent.followup).toHaveBeenCalledOnce()
    expect(reply).toEqual({ text: 'Harness reply', images: [] })
    await manager.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('resumes a persisted conversation with the channel preset', async () => {
    const config = testConfig()
    const message = textMessage('u2', 'm2')
    const id = `${sessionIdFor(config.accountId, message)}-n2`
    const events: unknown[] = []
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
      ctx: { on: vi.fn(() => vi.fn()) },
      followup: vi.fn(() => {
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'Resumed reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => undefined),
    }
    const dispose = vi.fn(async () => undefined)
    const mount = vi.fn(async () => ({ id: 'minimal' }))
    const section = vi.fn(() => vi.fn())
    const register = vi.fn(() => vi.fn())
    const resume = vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
      await options.setup?.({ systemPrompt: { section }, tools: { register } } as never)
      return { agent, dispose }
    })
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => [{ header: { id } }]) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { resume, get: vi.fn() },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    await expect(manager.process(message, downloadPort)).resolves.toEqual({ text: 'Resumed reply', images: [] })

    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ setup: expect.any(Function) }))
    expect(mount).toHaveBeenCalledWith(expect.anything(), 'standard')
    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:wecom', order: 190 }))
    await manager.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('borrows a live Web agent and excludes its earlier output from the WeCom reply', async () => {
    const config = testConfig()
    const message = textMessage('u-live', 'm-live', 'WeCom follow-up')
    const id = sessionIdFor(config.accountId, message)
    const events: unknown[] = []
    const disposeInstructions = vi.fn()
    const disposeTool = vi.fn()
    const section = vi.fn(() => disposeInstructions)
    const register = vi.fn(() => disposeTool)
    let idleCalls = 0
    const agent = {
      id,
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
      ctx: { on: vi.fn(() => vi.fn()), systemPrompt: { section }, tools: { register } },
      followup: vi.fn(() => {
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'WeCom reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => {
        idleCalls += 1
        if (idleCalls === 1) {
          events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'Earlier Web reply' }] } },
          })
          events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
        }
      }),
    }
    const resume = vi.fn()
    const create = vi.fn()
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => [{ header: { id } }]) },
      agentDefaultModel: { currentSelection: vi.fn() },
      agentPresets: { defaultId: 'standard', mount: vi.fn() },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { get: vi.fn(() => agent), resume, create },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    await expect(manager.process(message, downloadPort)).resolves.toEqual({ text: 'WeCom reply', images: [] })

    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:wecom', order: 190 }))
    expect(resume).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(agent.whenIdle).toHaveBeenCalledTimes(2)
    await manager.dispose()
    expect(disposeTool).toHaveBeenCalledOnce()
    expect(disposeInstructions).toHaveBeenCalledOnce()
  })

  it('registers wecom_send_file and uploads only during the active WeCom turn', async () => {
    const config = testConfig({ cwd: process.cwd() })
    let fileTool: ToolDefinition | undefined
    let runningUpload: Promise<unknown> | undefined
    const events: unknown[] = []
    const sendFile = vi.fn(async () => undefined)
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
      ctx: { on: vi.fn(() => vi.fn()) },
      followup: vi.fn(() => {
        if (fileTool === undefined) throw new Error('wecom_send_file was not registered')
        runningUpload = fileTool.execute(
          { path: 'README.md' },
          { signal: new AbortController().signal } as never,
        )
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '文件已发送。' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => runningUpload),
    }
    const register = vi.fn((definition: ToolDefinition) => {
      fileTool = definition
      return vi.fn()
    })
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: {
        create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
          await options.setup?.({
            systemPrompt: { section: vi.fn(() => vi.fn()) },
            tools: { register },
          } as never)
          return { agent, dispose: vi.fn(async () => undefined) }
        }),
        get: vi.fn(),
      },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, sendFile)
    await manager.initialize()

    await expect(manager.process(textMessage('u3', 'm3', '把 README.md 发给我'), downloadPort))
      .resolves.toEqual({ text: '文件已发送。', images: [] })

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'wecom_send_file' }))
    expect(sendFile).toHaveBeenCalledWith('u3', expect.objectContaining({
      name: 'README.md',
      bytes: expect.any(Number),
    }))
    if (fileTool === undefined) throw new Error('wecom_send_file was not registered')
    await expect(fileTool.execute(
      { path: 'README.md' },
      { signal: new AbortController().signal } as never,
    )).rejects.toThrow('no active WeCom turn')
    await manager.dispose()
  })

  it('rotates /new to a durable fresh session and retains the old session', async () => {
    const config = testConfig()
    const message = textMessage('u-new', 'm-before')
    const baseId = sessionIdFor(config.accountId, message)
    const live = new Map<string, object>()
    const disposed: string[] = []
    const create = vi.fn(async (options: {
      sessionId: string
      setup?: (ctx: never) => Promise<void>
    }) => {
      const id = String(options.sessionId)
      const events: unknown[] = []
      const agent = {
        status: 'idle',
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
        ctx: { on: vi.fn(() => vi.fn()) },
        followup: vi.fn(() => {
          events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: `reply from ${id}` }] } },
          })
          events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
        }),
        whenIdle: vi.fn(async () => undefined),
      }
      await options.setup?.({
        systemPrompt: { section: vi.fn(() => vi.fn()) },
        tools: { register: vi.fn(() => vi.fn()) },
      } as never)
      live.set(id, agent)
      return {
        agent,
        dispose: vi.fn(async () => {
          live.delete(id)
          disposed.push(id)
        }),
      }
    })
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: {
        create,
        get: vi.fn((id: unknown) => live.get(String(id)) as never),
      },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    await expect(manager.process(message, downloadPort)).resolves.toEqual({
      text: `reply from ${baseId}`,
      images: [],
    })
    await manager.reset(textMessage('u-new', 'm-new', '/new'))
    await expect(manager.process(textMessage('u-new', 'm-after'), downloadPort)).resolves.toEqual({
      text: `reply from ${baseId}-n1`,
      images: [],
    })

    expect(create.mock.calls.map(([options]) => String(options.sessionId))).toEqual([baseId, `${baseId}-n1`])
    expect(disposed).toEqual([baseId])
    await manager.dispose()
  })

  it('self-heals stale persistedIds on missing resume and already-exists create', async () => {
    const config = testConfig()
    const missingMsg = textMessage('u-missing', 'm-missing')
    const missingId = sessionIdFor(config.accountId, missingMsg)
    const existsMsg = textMessage('u-exists', 'm-exists')
    const existsId = sessionIdFor(config.accountId, existsMsg)

    const makeAgent = (text: string) => {
      const events: unknown[] = []
      return {
        status: 'idle',
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
        ctx: { on: vi.fn(() => vi.fn()) },
        followup: vi.fn(() => {
          events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
          events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
        }),
        whenIdle: vi.fn(async () => undefined),
      }
    }

    const create = vi.fn(async (options: { sessionId: string }) => {
      if (String(options.sessionId) === existsId) {
        throw new SessionAlreadyExistsError(SessionId(existsId))
      }
      return { agent: makeAgent('created-after-missing'), dispose: vi.fn(async () => undefined) }
    })
    const resume = vi.fn(async (options: { resumeSessionId: string }) => {
      if (String(options.resumeSessionId) === missingId) {
        throw new SessionPersistenceNotFoundError(SessionId(missingId))
      }
      return { agent: makeAgent('resumed-after-exists'), dispose: vi.fn(async () => undefined) }
    })

    const ctx = {
      sessionPersistence: { list: vi.fn(async () => [{ header: { id: missingId } }]) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { create, resume, get: vi.fn() },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    await expect(manager.process(missingMsg, downloadPort)).resolves.toEqual({
      text: 'created-after-missing',
      images: [],
    })
    await expect(manager.process(existsMsg, downloadPort)).resolves.toEqual({
      text: 'resumed-after-exists',
      images: [],
    })
    await manager.dispose()
  })

  it('uses agent.model.current(), handles aborted turns, and cancels running agent on timeout or dispose', async () => {
    const config = testConfig({ responseTimeoutMs: 25, approvalTimeoutMs: 10 })
    const events: unknown[] = []
    const cancel = vi.fn()
    let mode: 'aborted' | 'hang' = 'aborted'
    const agent = {
      status: 'running',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      model: { current: vi.fn(() => ({ provider: 'custom', model: 'vision-model' })) },
      session: { get seq() { return events.length }, snapshotEvents: (from = 0) => events.slice(from) },
      ctx: { on: vi.fn(() => vi.fn()) },
      cancel,
      followup: vi.fn(() => {
        if (mode === 'aborted') {
          events.push({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
        }
      }),
      whenIdle: vi.fn(async () => {
        if (mode === 'hang') await new Promise(() => undefined)
      }),
    }
    let idlePhase = 0
    agent.whenIdle.mockImplementation(async () => {
      idlePhase += 1
      if (mode === 'hang' && idlePhase % 2 === 0) await new Promise(() => undefined)
    })

    const resolveModelInfo = vi.fn(async () => { throw new Error('uncatalogued model') })
    let liveAgent: unknown
    const ctx = {
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo },
      agents: {
        create: vi.fn(async () => {
          liveAgent = agent
          return { agent, dispose: vi.fn(async () => undefined) }
        }),
        get: vi.fn(() => liveAgent),
      },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined))
    await manager.initialize()

    await expect(manager.process(textMessage('u-abort', 'm-abort'), downloadPort)).resolves.toEqual({
      text: '已取消当前生成。',
      images: [],
    })
    expect(resolveModelInfo).toHaveBeenCalledWith('custom', 'vision-model')

    mode = 'hang'
    await expect(manager.process(textMessage('u-abort', 'm-timeout'), downloadPort))
      .rejects.toThrow('DeepSeek Harness response timed out')
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'wecom-response-timeout' })
    await manager.dispose()
  })
})
