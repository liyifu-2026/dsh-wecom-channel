import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  generateReqId,
  WSAuthFailureError,
  WSClient,
  WSReconnectExhaustedError,
  type BaseMessage,
  type EnterChatEvent,
  type EventMessageWith,
  type Logger,
  type ReplyMsgItem,
  type UploadMediaOptions,
  type WSClientOptions,
  type WeComMediaType,
  type WsFrame,
  type WsFrameHeaders,
} from '@wecom/aibot-node-sdk'
import { parseApprovalCommand } from './approvals.js'
import type { Config } from './config.js'
import {
  ConversationManager,
  type ConversationCommandReply,
  type ConversationReply,
} from './conversations.js'
import type { WeComDownloadPort } from './inbound.js'
import { readOutboundFile, type OutboundFile } from './outbound-file.js'
import { chatTarget, logChannelError, SeenMessageIds, toBuffer, truncateUtf8, withTimeout } from './util.js'

const OUTBOUND_TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAYAAADDhn8LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAACn0lEQVR4nO3XsZFCQRDEUDIhxA28g1gS4JwrCmQ8QwmoR/vh8Ty74MAN7K2DBzHicAP704FABCKQIxBH4CG4/3HgC+JwPB5HII7AQ3B9QRyBh+B81oGfWKIS1RGII/AQXF8QR+AhOH5iOQIPwf2WA/9BHJsH5wjEEXgIri+II/AQHD+xHIGH4PoP4gg8BOf3DvxJD4yAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwAroOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs60AggRGwrAOBBEbAsg4EEhgByzoQSGAELOtAIIERsKwDgQRGwLIOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs6+AFcF3qQZOWm4IAAAAASUVORK5CYII=',
  'base64',
)

const OUTBOUND_TEST_FILE = Buffer.from('DeepSeek Harness WeCom file upload test\n', 'utf8')

interface WeComClientPort extends WeComDownloadPort {
  readonly isConnected: boolean
  on(event: 'connected' | 'authenticated', handler: () => void): this
  on(event: 'disconnected', handler: (reason: string) => void): this
  on(event: 'reconnecting', handler: (attempt: number) => void): this
  on(event: 'error', handler: (error: Error) => void): this
  on(event: 'message', handler: (frame: WsFrame<BaseMessage>) => void | Promise<void>): this
  on(
    event: 'event.enter_chat',
    handler: (frame: WsFrame<EventMessageWith<EnterChatEvent>>) => void | Promise<void>,
  ): this
  on(event: 'event.disconnected_event', handler: () => void): this
  connect(): this
  disconnect(): void
  replyStream(
    frame: WsFrameHeaders,
    streamId: string,
    content: string,
    finish?: boolean,
    msgItem?: ReplyMsgItem[],
  ): Promise<unknown>
  replyWelcome(
    frame: WsFrameHeaders,
    body: { msgtype: 'text'; text: { content: string } },
  ): Promise<unknown>
  uploadMedia(
    fileBuffer: Buffer,
    options: UploadMediaOptions,
  ): Promise<{ media_id: string }>
  sendMediaMessage(chatid: string, mediaType: WeComMediaType, mediaId: string): Promise<unknown>
}

interface WeComSlashCommand {
  name: string
  line: string
}

export type WeComClientFactory = (options: WSClientOptions) => WeComClientPort

