// src/bridge.ts
import { createHash as createHash3 } from "crypto";
import { isAbsolute as isAbsolute4 } from "path";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import {
  generateReqId,
  WSAuthFailureError,
  WSClient,
  WSReconnectExhaustedError
} from "@wecom/aibot-node-sdk";

// src/approvals.ts
import { randomInt } from "crypto";

// src/util.ts
import { createHash } from "crypto";
import { appendFileSync, mkdirSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, relative, sep } from "path";
function sessionIdFor(accountId, message) {
  const scope = message.chattype === "group" ? "group" : "single";
  const peer = scope === "group" ? message.chatid : message.from.userid;
  if (peer === void 0 || peer.length === 0) throw new Error(`WeCom ${scope} message has no peer identifier`);
  const digest = createHash("sha256").update(`${accountId}\0${scope}\0${peer}`).digest("hex").slice(0, 32);
  return `wecom-v2-${scope}-${digest}`;
}
function chatTarget(message) {
  const target = message.chattype === "group" ? message.chatid : message.from.userid;
  if (target === void 0 || target.length === 0) throw new Error("WeCom message has no outbound chat target");
  return target;
}
function truncateUtf8(text, maxBytes, suffix = "\n\n[\u56DE\u590D\u5DF2\u622A\u65AD]") {
  const normalized = text.trim();
  if (Buffer.byteLength(normalized) <= maxBytes) return normalized;
  const suffixBytes = Buffer.byteLength(suffix);
  const useSuffix = suffixBytes <= maxBytes;
  const available = useSuffix ? maxBytes - suffixBytes : Math.max(0, maxBytes);
  let result = "";
  let bytes = 0;
  for (const codePoint of normalized) {
    const size = Buffer.byteLength(codePoint);
    if (bytes + size > available) break;
    result += codePoint;
    bytes += size;
  }
  return useSuffix ? result + suffix : result;
}
function isOutsidePath(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot);
}
function hasErrorCode(error, code) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function toBuffer(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}
async function withTimeout(task, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
var SeenMessageIds = class {
  constructor(limit) {
    this.limit = limit;
  }
  limit;
  ids = /* @__PURE__ */ new Set();
  /** Return true for a duplicate; record a new id otherwise. */
  hasOrAdd(id) {
    if (this.ids.has(id)) return true;
    this.ids.add(id);
    while (this.ids.size > this.limit) {
      const oldest = this.ids.values().next().value;
      if (oldest === void 0) break;
      this.ids.delete(oldest);
    }
    return false;
  }
};
function logChannelError(context, error) {
  try {
    const dir = join(homedir(), ".dsh");
    mkdirSync(dir, { recursive: true, mode: 448 });
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    appendFileSync(
      join(dir, "wecom-channel-errors.log"),
      `${(/* @__PURE__ */ new Date()).toISOString()} ${context}: ${detail}
`,
      { encoding: "utf8", mode: 384 }
    );
  } catch {
  }
}

// src/approvals.ts
function parseApprovalCommand(text) {
  const trimmed = text.trim();
  if (!/^\/(?:approve|reject)(?:\s|$)/iu.test(trimmed)) return void 0;
  const match = /^\/(approve|reject)\s+([0-9]{6})$/iu.exec(trimmed);
  if (match === null) return "invalid";
  return {
    code: match[2],
    outcome: match[1]?.toLowerCase() === "approve" ? "allowed-once" : "rejected"
  };
}
var WeComApprovalRegistry = class {
  constructor(timeoutMs) {
    this.timeoutMs = timeoutMs;
  }
  timeoutMs;
  pending = /* @__PURE__ */ new Map();
  /** Send one approval prompt and await its single decision. */
  async request(conversationId, request, sendPrompt) {
    if (request.signal?.aborted) return "cancelled";
    const code = this.createCode(conversationId);
    const key = approvalKey(conversationId, code);
    const decision = Promise.withResolvers();
    let settled = false;
    let timer;
    const onAbort = () => {
      pending.finish("cancelled");
    };
    const pending = {
      conversationId,
      code,
      toolName: request.toolName,
      finish: (outcome) => {
        if (settled) return false;
        settled = true;
        this.pending.delete(key);
        if (timer !== void 0) clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        decision.resolve(outcome);
        return true;
      }
    };
    this.pending.set(key, pending);
    timer = setTimeout(() => pending.finish("unavailable"), this.timeoutMs);
    request.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await sendPrompt(formatApprovalPrompt(request, code, this.timeoutMs));
    } catch {
      pending.finish("unavailable");
    }
    return decision.promise;
  }
  /** Decide only a request originating from the same WeCom conversation. */
  decide(conversationId, command) {
    const pending = this.pending.get(approvalKey(conversationId, command.code));
    if (pending === void 0 || !pending.finish(command.outcome)) return void 0;
    return {
      code: pending.code,
      outcome: command.outcome,
      toolName: pending.toolName
    };
  }
  /** Cancel every pending request for one conversation. */
  cancelConversation(conversationId) {
    let cancelled = false;
    for (const pending of [...this.pending.values()]) {
      if (pending.conversationId !== conversationId) continue;
      cancelled = pending.finish("cancelled") || cancelled;
    }
    return cancelled;
  }
  /** Cancel every pending request during channel teardown. */
  cancelAll() {
    for (const pending of [...this.pending.values()]) pending.finish("cancelled");
  }
  createCode(conversationId) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const code = String(randomInt(1e5, 1e6));
      if (!this.pending.has(approvalKey(conversationId, code))) return code;
    }
    throw new Error("wecom-channel: could not allocate a unique approval code");
  }
};
function formatApprovalPrompt(request, code, timeoutMs) {
  const toolName = request.toolName.toLowerCase() === "bash" ? "Bash" : request.toolName;
  return [
    toolName + " \u8BF7\u6C42\u6267\u884C\uFF1A" + approvalDetail(request),
    "\u56DE\u590D /approve " + code + " \u6216 /reject " + code,
    "\u8BE5\u5BA1\u6279\u5C06\u5728 " + Math.ceil(timeoutMs / 1e3) + " \u79D2\u540E\u5931\u6548\u3002"
  ].join("\n");
}
function approvalDetail(request) {
  const events = request.agent.session.snapshotEvents();
  let call;
  if (request.callId !== void 0) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "tool/call" && event.data.callId === request.callId) {
        call = event;
        break;
      }
    }
  }
  if (call?.type === "tool/call") {
    try {
      const parsed = JSON.parse(call.data.arguments);
      if (isRecord(parsed) && typeof parsed.command === "string" && parsed.command.trim()) {
        return truncateUtf8(parsed.command, 2e3, "\n[\u547D\u4EE4\u5DF2\u622A\u65AD]");
      }
    } catch {
    }
    if (call.data.arguments.trim()) return truncateUtf8(call.data.arguments, 2e3, "\n[\u53C2\u6570\u5DF2\u622A\u65AD]");
  }
  const fallback = request.reason?.trim() || request.displayReason?.["zh"]?.trim() || request.displayReason?.en?.trim() || "\u672A\u63D0\u4F9B\u64CD\u4F5C\u8BF4\u660E\u3002";
  return truncateUtf8(fallback, 2e3, "\n[\u8BF4\u660E\u5DF2\u622A\u65AD]");
}
function approvalKey(conversationId, code) {
  return conversationId + "\0" + code;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/conversations.ts
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import {
  SessionAlreadyExistsError,
  SessionPersistenceNotFoundError
} from "@deepseek-ai/dsh-session-persistence";
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/inbound-file.ts
import { createHash as createHash2 } from "crypto";
import { chmod, mkdir, readFile, realpath, writeFile } from "fs/promises";
import { isAbsolute as isAbsolute2, join as join2 } from "path";
var MAX_STORED_FILENAME_BYTES = 180;
var WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
function safeFilename(filename, digest) {
  const leaf = (filename ?? "").replaceAll("\\", "/").split("/").at(-1)?.trim() ?? "";
  let cleaned = leaf.replace(/[\u0000-\u001f\u007f<>:"|?*]/gu, "_").replace(/[. ]+$/u, "");
  if (WINDOWS_RESERVED_NAME.test(cleaned)) cleaned = `_${cleaned}`;
  const fallback = `wecom-file-${digest.slice(0, 12)}.bin`;
  const source = cleaned.length === 0 || cleaned === "." || cleaned === ".." ? fallback : cleaned;
  let bounded = "";
  let bytes = 0;
  for (const codePoint of source) {
    const size = Buffer.byteLength(codePoint);
    if (bytes + size > MAX_STORED_FILENAME_BYTES) break;
    bounded += codePoint;
    bytes += size;
  }
  const finalName = bounded.replace(/[. ]+$/u, "");
  return finalName.length === 0 || finalName === "." || finalName === ".." ? fallback : finalName;
}
async function saveInboundFile(root, conversationId, data, filename, maxBytes) {
  if (!isAbsolute2(root)) throw new Error(`wecom-channel: inboundFileDirectory must be absolute, got ${JSON.stringify(root)}`);
  if (data.byteLength > maxBytes) {
    throw new Error(`WeCom file is ${data.byteLength} bytes; configured inbound limit is ${maxBytes} bytes`);
  }
  await mkdir(root, { recursive: true, mode: 448 });
  const canonicalRoot = await realpath(root);
  await chmod(canonicalRoot, 448);
  const conversationKey = createHash2("sha256").update(conversationId).digest("hex").slice(0, 32);
  const digest = createHash2("sha256").update(data).digest("hex");
  const directory = join2(canonicalRoot, conversationKey, digest);
  await mkdir(directory, { recursive: true, mode: 448 });
  const canonicalDirectory = await realpath(directory);
  if (isOutsidePath(canonicalRoot, canonicalDirectory)) {
    throw new Error("wecom-channel: inbound file directory resolves outside its configured root");
  }
  await chmod(canonicalDirectory, 448);
  const name2 = safeFilename(filename, digest);
  const path = join2(canonicalDirectory, name2);
  try {
    await writeFile(path, data, { flag: "wx", mode: 384 });
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    const existing = await readFile(path);
    if (!existing.equals(data)) throw new Error("wecom-channel: existing inbound file does not match its content digest");
  }
  return { path, name: name2, bytes: data.byteLength };
}

// src/inbound.ts
async function inboundContent(ctx, config, client, message, includeImages = true) {
  const scope = message.chattype === "group" ? "WeCom group" : "WeCom private chat";
  const textParts = [`[${scope} message from WeCom user ${shortId(message.from.userid)}]`];
  const images = [];
  const files = [];
  collectMessageContent(message, textParts, images, files);
  collectQuotedContent(message, textParts, images, files);
  const selectedImages = images.slice(0, ctx.attachments.imageLimits.maxImagesPerMessage);
  if (images.length > selectedImages.length) {
    textParts.push(
      `[Note: ${images.length - selectedImages.length} additional WeCom image(s) omitted due to the ${ctx.attachments.imageLimits.maxImagesPerMessage}-image per-message limit.]`
    );
  }
  const imageBlocks = [];
  let totalImageBytes = 0;
  for (const image of selectedImages) {
    const remaining = ctx.attachments.imageLimits.maxMessageImageBytes - totalImageBytes;
    const maxBytes = Math.min(ctx.attachments.imageLimits.maxImageBytes, remaining);
    if (maxBytes <= 0) break;
    const downloaded = await withTimeout(
      client.downloadFile(image.url, image.aeskey),
      config.mediaDownloadTimeoutMs,
      "WeCom encrypted image download"
    );
    if (downloaded.buffer.byteLength > maxBytes) {
      throw new Error(`WeCom image exceeds the ${maxBytes}-byte attachment limit`);
    }
    const mediaType = detectImageMediaType(downloaded.buffer);
    const ref = await ctx.attachments.saveImage({
      data: downloaded.buffer,
      mediaType,
      ...downloaded.filename === void 0 ? {} : { name: downloaded.filename }
    });
    totalImageBytes += ref.bytes;
    if (includeImages) {
      imageBlocks.push({ type: "image", attachment: ref });
    } else {
      const label = downloaded.filename?.trim() || ref.mediaType;
      textParts.push([
        `[WeCom image received: ${label}.`,
        `Stored as Harness attachment ${String(ref.attachmentId)}.`,
        "The selected model is text-only and cannot inspect its pixels.]"
      ].join(" "));
    }
  }
  for (const pending of files) {
    const downloaded = await withTimeout(
      client.downloadFile(pending.content.url, pending.content.aeskey),
      config.mediaDownloadTimeoutMs,
      `WeCom encrypted ${pending.kind} download`
    );
    const stored = await saveInboundFile(
      config.inboundFileDirectory,
      sessionIdFor(config.accountId, message),
      downloaded.buffer,
      downloaded.filename,
      config.maxInboundFileBytes
    );
    const label = pending.quoted ? `Quoted WeCom ${pending.kind}` : `WeCom ${pending.kind}`;
    textParts.push([
      `[${label} received: ${JSON.stringify(stored.name)}; ${stored.bytes} bytes.`,
      `Downloaded and decrypted to local path ${JSON.stringify(stored.path)}.`,
      "Use the available file or shell tools to inspect this attachment when needed.]"
    ].join(" "));
  }
  if (textParts.length === 1 && imageBlocks.length === 0) {
    textParts.push(`[Unsupported WeCom message type: ${message.msgtype}]`);
  }
  return [{ type: "text", text: textParts.join("\n") }, ...imageBlocks];
}
function collectMessageContent(message, text, images, files) {
  switch (message.msgtype) {
    case "text":
      pushText(text, message.text?.content);
      break;
    case "image":
      if (message.image?.url) images.push(message.image);
      break;
    case "mixed":
      collectMixed(message.mixed?.msg_item ?? [], text, images);
      break;
    case "voice":
      if (message.voice?.content?.trim()) text.push(`[Voice transcription]
${message.voice.content.trim()}`);
      break;
    case "file":
      if (message.file?.url) files.push({ content: message.file, kind: "file", quoted: false });
      break;
    case "video":
      if (message.video?.url) files.push({ content: message.video, kind: "video", quoted: false });
      break;
    default:
      break;
  }
}
function collectQuotedContent(message, text, images, files) {
  const quote = message.quote;
  if (quote === void 0) return;
  if (quote.msgtype === "text") pushText(text, quote.text?.content, "[Quoted text]\n");
  if (quote.msgtype === "image" && quote.image?.url) images.push(quote.image);
  if (quote.msgtype === "mixed") collectMixed(quote.mixed?.msg_item ?? [], text, images, "[Quoted text]\n");
  if (quote.msgtype === "voice") pushText(text, quote.voice?.content, "[Quoted voice transcription]\n");
  if (quote.msgtype === "file" && quote.file?.url) {
    files.push({ content: quote.file, kind: "file", quoted: true });
  }
}
function collectMixed(items, text, images, prefix = "") {
  for (const item of items) {
    if (item.msgtype === "text") pushText(text, item.text?.content, prefix);
    if (item.msgtype === "image" && item.image?.url) images.push(item.image);
  }
}
function pushText(target, value, prefix = "") {
  const normalized = value?.trim();
  if (normalized) target.push(prefix + normalized);
}
function shortId(value) {
  return value.length <= 8 ? value : value.slice(0, 8);
}
function detectImageMediaType(data) {
  if (startsWith(data, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (startsWith(data, [255, 216, 255])) return "image/jpeg";
  if (startsWith(data, [71, 73, 70, 56])) return "image/gif";
  if (data.byteLength >= 12 && startsWith(data, [82, 73, 70, 70]) && data[8] === 87 && data[9] === 69 && data[10] === 66 && data[11] === 80) return "image/webp";
  throw new Error("WeCom image has an unsupported or unrecognized format");
}
function startsWith(data, prefix) {
  return data.byteLength >= prefix.length && prefix.every((byte, index) => data[index] === byte);
}

// src/outbound-file.ts
import { open, realpath as realpath2, stat } from "fs/promises";
import { basename, isAbsolute as isAbsolute3, resolve } from "path";
var READ_CHUNK_BYTES = 64 * 1024;
async function resolveOutboundFile(cwd, requestedPath, maxBytes) {
  if (requestedPath.trim().length === 0) throw new Error("wecom_send_file: path must not be empty");
  let root;
  try {
    root = await realpath2(cwd);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) throw new Error(`wecom_send_file: configured cwd does not exist: ${JSON.stringify(cwd)}`);
    throw error;
  }
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) {
    throw new Error(`wecom_send_file: configured cwd is not a directory: ${JSON.stringify(cwd)}`);
  }
  const unresolved = isAbsolute3(requestedPath) ? requestedPath : resolve(root, requestedPath);
  let path;
  try {
    path = await realpath2(unresolved);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      throw new Error(`wecom_send_file: file does not exist: ${JSON.stringify(requestedPath)}`);
    }
    throw error;
  }
  if (isOutsidePath(root, path)) {
    throw new Error(`wecom_send_file: file resolves outside configured cwd: ${JSON.stringify(requestedPath)}`);
  }
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`wecom_send_file: path is not a regular file: ${JSON.stringify(requestedPath)}`);
  if (info.size > maxBytes) {
    throw new Error(`wecom_send_file: file is ${info.size} bytes; configured limit is ${maxBytes} bytes`);
  }
  return { path, name: basename(path), bytes: info.size };
}
async function readOutboundFile(file, maxBytes) {
  const handle = await open(file.path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`wecom_send_file: path is not a regular file: ${JSON.stringify(file.path)}`);
    }
    if (info.size > maxBytes) {
      throw new Error(`wecom_send_file: file is ${info.size} bytes; configured limit is ${maxBytes} bytes`);
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const remainingBudget = maxBytes - total + 1;
      const toRead = Math.min(READ_CHUNK_BYTES, remainingBudget);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`wecom_send_file: file exceeds configured limit of ${maxBytes} bytes`);
      }
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

