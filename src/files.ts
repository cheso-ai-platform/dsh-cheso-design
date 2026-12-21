import { constants, createWriteStream, openAsBlob, promises as fs } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ToolDispatchExecution } from '@deepseek-ai/dsh-tools';
import { ChesoApi, ChesoApiError } from './api';

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** 取路径末尾的文件名，替换特殊字符，并为无效名称提供默认值。 */
function safeFilename(input: string): string {
  const name = input.split(/[\\/]/).pop()?.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  return name && name !== '.' && name !== '..' ? name : 'artifact';
}

/** DSH 可能对图片转码但保留原名。只修正上传名称，兼容 .jpg 和 .jpeg。 */
function uploadFilename(source: AttachmentSource): string {
  const name = safeFilename(source.name);
  const ext = path.extname(name);
  if (!source.mime || MIME_TYPES[ext.toLowerCase()] === source.mime) return name;
  const corrected = Object.keys(MIME_TYPES).find(key => MIME_TYPES[key] === source.mime);
  return corrected ? path.basename(name, ext) + corrected : name;
}

/** 校验预签名存储地址的协议和用户信息，再交给上传请求使用。 */
function storageUrl(raw: string): URL {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Cheso 返回了无效的文件传输地址。');
  }
  return url;
}

/** 合并调用方的取消信号与文件传输的两分钟超时。 */
function transferSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(120_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

type AttachmentSource = { filename: string; name: string; mime?: string; digest?: string; initialStat?: BigIntStats };
type PreparedAttachment = { file: Blob; name: string; mime: string; hash: string };

/** 每次创建或登录重试时，按指定的绝对路径匹配当前会话中的用户附件。 */
export function requestedAttachments(ctx: any, agent: ToolDispatchExecution['agent'], paths: string[]) {
  const requested = new Set(paths);
  for (const file of requested) {
    if (!path.isAbsolute(file)) {
      throw new Error('files 只接受绝对路径。请使用 DSH 提供的文件或图片只读副本的完整路径，不要使用文件名、相对路径或附件 ID。缺少必要路径时请用户重新附加文件，不要省略文件创建任务。');
    }
  }
  const selected = new Map<string, AttachmentSource>();
  if (!requested.size) return selected;
  const store = ctx.get('attachments');
  if (!store) return selected;
  const fsProvider = ctx.get('fs');
  for (const message of agent?.session?.deriveMessages?.() ?? []) {
    if (message.role !== 'user' || message.source.kind !== 'user') continue;
    for (const block of message.content) {
      if ((block.type !== 'file' && block.type !== 'image') || !('attachment' in block)) continue;
      const ref = block.attachment;
      let filename: string | undefined;
      let visiblePath: string | undefined;
      try {
        filename = block.type === 'file' ? store.fileHostPath?.(ref) : store.imageHostPath?.(ref);
        if (typeof filename !== 'string' || !path.isAbsolute(filename)) continue;
        visiblePath = fsProvider?.processPathFromHostPath?.(filename);
      } catch {
        // 跳过无法解析的历史引用，避免阻塞无关文件。
        continue;
      }
      const keys = visiblePath && visiblePath !== filename ? [filename, visiblePath] : [filename];
      for (const key of keys) {
        if (!requested.has(key)) continue;
        const digest = String(ref.attachmentId);
        const previous = selected.get(key);
        if (previous && previous.digest !== digest) throw new Error('附件路径对应多个不同的文件，请重新附加所需文件。');
        const mime = block.type === 'image' ? block.attachment.mediaType : undefined;
        const name = ref.name ?? 'image';
        selected.set(key, { filename, name, mime, digest });
      }
    }
  }
  return selected;
}

/** 合并 DSH 附件元数据与本地路径，预检所有文件后再准备上传。 */
async function resolveSources(
  paths: string[], attachments: ReadonlyMap<string, AttachmentSource>, signal: AbortSignal,
): Promise<AttachmentSource[]> {
  // 同一附件可能同时以 DSH 可见路径和宿主路径传入，按宿主文件去重并保留首次顺序。
  const sources = new Map<string, AttachmentSource>();
  for (const requested of paths) {
    signal.throwIfAborted();
    const attachment = attachments.get(requested);
    if (attachment) {
      if (!sources.has(attachment.filename)) sources.set(attachment.filename, attachment);
      continue;
    }
    const filename = await canonicalPath(requested);
    if (sources.has(filename)) continue;
    const initialStat = await fs.stat(filename, { bigint: true }).catch(() => undefined);
    if (!initialStat?.isFile()) throw new Error(`无法读取附件 ${safeFilename(requested)}，请选择普通文件。`);
    sources.set(filename, { filename, name: path.basename(requested), initialStat });
  }
  return [...sources.values()];
}

function sameFileRevision(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function canonicalPath(filename: string): Promise<string> {
  return fs.realpath(filename).catch(() => {
    throw new Error(`无法读取附件 ${safeFilename(filename)}。`);
  });
}

/** 从已打开的源文件生成私有快照，校验和与上传都使用这份数据。 */
async function prepareAttachment(source: AttachmentSource, snapshot: string, signal: AbortSignal): Promise<PreparedAttachment> {
  const { filename } = source;
  const name = uploadFilename(source);
  const mime = source.mime ?? MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
  // DSH 附件可能通过路径别名挂载，本地路径已在预检时解析。
  const canonical = source.digest ? await canonicalPath(filename) : filename;
  const handle = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error(`无法读取附件 ${name}，请选择普通文件。`); });
  try {
    const before = await handle.stat({ bigint: true });
    const actual = await fs.stat(canonical, { bigint: true });
    if (!before.isFile() || before.dev !== actual.dev || before.ino !== actual.ino || await canonicalPath(canonical) !== canonical) {
      throw new Error(`附件 ${name} 的路径已变化，或目标不是普通文件。`);
    }
    if (source.initialStat && !sameFileRevision(source.initialStat, before)) {
      throw new Error(`附件 ${name} 在准备上传期间已变化，请重新选择文件。`);
    }
    const hash = createHash('md5');
    const digest = source.digest ? createHash('sha256') : undefined;
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          digest?.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    const after = await handle.stat({ bigint: true });
    if (!sameFileRevision(before, after)
        || digest && `sha256:${digest.digest('hex')}` !== source.digest) {
      throw new Error(`附件 ${name} 已变化，请重新选择文件。`);
    }
    return { file: await openAsBlob(snapshot, { type: mime }), name, mime, hash: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

export async function uploadAttachments(
  api: ChesoApi, paths: string[], projectId: string | undefined, signal: AbortSignal,
  attachments: ReadonlyMap<string, AttachmentSource>,
) {
  const sources = await resolveSources(paths, attachments, signal);
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'dsh-cheso-upload-'));
  try {
    const prepared: PreparedAttachment[] = [];
    for (const [index, source] of sources.entries()) {
      prepared.push(await prepareAttachment(source, path.join(directory, String(index)), signal));
    }
    const ids: string[] = [];
    for (const file of prepared) ids.push(await uploadAttachment(api, file, projectId, signal));
    return ids;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** 为已验证的附件申请预签名地址，按需上传并确认。 */
async function uploadAttachment(api: ChesoApi, attachment: PreparedAttachment, projectId?: string, signal?: AbortSignal) {
  const { name, mime, file, hash } = attachment;
  const body = { name, size: file.size, hash, mime_type: mime, category: 'attachment' };
  // 加到已有项目时，用 create_only 保护项目里原有的同名附件。
  /** 按附件名称申请上传地址，已有项目使用专用的附件路径。 */
  const presign = (attachmentName: string) => api.request<{
    file_id: string; version: number; upload_url?: string; instant?: boolean;
  }>('/api/v1/files/presign', {
    body: { ...body, ...(projectId ? { project_id: projectId, create_only: true, file_path: `attachments/${attachmentName}` } : {}) },
    signal,
  });
  let upload;
  try {
    upload = await presign(name);
  } catch (error) {
    if (!projectId || !(error instanceof ChesoApiError) || error.code !== 1208) throw error;
    // 命中同名冲突后换一个附件路径，只重试这次地址申请。
    const ext = path.extname(name);
    upload = await presign(`${path.basename(name, ext)}-${randomUUID()}${ext}`);
  }
  if (!upload.file_id) throw new Error('Cheso 未返回附件 ID。');
  // instant 表示 Cheso 已有可用文件，可以直接用返回的 ID 创建任务。
  if (!upload.instant) {
    if (!upload.upload_url || !upload.version) throw new Error('Cheso 未返回完整的附件上传信息。');
    // 存储上传请求仅凭预签名地址授权。
    const response = await fetch(storageUrl(upload.upload_url), {
      method: 'PUT', body: file, headers: { 'content-type': mime, 'content-length': String(file.size) },
      redirect: 'error', signal: transferSignal(signal),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Cheso 附件上传失败（HTTP ${response.status}）`);
    await api.request('/api/v1/files/confirm', { body: { file_id: upload.file_id, version: upload.version }, signal });
  }
  return upload.file_id;
}
