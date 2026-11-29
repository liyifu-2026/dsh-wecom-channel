import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { hasErrorCode, isOutsidePath } from './util.js'

const READ_CHUNK_BYTES = 64 * 1024

/** Canonical local file accepted for a WeCom outbound upload. */
export interface OutboundFile {
  path: string
  name: string
  bytes: number
}

/**
 * Resolve one model-requested path to a regular file under the configured WeCom workspace.
 * Symlinks are resolved before containment is checked.
 * @param cwd - Absolute configured WeCom workspace.
 * @param requestedPath - Absolute or workspace-relative model argument.
 * @param maxBytes - Configured upload-size ceiling.
 * @returns Canonical file metadata for the SDK upload.
 */
export async function resolveOutboundFile(
  cwd: string,
  requestedPath: string,
  maxBytes: number,
): Promise<OutboundFile> {
  if (requestedPath.trim().length === 0) throw new Error('wecom_send_file: path must not be empty')

  let root: string
  try {
    root = await realpath(cwd)
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) throw new Error(`wecom_send_file: configured cwd does not exist: ${JSON.stringify(cwd)}`)
    throw error
  }
  const rootInfo = await stat(root)
  if (!rootInfo.isDirectory()) {
    throw new Error(`wecom_send_file: configured cwd is not a directory: ${JSON.stringify(cwd)}`)
  }

  const unresolved = isAbsolute(requestedPath) ? requestedPath : resolve(root, requestedPath)
  let path: string
  try {
    path = await realpath(unresolved)
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      throw new Error(`wecom_send_file: file does not exist: ${JSON.stringify(requestedPath)}`)
    }
    throw error
  }
  if (isOutsidePath(root, path)) {
    throw new Error(`wecom_send_file: file resolves outside configured cwd: ${JSON.stringify(requestedPath)}`)
  }

  const info = await stat(path)
  if (!info.isFile()) throw new Error(`wecom_send_file: path is not a regular file: ${JSON.stringify(requestedPath)}`)
  if (info.size > maxBytes) {
    throw new Error(`wecom_send_file: file is ${info.size} bytes; configured limit is ${maxBytes} bytes`)
  }
  return { path, name: basename(path), bytes: info.size }
}

/** Read one validated outbound regular file while enforcing `maxBytes` on the open handle. */
export async function readOutboundFile(file: OutboundFile, maxBytes: number): Promise<Buffer> {
  const handle = await open(file.path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`wecom_send_file: path is not a regular file: ${JSON.stringify(file.path)}`)
    }
    if (info.size > maxBytes) {
      throw new Error(`wecom_send_file: file is ${info.size} bytes; configured limit is ${maxBytes} bytes`)
    }
    const chunks: Buffer[] = []
    let total = 0
    while (true) {
      const remainingBudget = maxBytes - total + 1
      const toRead = Math.min(READ_CHUNK_BYTES, remainingBudget)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw new Error(`wecom_send_file: file exceeds configured limit of ${maxBytes} bytes`)
      }
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead))
    }
    return chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}