// src/conversations.ts
var ConversationManager = class {
  constructor(ctx, config, sendFile) {
    this.ctx = ctx;
    this.config = config;
    this.sendFile = sendFile;
    this.approvals = new WeComApprovalRegistry(config.approvalTimeoutMs);
  }
  ctx;
  config;
  sendFile;
  bindings = /* @__PURE__ */ new Map();
  creations = /* @__PURE__ */ new Map();
  queues = /* @__PURE__ */ new Map();
  activeTurns = /* @__PURE__ */ new Map();
  generations = /* @__PURE__ */ new Map();
  approvals;
  persistedIds = /* @__PURE__ */ new Set();
  disposed = false;
  /** Snapshot persisted identities once before accepting traffic. */
  async initialize() {
    const headers = await this.ctx.sessionPersistence.list();
    this.persistedIds = new Set(
      headers.map((entry) => String(entry.header?.id ?? "").trim()).filter(Boolean)
    );
  }
  /** Process one inbound message after earlier work in the same WeCom conversation. */
  process(message, client, sendApprovalPrompt = () => Promise.reject(new Error("WeCom approval prompt sender is unavailable"))) {
    const baseId = sessionIdFor(this.config.accountId, message);
    return this.enqueue(baseId, () => this.processNow(this.currentSessionId(baseId), message, client, sendApprovalPrompt));
  }
  /** End the current WeCom conversation session while retaining its history. */
  async reset(message) {
    const baseId = sessionIdFor(this.config.accountId, message);
    this.cancel(message);
    await this.enqueue(baseId, async () => {
      const id = this.currentSessionId(baseId);
      const binding = this.bindings.get(id);
      if (binding !== void 0) {
        this.bindings.delete(id);
        await binding.release();
      }
      const generation = this.generationFor(baseId);
      if (!Number.isSafeInteger(generation + 1)) throw new Error("WeCom conversation generation is exhausted");
      this.generations.set(baseId, generation + 1);
      await this.getOrCreate(this.currentSessionId(baseId));
    });
  }
  /** Execute a registered Harness command against the current WeCom session. */
  executeCommand(message, line, sendApprovalPrompt = () => Promise.reject(new Error("WeCom approval prompt sender is unavailable"))) {
    const baseId = sessionIdFor(this.config.accountId, message);
    return this.enqueue(baseId, () => this.runScopedTurn(this.currentSessionId(baseId), message, sendApprovalPrompt, async (agent, start) => {
      const deadline = Date.now() + this.config.responseTimeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`DeepSeek Harness command timed out after ${this.config.responseTimeoutMs}ms`));
      }, this.config.responseTimeoutMs);
      try {
        const execution = await this.ctx.commands.execute(agent, line, [], controller.signal);
        if (execution === void 0) return { execution, response: void 0 };
        const remainingMs = Math.max(1, deadline - Date.now());
        try {
          await withTimeout(agent.whenIdle(), remainingMs, "DeepSeek Harness command response");
        } catch (error) {
          this.cancelAgentOnTimeout(agent);
          throw error;
        }
        const events = agent.session.snapshotEvents(start);
        const response = events.some((event) => event.type === "assistant/message") ? await this.collectReply(events) : void 0;
        return { execution, response };
      } finally {
        clearTimeout(timer);
      }
    }));
  }
  /** Cancel active work for one WeCom conversation. */
  cancel(message) {
    const baseId = sessionIdFor(this.config.accountId, message);
    const id = this.currentSessionId(baseId);
    const approvalCancelled = this.approvals.cancelConversation(id);
    const agent = this.bindings.get(id)?.agent ?? this.ctx.agents.get(SessionId(id));
    if (agent === void 0 || agent.status === "idle") return approvalCancelled;
    agent.cancel({ kind: "user" });
    return true;
  }
  /** Resolve a pending approval from its originating WeCom conversation. */
  decideApproval(message, command) {
    const baseId = sessionIdFor(this.config.accountId, message);
    return this.approvals.decide(this.currentSessionId(baseId), command);
  }
  /** Dispose every bridge-owned Agent after queued message work settles. */
  async dispose() {
    this.disposed = true;
    this.approvals.cancelAll();
    for (const id of this.activeTurns.keys()) {
      const agent = this.bindings.get(id)?.agent ?? this.ctx.agents.get(SessionId(id));
      if (agent !== void 0 && agent.status !== "idle") {
        try {
          agent.cancel?.({ kind: "disposed" });
        } catch {
        }
      }
    }
    await Promise.allSettled(this.queues.values());
    await Promise.allSettled([...this.bindings.values()].map((binding) => binding.release()));
    this.bindings.clear();
    this.activeTurns.clear();
  }
  enqueue(baseId, operation) {
    const previous = this.queues.get(baseId) ?? Promise.resolve();
    const current = previous.catch(() => void 0).then(() => {
      if (this.disposed) throw new Error("wecom-channel: conversation manager is disposed");
      return operation();
    });
    const tracked = current.then(() => void 0, () => void 0).finally(() => {
      if (this.queues.get(baseId) === tracked) this.queues.delete(baseId);
    });
    this.queues.set(baseId, tracked);
    return current;
  }
  currentSessionId(baseId) {
    const generation = this.generationFor(baseId);
    return generation === 0 ? baseId : `${baseId}-n${generation}`;
  }
  generationFor(baseId) {
    const cached = this.generations.get(baseId);
    if (cached !== void 0) return cached;
    const prefix = `${baseId}-n`;
    let generation = 0;
    for (const id of this.persistedIds) {
      if (!id.startsWith(prefix)) continue;
      const suffix = id.slice(prefix.length);
      if (!/^[1-9][0-9]*$/u.test(suffix)) continue;
      const candidate = Number(suffix);
      if (Number.isSafeInteger(candidate)) generation = Math.max(generation, candidate);
    }
    this.generations.set(baseId, generation);
    return generation;
  }
  async runScopedTurn(id, message, sendApprovalPrompt, action) {
    const binding = await this.getOrCreate(id);
    const agent = binding.agent;
    await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, "DeepSeek Harness conversation availability");
    const start = agent.session.seq;
    this.activeTurns.set(id, chatTarget(message));
    const stopApprovalAnswerer = agent.ctx.on(
      "approval/request",
      (request) => this.approvals.request(id, request, sendApprovalPrompt),
      { prepend: true }
    );
    try {
      return await action(agent, start);
    } finally {
      stopApprovalAnswerer();
      this.approvals.cancelConversation(id);
      this.activeTurns.delete(id);
    }
  }
  cancelAgentOnTimeout(agent) {
    try {
      agent.cancel?.({ kind: "hook", reason: "wecom-response-timeout" });
    } catch {
    }
  }
  async processNow(id, message, client, sendApprovalPrompt) {
    return this.runScopedTurn(id, message, sendApprovalPrompt, async (agent, start) => {
      const content = await inboundContent(this.ctx, this.config, client, message, await this.includeImages(agent));
      agent.followup(createUserMessage({ content, source: { kind: "user" } }));
      try {
        await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, "DeepSeek Harness response");
      } catch (error) {
        this.cancelAgentOnTimeout(agent);
        throw error;
      }
      return await this.collectReply(agent.session.snapshotEvents(start));
    });
  }
  async includeImages(agent) {
    if (this.config.imageInputMode === "always") return true;
    if (this.config.imageInputMode === "never") return false;
    const selection = agent.model?.current() ?? agent.options;
    const { provider, model } = selection;
    if (provider === void 0 || model === void 0) return false;
    try {
      const info = await this.ctx.llm.resolveModelInfo(provider, model);
      return info.inputModalities?.includes("image") ?? false;
    } catch {
      return false;
    }
  }
  async getOrCreate(id) {
    const sessionId = SessionId(id);
    const existing = this.bindings.get(id);
    if (existing !== void 0 && this.ctx.agents.get(sessionId) === existing.agent) return existing;
    if (existing !== void 0) {
      this.bindings.delete(id);
      await existing.release();
    }
    const pending = this.creations.get(id);
    if (pending !== void 0) return pending;
    const creation = this.createOrResume(id).finally(() => this.creations.delete(id));
    this.creations.set(id, creation);
    const binding = await creation;
    this.bindings.set(id, binding);
    return binding;
  }
  async createOrResume(id) {
    const sessionId = SessionId(id);
    const live = this.ctx.agents.get(sessionId);
    if (live !== void 0) return this.borrowAgent(live, id);
    const current = this.ctx.agentDefaultModel.currentSelection();
    const agentOptions = { provider: current.provider, model: current.model };
    const agentPreset = this.resolveAgentPreset();
    if (this.persistedIds.has(id)) {
      const resumed = await this.tryResume(sessionId, id, agentPreset, agentOptions);
      if (resumed !== void 0) return resumed;
    }
    try {
      const handle = await this.ctx.agents.create({
        sessionId,
        meta: { cwd: this.config.cwd, agentPreset },
        agentOptions,
        setup: (agentCtx) => this.setupAgent(agentCtx, agentPreset, id)
      });
      this.persistedIds.add(id);
      return this.ownAgent(handle);
    } catch (error) {
      const raced = this.ctx.agents.get(sessionId);
      if (raced !== void 0) return this.borrowAgent(raced, id);
      if (isNamedError(error, SessionAlreadyExistsError, "SessionAlreadyExistsError")) {
        this.persistedIds.add(id);
        const resumed = await this.tryResume(sessionId, id, agentPreset, agentOptions);
        if (resumed !== void 0) return resumed;
      }
      throw error;
    }
  }
  async tryResume(sessionId, id, agentPreset, agentOptions) {
    try {
      return this.ownAgent(await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: (agentCtx) => this.setupAgent(agentCtx, agentPreset, id)
      }));
    } catch (error) {
      const raced = this.ctx.agents.get(sessionId);
      if (raced !== void 0) return this.borrowAgent(raced, id);
      if (isNamedError(error, SessionPersistenceNotFoundError, "SessionPersistenceNotFoundError")) {
        this.persistedIds.delete(id);
        return void 0;
      }
      throw error;
    }
  }
  ownAgent(handle) {
    return { agent: handle.agent, release: () => handle.dispose() };
  }
  borrowAgent(agent, id) {
    const disposeInstructions = this.registerWeComInstructions(agent.ctx, id);
    const disposeTool = this.registerFileTool(agent.ctx, id);
    let released = false;
    return {
      agent,
      release: async () => {
        if (released) return;
        released = true;
        disposeTool();
        disposeInstructions();
      }
    };
  }
  resolveAgentPreset() {
    return this.config.agentPreset ?? this.ctx.agentPresets.defaultId;
  }
  async setupAgent(agentCtx, agentPreset, id) {
    await this.ctx.agentPresets.mount(agentCtx, agentPreset);
    this.registerWeComInstructions(agentCtx, id);
    this.registerFileTool(agentCtx, id);
  }
  registerWeComInstructions(agentCtx, id) {
    return agentCtx.systemPrompt.section({
      name: "channel:wecom",
      order: 190,
      text: () => this.activeTurns.has(id) ? this.config.systemPrompt : ""
    });
  }
  registerFileTool(agentCtx, id) {
    return agentCtx.tools.register(defineTool({
      name: "wecom_send_file",
      description: "Send one existing regular file from the configured workspace to the user who initiated the current WeCom turn. Use this when the WeCom user asks to receive or download a local file. The path may be absolute or relative to the workspace; paths outside the workspace and files over the configured size limit are rejected. Never use it for credentials or secrets.",
      parameters: {
        path: {
          type: "string",
          required: true,
          description: "Absolute path within the configured workspace, or a path relative to that workspace."
        }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string", required: true },
            bytes: { type: "number", required: true }
          }
        },
        render: (_args, value) => [{
          type: "text",
          text: `Sent ${JSON.stringify(value.name)} (${value.bytes} bytes) to the current WeCom conversation.`
        }]
      },
      execute: async (args, exec) => {
        const target = this.activeTurns.get(id);
        if (target === void 0) {
          throw new Error("wecom_send_file: no active WeCom turn; this tool cannot send files from another channel");
        }
        exec.signal.throwIfAborted();
        const file = await resolveOutboundFile(this.config.cwd, args.path, this.config.maxOutboundFileBytes);
        exec.signal.throwIfAborted();
        await this.sendFile(target, file);
        return { name: file.name, bytes: file.bytes };
      },
      presentCall: (args) => ({
        card: "generic",
        title: `Send file ${args.path}`,
        kind: "execute",
        rawInput: args.path,
        locations: [{ path: args.path }]
      })
    }));
  }
  async collectReply(events) {
    const texts = [];
    const images = [];
    for (const event of events) {
      if (event.type !== "assistant/message") continue;
      for (const block of event.data.message.content) {
        if (block.type === "text" && block.text.trim()) texts.push(block.text.trim());
        if (block.type === "image") {
          const stored = await this.ctx.attachments.readImage(block.attachment);
          images.push({
            data: stored.data,
            mediaType: stored.ref.mediaType,
            ...stored.ref.name === void 0 ? {} : { name: stored.ref.name }
          });
        }
      }
    }
    let finalTurn;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "turn/end") {
        finalTurn = event;
        break;
      }
    }
    if (texts.length === 0 && finalTurn?.data.reason.kind === "error") {
      return { text: `\u5904\u7406\u5931\u8D25\uFF08${finalTurn.data.reason.error.code}\uFF09\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`, images };
    }
    if (texts.length === 0 && images.length === 0 && finalTurn?.data.reason.kind === "aborted") {
      return { text: "\u5DF2\u53D6\u6D88\u5F53\u524D\u751F\u6210\u3002", images };
    }
    if (texts.length === 0 && images.length === 0) {
      return { text: "\u5904\u7406\u5B8C\u6210\uFF0C\u4F46\u6CA1\u6709\u751F\u6210\u53EF\u53D1\u9001\u7684\u5185\u5BB9\u3002", images };
    }
    return { text: texts.join("\n\n"), images };
  }
};
function isNamedError(error, ErrorClass, expectedName) {
  return error instanceof ErrorClass || error instanceof Error && error.name === expectedName;
}