/** Live WeCom WebSocket ↔ DeepSeek Harness bridge. */
export class WeComHarnessBridge {
  private readonly log
  private readonly conversations: ConversationManager
  private readonly seen: SeenMessageIds
  private readonly allowedHarnessCommands: ReadonlySet<string>
  private readonly singleAllowFrom: ReadonlySet<string>
  private readonly groupAllowFrom: ReadonlySet<string>
  private client: WeComClientPort | undefined
  private cancelStartup: (() => void) | undefined
  private stopping = false

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly clientFactory: WeComClientFactory = options => new WSClient(options),
  ) {
    if (!isAbsolute(config.cwd)) throw new Error(`wecom-channel: cwd must be absolute, got ${JSON.stringify(config.cwd)}`)
    if (!isAbsolute(config.inboundFileDirectory)) {
      throw new Error(
        `wecom-channel: inboundFileDirectory must be absolute, got ${JSON.stringify(config.inboundFileDirectory)}`,
      )
    }
    if (config.approvalTimeoutMs >= config.responseTimeoutMs) {
      throw new Error('wecom-channel: approvalTimeoutMs must be less than responseTimeoutMs')
    }
    this.log = ctx.logger('deepseek-harness-wecom')
    this.conversations = new ConversationManager(ctx, config, (target, file) => this.sendLocalFile(target, file))
    this.seen = new SeenMessageIds(config.maxSeenMessageIds)
    this.allowedHarnessCommands = new Set(config.allowedHarnessCommands)
    this.singleAllowFrom = new Set(config.singleAllowFrom)
    this.groupAllowFrom = new Set(config.groupAllowFrom)
  }

  /** Stay dormant without credentials, or authenticate and wait for WeCom readiness. */
  async start(): Promise<void> {
    if (this.stopping) return
    if (!this.config.botId.trim()) {
      this.log.info('WeCom channel is inactive: configure botId or WECOM_BOT_ID to enable it')
      return
    }
    if (!this.config.secretRef.trim()) {
      this.log.warn('WeCom channel is inactive: secretRef is empty')
      return
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.config.secretRef))
    if (this.stopping) return
    const secret = resolved?.value.trim()
    if (!secret) {
      this.log.warn(
        'WeCom channel is inactive: credential %s is not configured',
        JSON.stringify(this.config.secretRef),
      )
      return
    }
    await this.conversations.initialize()
    if (this.stopping) return
    const client = this.createClient(secret)
    this.client = client
    const ready = Promise.withResolvers<void>()
    let readySettled = false
    const resolveReady = (): void => {
      if (readySettled) return
      readySettled = true
      ready.resolve()
    }
    const rejectReady = (error: Error): void => {
      if (readySettled) return
      readySettled = true
      ready.reject(error)
    }
    this.cancelStartup = () => rejectReady(new Error('wecom-channel: startup cancelled because bridge is stopping'))

    client.on('connected', () => this.log.info('WeCom WebSocket connected; authenticating'))
    client.on('authenticated', resolveReady)
    client.on('disconnected', reason => {
      if (!this.stopping) this.log.warn('WeCom WebSocket disconnected: %s', reason)
    })
    client.on('reconnecting', attempt => this.log.warn('WeCom WebSocket reconnect attempt %d', attempt))
    client.on('error', error => {
      if (error instanceof WSAuthFailureError || error instanceof WSReconnectExhaustedError) {
        rejectReady(error)
      }
      if (!this.stopping) this.log.error('WeCom WebSocket error: %s', error.message)
    })
    client.on('event.disconnected_event', () => {
      if (!this.stopping) this.log.error('WeCom connection was replaced by another client for this Bot ID')
    })
    // DSH treats a rejected listener promise as a fatal host error; never let a
    // handler escape unhandled, and always leave a durable trace.
    client.on('message', frame => this.handleMessage(frame).catch(error => {
      this.log.error('WeCom message handler rejected: %s', String(error))
      logChannelError('handleMessage', error)
    }))
    client.on('event.enter_chat', frame => this.handleWelcome(frame).catch(error => {
      this.log.error('WeCom welcome handler rejected: %s', String(error))
      logChannelError('handleWelcome', error)
    }))

    try {
      client.connect()
      await withTimeout(ready.promise, this.config.startupTimeoutMs, 'WeCom authentication')
      this.log.info('WeCom AI Bot authenticated for Bot ID %s', this.config.botId)
    } catch (error) {
      await this.stop()
      throw error
    } finally {
      this.cancelStartup = undefined
    }
  }

  /** Stop ingress and drain owned conversations. */
  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.cancelStartup?.()
    this.cancelStartup = undefined
    this.client?.disconnect()
    await this.conversations.dispose()
  }

  private createClient(secret: string): WeComClientPort {
    const sdkLogger: Logger = {
      debug: (message, ...args) => this.log.debug(message, ...args),
      info: (message, ...args) => this.log.info(message, ...args),
      warn: (message, ...args) => this.log.warn(message, ...args),
      error: (message, ...args) => this.log.error(message, ...args),
    }
    return this.clientFactory({
      botId: this.config.botId,
      secret,
      wsUrl: this.config.websocketUrl,
      scene: this.config.scene,
      logger: sdkLogger,
      reconnectInterval: this.config.reconnectIntervalMs,
      maxReconnectAttempts: this.config.maxReconnectAttempts,
      maxAuthFailureAttempts: this.config.maxAuthFailureAttempts,
      requestTimeout: this.config.sendTimeoutMs,
      plug_version: 'dsh-wecom-channel/0.2.0',
    })
  }

  private async handleWelcome(frame: WsFrame<EventMessageWith<EnterChatEvent>>): Promise<void> {
    if (!this.config.welcomeText.trim()) return
    try {
      await withTimeout(
        this.requireClient().replyWelcome(frame, {
          msgtype: 'text',
          text: { content: truncateUtf8(this.config.welcomeText, this.config.maxReplyBytes) },
        }),
        this.config.sendTimeoutMs,
        'WeCom welcome reply',
      )
    } catch (error) {
      this.log.error('WeCom welcome reply failed: %s', String(error))
    }
  }

  private async handleMessage(frame: WsFrame<BaseMessage>): Promise<void> {
    const message = frame.body
    if (message === undefined || !this.allowed(message) || this.seen.hasOrAdd(message.msgid)) return
    try {
      const command = slashCommand(message)
      const approvalCommand = parseApprovalCommand(command?.line ?? '')
      if (approvalCommand === 'invalid') {
        await this.sendReply(frame, {
          text: '审批命令格式不正确。请回复 /approve 123456 或 /reject 123456。',
          images: [],
        })
        return
      }
      if (approvalCommand !== undefined) {
        const resolved = this.conversations.decideApproval(message, approvalCommand)
        const text = resolved === undefined
          ? '没有找到待处理的审批 ' + approvalCommand.code + '；它可能已完成、取消或超时。'
          : resolved.outcome === 'allowed-once'
            ? '已批准 ' + resolved.toolName + '（' + resolved.code + '），正在继续执行。'
            : '已拒绝 ' + resolved.toolName + '（' + resolved.code + '）。'
        await this.sendReply(frame, { text, images: [] })
        return
      }
      if (command !== undefined) {
        await this.handleSlashCommand(frame, message, command)
        return
      }

      const reply = await this.conversations.process(
        message,
        this.requireClient(),
        text => this.sendApprovalPrompt(frame, text),
      )
      await this.sendReply(frame, reply)
    } catch (error) {
      this.log.error('WeCom message %s failed: %s', message.msgid, String(error))
      logChannelError('handleMessage-caught', error)
      try {
        await this.sendReply(frame, { text: '处理消息时发生错误，请稍后重试。', images: [] })
      } catch (sendError) {
        this.log.error('WeCom error reply failed: %s', String(sendError))
      }
    }
  }

  private async handleSlashCommand(
    frame: WsFrame<BaseMessage>,
    message: BaseMessage,
    command: WeComSlashCommand,
  ): Promise<void> {
    switch (command.name) {
      case 'bot-ping':
        await this.sendReply(frame, { text: 'pong — DeepSeek Harness 企微机器人已连接。', images: [] })
        return
      case 'help':
      case 'bot-help':
        await this.sendReply(frame, { text: this.helpText(), images: [] })
        return
      case 'new':
      case 'reset':
        await this.conversations.reset(message)
        await this.sendReply(frame, {
          text: '已开启新对话。下一条消息会使用全新的 Harness 上下文，旧会话历史仍保留在网页端。',
          images: [],
        })
        return
      case 'bot-image-test':
        await this.sendReply(frame, {
          text: '蓝色测试图片发送成功。',
          images: [{ data: OUTBOUND_TEST_PNG, mediaType: 'image/png', name: 'wecom-image-test.png' }],
        })
        return
      case 'bot-file-test':
        await this.sendMedia(
          chatTarget(message),
          OUTBOUND_TEST_FILE,
          'file',
          'wecom-file-test.txt',
          'WeCom file',
        )
        await this.sendReply(frame, { text: '文本附件发送成功。', images: [] })
        return
      case 'bot-cancel': {
        const cancelled = this.conversations.cancel(message)
        await this.sendReply(frame, {
          text: cancelled ? '已请求取消当前生成。' : '当前没有正在生成的回复。',
          images: [],
        })
        return
      }
      case 'bot-status':
        await this.sendReply(frame, {
          text: '企微长连接正常，DeepSeek Harness 会话按单聊/群聊独立持久化。',
          images: [],
        })
        return
      case 'export':
        await this.sendReply(frame, {
          text: '/export 依赖网页下载界面，企微暂不支持。会话内容没有发送给模型。',
          images: [],
        })
        return
      default:
        break
    }
    if (this.allowedHarnessCommands.has(command.name)) {
      const outcome = await this.conversations.executeCommand(
        message,
        command.line,
        text => this.sendApprovalPrompt(frame, text),
      )
      await this.sendReply(frame, this.commandReply(command.name, outcome))
      return
    }
    await this.sendReply(frame, {
      text: `未知或未开放的命令 /${command.name}。该内容没有发送给模型；发送 /help 查看可用命令。`,
      images: [],
    })
  }

  private async sendApprovalPrompt(frame: WsFrame<BaseMessage>, text: string): Promise<void> {
    try {
      await this.sendReply(frame, { text, images: [] })
    } catch (error) {
      this.log.warn('WeCom approval prompt send failed: %s', String(error))
      throw error
    }
  }

  private helpText(): string {
    const harnessCommands = [...this.allowedHarnessCommands].map(name => `/${name}`).join('、') || '（未开放）'
    return [
      'DeepSeek Harness 企微机器人',
      '/new — 开启全新的持久会话，旧历史保留',
      '/reset — /new 的别名',
      '/help、/bot-help — 显示本帮助',
      '/bot-ping — 检查连通性',
      '/bot-image-test — 发送一张蓝色图片，检查图片出站链路',
      '/bot-file-test — 发送一个文本附件，检查文件出站链路',
      '/bot-status — 查看当前会话状态',
      '/bot-cancel — 取消当前生成',
      '/approve 123456 — 批准一次待处理工具调用',
      '/reject 123456 — 拒绝一次待处理工具调用',
      `已开放的 Harness 命令：${harnessCommands}（仅在当前 preset 注册后可用）`,
      '其他斜杠命令会被插件拒绝，不会送给模型；普通消息会交给当前 Harness 默认模型处理。',
    ].join('\n')
  }

  private commandReply(name: string, outcome: ConversationCommandReply): ConversationReply {
    if (outcome.execution === undefined) {
      return {
        text: `当前会话的 agent preset 没有注册 /${name}。该内容没有发送给模型。`,
        images: [],
      }
    }
    const direct = outcome.execution.result.text?.trim()
      || (outcome.execution.result.kind === 'success' ? `/${name} 已执行。` : `/${name} 执行失败。`)
    const text = outcome.response?.text ? `${direct}\n\n${outcome.response.text}` : direct
    return {
      text,
      images: outcome.response?.images ?? [],
    }
  }

  private allowed(message: BaseMessage): boolean {
    const group = message.chattype === 'group'
    const policy = group ? this.config.groupPolicy : this.config.singlePolicy
    const allow = group ? this.groupAllowFrom : this.singleAllowFrom
    if (policy === 'disabled') return false
    return policy === 'open' || allow.has(message.from.userid)
  }

  private async sendReply(frame: WsFrame<BaseMessage>, reply: ConversationReply): Promise<void> {
    const message = frame.body
    if (message === undefined) throw new Error('WeCom reply frame has no message body')
    const inline = reply.images.filter(image =>
      (image.mediaType === 'image/png' || image.mediaType === 'image/jpeg') && image.data.byteLength <= 10 * 1024 * 1024,
    ).slice(0, 10)
    const inlineSet = new Set(inline)
    const active = reply.images.filter(image => !inlineSet.has(image))
    const msgItems: ReplyMsgItem[] = inline.map((image) => {
      const buf = toBuffer(image.data)
      return {
        msgtype: 'image',
        image: {
          base64: buf.toString('base64'),
          md5: createHash('md5').update(buf).digest('hex'),
        },
      }
    })
    const fallback = reply.images.length > 0 ? '图片回复' : '处理完成。'
    const text = truncateUtf8(reply.text || fallback, this.config.maxReplyBytes)
    const streamId = generateReqId('dsh')
    await this.retry(async () => withTimeout(
      this.requireClient().replyStream(frame, streamId, text, true, msgItems),
      this.config.sendTimeoutMs,
      'WeCom reply send',
    ))

    for (const image of active) {
      const filename = image.name?.trim() || imageFilename(image.mediaType)
      await this.sendMedia(chatTarget(message), toBuffer(image.data), 'image', filename, 'WeCom image')
    }
  }

  private async sendLocalFile(target: string, file: OutboundFile): Promise<void> {
    const data = await readOutboundFile(file, this.config.maxOutboundFileBytes)
    await this.sendMedia(target, data, 'file', file.name, 'WeCom file')
  }

  private async sendMedia(
    target: string,
    data: Buffer,
    mediaType: 'file' | 'image',
    filename: string,
    operation: string,
  ): Promise<void> {
    const uploaded = await this.retry(async () => withTimeout(
      this.requireClient().uploadMedia(data, { type: mediaType, filename }),
      this.config.sendTimeoutMs,
      `${operation} upload`,
    ))
    await this.retry(async () => withTimeout(
      this.requireClient().sendMediaMessage(target, mediaType, uploaded.media_id),
      this.config.sendTimeoutMs,
      `${operation} send`,
    ))
  }

  private async retry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.config.sendRetries; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        lastError = error
        if (this.stopping || attempt >= this.config.sendRetries) break
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
    throw lastError
  }

  private requireClient(): WeComClientPort {
    if (this.client === undefined || !this.client.isConnected) {
      throw new Error('wecom-channel: client is not connected')
    }
    return this.client
  }
}

function slashCommand(message: BaseMessage): WeComSlashCommand | undefined {
  let line: string
  if (message.msgtype === 'text') {
    line = message.text?.content?.trim() ?? ''
  } else if (message.msgtype === 'mixed') {
    const mixed = message.mixed as {
      msg_item?: Array<{ msgtype?: string; text?: { content?: string } }>
    } | undefined
    line = (mixed?.msg_item ?? [])
      .filter(item => item.msgtype === 'text')
      .map(item => item.text?.content ?? '')
      .join('')
      .trim()
  } else {
    return undefined
  }
  if (message.chattype === 'group') {
    line = line.replace(/^@[^\s\u2005]+[\s\u2005]+/u, '')
  }
  const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/iu.exec(line)
  if (match === null) return undefined
  const rawName = match[1]
  if (rawName === undefined) return undefined
  const name = rawName.toLowerCase()
  return { name, line: `/${name}${line.slice(match[0].length)}` }
}

function imageFilename(mediaType: string): string {
  if (mediaType === 'image/jpeg') return 'image.jpg'
  if (mediaType === 'image/gif') return 'image.gif'
  if (mediaType === 'image/webp') return 'image.webp'
  return 'image.png'
}