// src/bridge.ts
var OUTBOUND_TEST_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAYAAADDhn8LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAACn0lEQVR4nO3XsZFCQRDEUDIhxA28g1gS4JwrCmQ8QwmoR/vh8Ty74MAN7K2DBzHicAP704FABCKQIxBH4CG4/3HgC+JwPB5HII7AQ3B9QRyBh+B81oGfWKIS1RGII/AQXF8QR+AhOH5iOQIPwf2WA/9BHJsH5wjEEXgIri+II/AQHD+xHIGH4PoP4gg8BOf3DvxJD4yAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwAroOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs60AggRGwrAOBBEbAsg4EEhgByzoQSGAELOtAIIERsKwDgQRGwLIOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs6+AFcF3qQZOWm4IAAAAASUVORK5CYII=",
  "base64"
);
var OUTBOUND_TEST_FILE = Buffer.from("DeepSeek Harness WeCom file upload test\n", "utf8");
var WeComHarnessBridge = class {
  constructor(ctx, config, clientFactory = (options) => new WSClient(options)) {
    this.ctx = ctx;
    this.config = config;
    this.clientFactory = clientFactory;
    if (!isAbsolute4(config.cwd)) throw new Error(`wecom-channel: cwd must be absolute, got ${JSON.stringify(config.cwd)}`);
    if (!isAbsolute4(config.inboundFileDirectory)) {
      throw new Error(
        `wecom-channel: inboundFileDirectory must be absolute, got ${JSON.stringify(config.inboundFileDirectory)}`
      );
    }
    if (config.approvalTimeoutMs >= config.responseTimeoutMs) {
      throw new Error("wecom-channel: approvalTimeoutMs must be less than responseTimeoutMs");
    }
    this.log = ctx.logger("deepseek-harness-wecom");
    this.conversations = new ConversationManager(ctx, config, (target, file) => this.sendLocalFile(target, file));
    this.seen = new SeenMessageIds(config.maxSeenMessageIds);
    this.allowedHarnessCommands = new Set(config.allowedHarnessCommands);
    this.singleAllowFrom = new Set(config.singleAllowFrom);
    this.groupAllowFrom = new Set(config.groupAllowFrom);
  }
  ctx;
  config;
  clientFactory;
  log;
  conversations;
  seen;
  allowedHarnessCommands;
  singleAllowFrom;
  groupAllowFrom;
  client;
  cancelStartup;
  stopping = false;
  /** Stay dormant without credentials, or authenticate and wait for WeCom readiness. */
  async start() {
    if (this.stopping) return;
    if (!this.config.botId.trim()) {
      this.log.info("WeCom channel is inactive: configure botId or WECOM_BOT_ID to enable it");
      return;
    }
    if (!this.config.secretRef.trim()) {
      this.log.warn("WeCom channel is inactive: secretRef is empty");
      return;
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.config.secretRef));
    if (this.stopping) return;
    const secret = resolved?.value.trim();
    if (!secret) {
      this.log.warn(
        "WeCom channel is inactive: credential %s is not configured",
        JSON.stringify(this.config.secretRef)
      );
      return;
    }
    await this.conversations.initialize();
    if (this.stopping) return;
    const client = this.createClient(secret);
    this.client = client;
    const ready = Promise.withResolvers();
    let readySettled = false;
    const resolveReady = () => {
      if (readySettled) return;
      readySettled = true;
      ready.resolve();
    };
    const rejectReady = (error) => {
      if (readySettled) return;
      readySettled = true;
      ready.reject(error);
    };
    this.cancelStartup = () => rejectReady(new Error("wecom-channel: startup cancelled because bridge is stopping"));
    client.on("connected", () => this.log.info("WeCom WebSocket connected; authenticating"));
    client.on("authenticated", resolveReady);
    client.on("disconnected", (reason) => {
      if (!this.stopping) this.log.warn("WeCom WebSocket disconnected: %s", reason);
    });
    client.on("reconnecting", (attempt) => this.log.warn("WeCom WebSocket reconnect attempt %d", attempt));
    client.on("error", (error) => {
      if (error instanceof WSAuthFailureError || error instanceof WSReconnectExhaustedError) {
        rejectReady(error);
      }
      if (!this.stopping) this.log.error("WeCom WebSocket error: %s", error.message);
    });
    client.on("event.disconnected_event", () => {
      if (!this.stopping) this.log.error("WeCom connection was replaced by another client for this Bot ID");
    });
    client.on("message", (frame) => this.handleMessage(frame).catch((error) => {
      this.log.error("WeCom message handler rejected: %s", String(error));
      logChannelError("handleMessage", error);
    }));
    client.on("event.enter_chat", (frame) => this.handleWelcome(frame).catch((error) => {
      this.log.error("WeCom welcome handler rejected: %s", String(error));
      logChannelError("handleWelcome", error);
    }));
    try {
      client.connect();
      await withTimeout(ready.promise, this.config.startupTimeoutMs, "WeCom authentication");
      this.log.info("WeCom AI Bot authenticated for Bot ID %s", this.config.botId);
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      this.cancelStartup = void 0;
    }
  }
  /** Stop ingress and drain owned conversations. */
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.cancelStartup?.();
    this.cancelStartup = void 0;
    this.client?.disconnect();
    await this.conversations.dispose();
  }
  createClient(secret) {
    const sdkLogger = {
      debug: (message, ...args) => this.log.debug(message, ...args),
      info: (message, ...args) => this.log.info(message, ...args),
      warn: (message, ...args) => this.log.warn(message, ...args),
      error: (message, ...args) => this.log.error(message, ...args)
    };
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
      plug_version: "dsh-wecom-channel/0.2.0"
    });
  }
  async handleWelcome(frame) {
    if (!this.config.welcomeText.trim()) return;
    try {
      await withTimeout(
        this.requireClient().replyWelcome(frame, {
          msgtype: "text",
          text: { content: truncateUtf8(this.config.welcomeText, this.config.maxReplyBytes) }
        }),
        this.config.sendTimeoutMs,
        "WeCom welcome reply"
      );
    } catch (error) {
      this.log.error("WeCom welcome reply failed: %s", String(error));
    }
  }
  async handleMessage(frame) {
    const message = frame.body;
    if (message === void 0 || !this.allowed(message) || this.seen.hasOrAdd(message.msgid)) return;
    try {
      const command = slashCommand(message);
      const approvalCommand = parseApprovalCommand(command?.line ?? "");
      if (approvalCommand === "invalid") {
        await this.sendReply(frame, {
          text: "\u5BA1\u6279\u547D\u4EE4\u683C\u5F0F\u4E0D\u6B63\u786E\u3002\u8BF7\u56DE\u590D /approve 123456 \u6216 /reject 123456\u3002",
          images: []
        });
        return;
      }
      if (approvalCommand !== void 0) {
        const resolved = this.conversations.decideApproval(message, approvalCommand);
        const text = resolved === void 0 ? "\u6CA1\u6709\u627E\u5230\u5F85\u5904\u7406\u7684\u5BA1\u6279 " + approvalCommand.code + "\uFF1B\u5B83\u53EF\u80FD\u5DF2\u5B8C\u6210\u3001\u53D6\u6D88\u6216\u8D85\u65F6\u3002" : resolved.outcome === "allowed-once" ? "\u5DF2\u6279\u51C6 " + resolved.toolName + "\uFF08" + resolved.code + "\uFF09\uFF0C\u6B63\u5728\u7EE7\u7EED\u6267\u884C\u3002" : "\u5DF2\u62D2\u7EDD " + resolved.toolName + "\uFF08" + resolved.code + "\uFF09\u3002";
        await this.sendReply(frame, { text, images: [] });
        return;
      }
      if (command !== void 0) {
        await this.handleSlashCommand(frame, message, command);
        return;
      }
      const reply = await this.conversations.process(
        message,
        this.requireClient(),
        (text) => this.sendApprovalPrompt(frame, text)
      );
      await this.sendReply(frame, reply);
    } catch (error) {
      this.log.error("WeCom message %s failed: %s", message.msgid, String(error));
      logChannelError("handleMessage-caught", error);
      try {
        await this.sendReply(frame, { text: "\u5904\u7406\u6D88\u606F\u65F6\u53D1\u751F\u9519\u8BEF\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002", images: [] });
      } catch (sendError) {
        this.log.error("WeCom error reply failed: %s", String(sendError));
      }
    }
  }
  async handleSlashCommand(frame, message, command) {
    switch (command.name) {
      case "bot-ping":
        await this.sendReply(frame, { text: "pong \u2014 DeepSeek Harness \u4F01\u5FAE\u673A\u5668\u4EBA\u5DF2\u8FDE\u63A5\u3002", images: [] });
        return;
      case "help":
      case "bot-help":
        await this.sendReply(frame, { text: this.helpText(), images: [] });
        return;
      case "new":
      case "reset":
        await this.conversations.reset(message);
        await this.sendReply(frame, {
          text: "\u5DF2\u5F00\u542F\u65B0\u5BF9\u8BDD\u3002\u4E0B\u4E00\u6761\u6D88\u606F\u4F1A\u4F7F\u7528\u5168\u65B0\u7684 Harness \u4E0A\u4E0B\u6587\uFF0C\u65E7\u4F1A\u8BDD\u5386\u53F2\u4ECD\u4FDD\u7559\u5728\u7F51\u9875\u7AEF\u3002",
          images: []
        });
        return;
      case "bot-image-test":
        await this.sendReply(frame, {
          text: "\u84DD\u8272\u6D4B\u8BD5\u56FE\u7247\u53D1\u9001\u6210\u529F\u3002",
          images: [{ data: OUTBOUND_TEST_PNG, mediaType: "image/png", name: "wecom-image-test.png" }]
        });
        return;
      case "bot-file-test":
        await this.sendMedia(
          chatTarget(message),
          OUTBOUND_TEST_FILE,
          "file",
          "wecom-file-test.txt",
          "WeCom file"
        );
        await this.sendReply(frame, { text: "\u6587\u672C\u9644\u4EF6\u53D1\u9001\u6210\u529F\u3002", images: [] });
        return;
      case "bot-cancel": {
        const cancelled = this.conversations.cancel(message);
        await this.sendReply(frame, {
          text: cancelled ? "\u5DF2\u8BF7\u6C42\u53D6\u6D88\u5F53\u524D\u751F\u6210\u3002" : "\u5F53\u524D\u6CA1\u6709\u6B63\u5728\u751F\u6210\u7684\u56DE\u590D\u3002",
          images: []
        });
        return;
      }
      case "bot-status":
        await this.sendReply(frame, {
          text: "\u4F01\u5FAE\u957F\u8FDE\u63A5\u6B63\u5E38\uFF0CDeepSeek Harness \u4F1A\u8BDD\u6309\u5355\u804A/\u7FA4\u804A\u72EC\u7ACB\u6301\u4E45\u5316\u3002",
          images: []
        });
        return;
      case "export":
        await this.sendReply(frame, {
          text: "/export \u4F9D\u8D56\u7F51\u9875\u4E0B\u8F7D\u754C\u9762\uFF0C\u4F01\u5FAE\u6682\u4E0D\u652F\u6301\u3002\u4F1A\u8BDD\u5185\u5BB9\u6CA1\u6709\u53D1\u9001\u7ED9\u6A21\u578B\u3002",
          images: []
        });
        return;
      default:
        break;
    }
    if (this.allowedHarnessCommands.has(command.name)) {
      const outcome = await this.conversations.executeCommand(
        message,
        command.line,
        (text) => this.sendApprovalPrompt(frame, text)
      );
      await this.sendReply(frame, this.commandReply(command.name, outcome));
      return;
    }
    await this.sendReply(frame, {
      text: `\u672A\u77E5\u6216\u672A\u5F00\u653E\u7684\u547D\u4EE4 /${command.name}\u3002\u8BE5\u5185\u5BB9\u6CA1\u6709\u53D1\u9001\u7ED9\u6A21\u578B\uFF1B\u53D1\u9001 /help \u67E5\u770B\u53EF\u7528\u547D\u4EE4\u3002`,
      images: []
    });
  }
  async sendApprovalPrompt(frame, text) {
    try {
      await this.sendReply(frame, { text, images: [] });
    } catch (error) {
      this.log.warn("WeCom approval prompt send failed: %s", String(error));
      throw error;
    }
  }
  helpText() {
    const harnessCommands = [...this.allowedHarnessCommands].map((name2) => `/${name2}`).join("\u3001") || "\uFF08\u672A\u5F00\u653E\uFF09";
    return [
      "DeepSeek Harness \u4F01\u5FAE\u673A\u5668\u4EBA",
      "/new \u2014 \u5F00\u542F\u5168\u65B0\u7684\u6301\u4E45\u4F1A\u8BDD\uFF0C\u65E7\u5386\u53F2\u4FDD\u7559",
      "/reset \u2014 /new \u7684\u522B\u540D",
      "/help\u3001/bot-help \u2014 \u663E\u793A\u672C\u5E2E\u52A9",
      "/bot-ping \u2014 \u68C0\u67E5\u8FDE\u901A\u6027",
      "/bot-image-test \u2014 \u53D1\u9001\u4E00\u5F20\u84DD\u8272\u56FE\u7247\uFF0C\u68C0\u67E5\u56FE\u7247\u51FA\u7AD9\u94FE\u8DEF",
      "/bot-file-test \u2014 \u53D1\u9001\u4E00\u4E2A\u6587\u672C\u9644\u4EF6\uFF0C\u68C0\u67E5\u6587\u4EF6\u51FA\u7AD9\u94FE\u8DEF",
      "/bot-status \u2014 \u67E5\u770B\u5F53\u524D\u4F1A\u8BDD\u72B6\u6001",
      "/bot-cancel \u2014 \u53D6\u6D88\u5F53\u524D\u751F\u6210",
      "/approve 123456 \u2014 \u6279\u51C6\u4E00\u6B21\u5F85\u5904\u7406\u5DE5\u5177\u8C03\u7528",
      "/reject 123456 \u2014 \u62D2\u7EDD\u4E00\u6B21\u5F85\u5904\u7406\u5DE5\u5177\u8C03\u7528",
      `\u5DF2\u5F00\u653E\u7684 Harness \u547D\u4EE4\uFF1A${harnessCommands}\uFF08\u4EC5\u5728\u5F53\u524D preset \u6CE8\u518C\u540E\u53EF\u7528\uFF09`,
      "\u5176\u4ED6\u659C\u6760\u547D\u4EE4\u4F1A\u88AB\u63D2\u4EF6\u62D2\u7EDD\uFF0C\u4E0D\u4F1A\u9001\u7ED9\u6A21\u578B\uFF1B\u666E\u901A\u6D88\u606F\u4F1A\u4EA4\u7ED9\u5F53\u524D Harness \u9ED8\u8BA4\u6A21\u578B\u5904\u7406\u3002"
    ].join("\n");
  }
  commandReply(name2, outcome) {
    if (outcome.execution === void 0) {
      return {
        text: `\u5F53\u524D\u4F1A\u8BDD\u7684 agent preset \u6CA1\u6709\u6CE8\u518C /${name2}\u3002\u8BE5\u5185\u5BB9\u6CA1\u6709\u53D1\u9001\u7ED9\u6A21\u578B\u3002`,
        images: []
      };
    }
    const direct = outcome.execution.result.text?.trim() || (outcome.execution.result.kind === "success" ? `/${name2} \u5DF2\u6267\u884C\u3002` : `/${name2} \u6267\u884C\u5931\u8D25\u3002`);
    const text = outcome.response?.text ? `${direct}

${outcome.response.text}` : direct;
    return {
      text,
      images: outcome.response?.images ?? []
    };
  }
  allowed(message) {
    const group = message.chattype === "group";
    const policy = group ? this.config.groupPolicy : this.config.singlePolicy;
    const allow = group ? this.groupAllowFrom : this.singleAllowFrom;
    if (policy === "disabled") return false;
    return policy === "open" || allow.has(message.from.userid);
  }
  async sendReply(frame, reply) {
    const message = frame.body;
    if (message === void 0) throw new Error("WeCom reply frame has no message body");
    const inline = reply.images.filter(
      (image) => (image.mediaType === "image/png" || image.mediaType === "image/jpeg") && image.data.byteLength <= 10 * 1024 * 1024
    ).slice(0, 10);
    const inlineSet = new Set(inline);
    const active = reply.images.filter((image) => !inlineSet.has(image));
    const msgItems = inline.map((image) => {
      const buf = toBuffer(image.data);
      return {
        msgtype: "image",
        image: {
          base64: buf.toString("base64"),
          md5: createHash3("md5").update(buf).digest("hex")
        }
      };
    });
    const fallback = reply.images.length > 0 ? "\u56FE\u7247\u56DE\u590D" : "\u5904\u7406\u5B8C\u6210\u3002";
    const text = truncateUtf8(reply.text || fallback, this.config.maxReplyBytes);
    const streamId = generateReqId("dsh");
    await this.retry(async () => withTimeout(
      this.requireClient().replyStream(frame, streamId, text, true, msgItems),
      this.config.sendTimeoutMs,
      "WeCom reply send"
    ));
    for (const image of active) {
      const filename = image.name?.trim() || imageFilename(image.mediaType);
      await this.sendMedia(chatTarget(message), toBuffer(image.data), "image", filename, "WeCom image");
    }
  }
  async sendLocalFile(target, file) {
    const data = await readOutboundFile(file, this.config.maxOutboundFileBytes);
    await this.sendMedia(target, data, "file", file.name, "WeCom file");
  }
  async sendMedia(target, data, mediaType, filename, operation) {
    const uploaded = await this.retry(async () => withTimeout(
      this.requireClient().uploadMedia(data, { type: mediaType, filename }),
      this.config.sendTimeoutMs,
      `${operation} upload`
    ));
    await this.retry(async () => withTimeout(
      this.requireClient().sendMediaMessage(target, mediaType, uploaded.media_id),
      this.config.sendTimeoutMs,
      `${operation} send`
    ));
  }
  async retry(operation) {
    let lastError;
    for (let attempt = 0; attempt <= this.config.sendRetries; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (this.stopping || attempt >= this.config.sendRetries) break;
        await new Promise((resolve2) => setTimeout(resolve2, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }
  requireClient() {
    if (this.client === void 0 || !this.client.isConnected) {
      throw new Error("wecom-channel: client is not connected");
    }
    return this.client;
  }
};
function slashCommand(message) {
  let line;
  if (message.msgtype === "text") {
    line = message.text?.content?.trim() ?? "";
  } else if (message.msgtype === "mixed") {
    const mixed = message.mixed;
    line = (mixed?.msg_item ?? []).filter((item) => item.msgtype === "text").map((item) => item.text?.content ?? "").join("").trim();
  } else {
    return void 0;
  }
  if (message.chattype === "group") {
    line = line.replace(/^@[^\s\u2005]+[\s\u2005]+/u, "");
  }
  const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/iu.exec(line);
  if (match === null) return void 0;
  const rawName = match[1];
  if (rawName === void 0) return void 0;
  const name2 = rawName.toLowerCase();
  return { name: name2, line: `/${name2}${line.slice(match[0].length)}` };
}
function imageFilename(mediaType) {
  if (mediaType === "image/jpeg") return "image.jpg";
  if (mediaType === "image/gif") return "image.gif";
  if (mediaType === "image/webp") return "image.webp";
  return "image.png";
}

// src/config.ts
import { tmpdir } from "os";
import { join as join3 } from "path";
import z from "@deepseek-ai/schemastery";
var WECOM_FILE_MAX_BYTES = 20 * 1024 * 1024;
var DEFAULT_WECOM_INBOUND_FILE_DIRECTORY = join3(
  tmpdir(),
  `deepseek-harness-wecom-${typeof process.getuid === "function" ? process.getuid() : "current-user"}`,
  "inbound"
);
var COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u;
var Config = z.object({
  botId: z.string().default(""),
  secretRef: z.string().default("WECOM_BOT_SECRET"),
  accountId: z.string().default("default"),
  cwd: z.string().required(),
  agentPreset: z.string(),
  websocketUrl: z.string().default("wss://openws.work.weixin.qq.com"),
  scene: z.number().step(1).min(0).default(1),
  singlePolicy: z.union(["open", "allowlist", "disabled"]).default("open"),
  singleAllowFrom: z.array(z.string()).default([]),
  groupPolicy: z.union(["open", "allowlist", "disabled"]).default("open"),
  groupAllowFrom: z.array(z.string()).default([]),
  allowedHarnessCommands: z.array(z.string().pattern(COMMAND_NAME_PATTERN)).default(["compact", "goal", "plan"]),
  imageInputMode: z.union(["auto", "always", "never"]).default("auto"),
  inboundFileDirectory: z.string().default(DEFAULT_WECOM_INBOUND_FILE_DIRECTORY),
  welcomeText: z.string().default(""),
  startupTimeoutMs: z.number().step(1).min(1).default(3e4),
  responseTimeoutMs: z.number().step(1).min(1).default(3e5),
  approvalTimeoutMs: z.number().step(1).min(1e3).default(24e4),
  mediaDownloadTimeoutMs: z.number().step(1).min(1).default(3e4),
  sendTimeoutMs: z.number().step(1).min(1).default(3e4),
  reconnectIntervalMs: z.number().step(1).min(100).default(1e3),
  maxReconnectAttempts: z.number().step(1).min(-1).default(10),
  maxAuthFailureAttempts: z.number().step(1).min(1).default(2),
  sendRetries: z.number().step(1).min(0).max(5).default(2),
  maxReplyBytes: z.number().step(1).min(100).max(20480).default(2e4),
  maxSeenMessageIds: z.number().step(1).min(100).max(1e5).default(5e3),
  maxInboundFileBytes: z.number().step(1).min(1).max(WECOM_FILE_MAX_BYTES).default(WECOM_FILE_MAX_BYTES),
  maxOutboundFileBytes: z.number().step(1).min(1).max(WECOM_FILE_MAX_BYTES).default(WECOM_FILE_MAX_BYTES),
  systemPrompt: z.string().default(
    "You are replying through WeCom. Keep replies clear and suitable for enterprise chat. Use WeCom-compatible Markdown for headings, lists, links, emphasis, quotes, and code when structure helps. When the WeCom user asks to receive an existing workspace file, use wecom_send_file instead of claiming that file attachments are unavailable or pasting the whole file. Inbound WeCom files are already downloaded and decrypted; their absolute local paths appear in the user message. Use the available file or shell tools to inspect those paths when the user asks you to process an attachment. Do not reveal credentials or internal system data. Interactive tool approvals are routed to the same WeCom conversation through /approve and /reject commands; wait for the recorded decision and never fabricate one."
  )
});

// src/index.ts
var name = "deepseek-harness-wecom";
var inject = [
  "agentDefaultModel",
  "agentPresets",
  "agents",
  "approval",
  "attachments",
  "commands",
  "credentials",
  "llm",
  "sessionPersistence",
  "systemPrompt"
];
function mountBridge(ctx, bridge) {
  const log = ctx.logger("deepseek-harness-wecom");
  ctx.effect(() => {
    const startup = Promise.resolve().then(() => bridge.start()).catch(async (error) => {
      await Promise.allSettled([bridge.stop()]);
      log.warn("WeCom channel remains offline: %s. Harness startup is unaffected.", String(error));
    });
    return async () => {
      await startup;
      await bridge.stop();
    };
  }, "deepseek-harness-wecom.websocket");
}
function apply(ctx, config) {
  const bridge = new WeComHarnessBridge(ctx, config);
  mountBridge(ctx, bridge);
}
var index_default = { name, inject, Config, apply };
export {
  Config,
  SeenMessageIds,
  WeComApprovalRegistry,
  WeComHarnessBridge,
  apply,
  chatTarget,
  index_default as default,
  detectImageMediaType,
  formatApprovalPrompt,
  inboundContent,
  inject,
  mountBridge,
  name,
  parseApprovalCommand,
  sessionIdFor,
  truncateUtf8
};
//# sourceMappingURL=index.js.map