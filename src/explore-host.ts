import { exploreCategoryFormats, isExploreCategory, type ExploreDetail, type ExplorePage, type ExploreTags, type ExploreWork } from './explore';
import { isEmbedFormat } from './embed-format';
import { formatOf } from './file-format';

interface CompilationRef {
  type?: string;
  name?: string;
  file_id?: string;
  project_id?: string;
  compilation_ref_id?: string;
  file_version?: number;
  download_url?: string;
}

const pageSize = 24;
const compilationId = /^[A-Za-z0-9_-]{1,128}$/;

export async function queryExplore(
  kind: 'list' | 'tags' | 'detail',
  site: string,
  request: Request,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const headers = new Headers({ accept: 'application/json' });
  const locale = query.get('locale');
  if (locale && /^[a-zA-Z0-9-]{1,35}$/.test(locale)) headers.set('X-Client-Locale', locale);

  if (!URL.canParse(site)) return reply(502, { error: 'explore_unavailable' });
  const base = new URL(site);
  if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.username || base.password) {
    return reply(502, { error: 'explore_unavailable' });
  }
  const url = new URL(kind === 'tags' ? '/api/v1/compilation-tags' : '/api/v1/compilations', base);
  const requestedId = query.get('id') ?? '';
  const page = Number(query.get('page') ?? 1);
  if (kind === 'detail') {
    if (!compilationId.test(requestedId)) return reply(400, { error: 'invalid_compilation_id' });
    url.pathname += `/${requestedId}`;
  }
  if (kind === 'list') {
    if (!Number.isSafeInteger(page) || page < 1) return reply(400, { error: 'invalid_page' });
    const sort = query.get('sort') === 'most_favorite' ? 'most_favorite' : 'latest';
    url.search = new URLSearchParams({
      page: String(page), page_size: String(pageSize), scope: 'all', source: 'community', sort_by: sort,
    }).toString();
    const keyword = query.get('keyword')?.trim().slice(0, 100);
    if (keyword) url.searchParams.set('keyword', keyword);
    const tag = query.get('tag');
    const category = query.get('category');
    if (category) {
      if (!isExploreCategory(category)) return reply(400, { error: 'invalid_explore_category' });
      url.searchParams.set('content_type', exploreCategoryFormats[category].join(','));
    } else if (tag && /^[A-Za-z0-9_-]{1,80}$/.test(tag)) {
      url.searchParams.set('tag_codes', tag);
    }
  }

  try {
    const response = await fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    if (kind === 'detail' && response.status === 404) return reply(404, { error: 'work_unavailable' });
    if (!response.ok) return reply(502, { error: 'explore_unavailable' });
    const body = await response.json() as { code?: number; data?: unknown };
    if (body?.code !== 0 || !body.data) return reply(502, { error: 'explore_unavailable' });
    if (kind === 'list') {
      const { compilations, page_info } = body.data as Omit<ExplorePage, 'site'>;
      if (!Array.isArray(compilations) || page_info?.page_current !== page ||
          !Number.isSafeInteger(page_info.total) || page_info.total < 0 ||
          !Number.isSafeInteger(page_info.page_size) || page_info.page_size <= 0) {
        return reply(502, { error: 'explore_unavailable' });
      }
      return reply(200, { compilations: compilations.filter(isWork).map(publicWork), page_info, site });
    }
    if (kind === 'tags') {
      const tags = (body.data as ExploreTags).tags ?? [];
      if (!Array.isArray(tags)) return reply(502, { error: 'explore_unavailable' });
      return reply(200, { tags: tags.filter(tag => typeof tag?.tag_code === 'string' && typeof tag.tag_label === 'string') });
    }
    const detail = body.data as ExploreWork & { refs?: CompilationRef[] };
    if (!isWork(detail) || detail.compilation_id !== requestedId) return reply(502, { error: 'explore_unavailable' });
    const projectId = detail.type === 'project' && Array.isArray(detail.refs)
      ? detail.refs.find(ref => ref?.type === 'project' && typeof ref.project_id === 'string')?.project_id
      : undefined;
    return reply(200, {
      ...publicWork(detail), preview: previewOf(detail.refs), remix_ref: remixRefOf(detail),
      remix_project_id: projectId && /^project_[A-Za-z0-9]+$/.test(projectId) ? projectId : undefined,
    } satisfies ExploreDetail);
  } catch {
    return reply(502, { error: 'explore_unavailable' });
  }
}

function remixRefOf(detail: ExploreWork & { refs?: CompilationRef[] }): ExploreDetail['remix_ref'] {
  if ((detail.type !== 'file' && detail.type !== 'file_collection') || !Array.isArray(detail.refs)) return;
  // 与 Cheso 卡片发起同款时一致，默认引用合集中的首个文件。
  const file = detail.refs.find(ref => ref?.type === 'file');
  if (typeof file?.file_id !== 'string' || !compilationId.test(file.file_id)) return;
  const ref = file.compilation_ref_id;
  return {
    file_id: file.file_id,
    compilation_ref_id: typeof ref === 'string' && /^[0-9]{1,20}$/.test(ref) ? ref : undefined,
  };
}

/** 浏览器支持的视频使用公开地址，其余可预览文件使用合集发布版本申请只读会话。 */
function previewOf(refs: CompilationRef[] | undefined): ExploreDetail['preview'] {
  if (!Array.isArray(refs)) return;
  for (const ref of refs) {
    if (ref?.type !== 'file' || typeof ref.name !== 'string') continue;
    const format = formatOf(ref.name);
    if (/^(mp4|webm|m4v|ogv)$/.test(format) && typeof ref.download_url === 'string' && URL.canParse(ref.download_url)) {
      const url = new URL(ref.download_url);
      if (url.protocol === 'https:' && !url.username && !url.password) return { kind: 'video', url: url.href };
    }
    if (isEmbedFormat(format) &&
        typeof ref.file_id === 'string' && compilationId.test(ref.file_id) &&
        typeof ref.file_version === 'number' && Number.isSafeInteger(ref.file_version) && ref.file_version > 0) {
      return { kind: 'embed', format, file_id: ref.file_id, version: ref.file_version };
    }
  }
}

function isWork(work: ExploreWork): boolean {
  return typeof work?.compilation_id === 'string' && compilationId.test(work.compilation_id) &&
    typeof work.name === 'string' && typeof work.type === 'string';
}

function publicWork(work: ExploreWork): ExploreWork {
  const { compilation_id, type, content_type, name, description, cover_url, cover_thumbnail_url, cover_media, tags, author, favorite_count } = work;
  return {
    compilation_id, type, name, cover_url, cover_thumbnail_url,
    content_type: typeof content_type === 'string' ? content_type : undefined,
    description: typeof description === 'string' ? description : undefined,
    cover_media: cover_media?.type === 'video' && cover_media.mime_type === 'video/mp4' && typeof cover_media.url === 'string'
      ? { type: cover_media.type, mime_type: cover_media.mime_type, url: cover_media.url } : undefined,
    tags: Array.isArray(tags) ? tags.flatMap(tag => {
      const label = typeof tag?.tag_label === 'string' ? tag.tag_label.trim() : '';
      const code = typeof tag?.tag_code === 'string' ? tag.tag_code.trim() : '';
      return label || code ? [{ tag_label: label || code }] : [];
    }) : undefined,
    author: typeof author?.username === 'string' ? {
      username: author.username,
      avatar: typeof author.avatar === 'string' ? author.avatar : undefined,
      avatar_url: typeof author.avatar_url === 'string' ? author.avatar_url : undefined,
    } : undefined,
    favorite_count: typeof favorite_count === 'number' ? favorite_count : undefined,
  };
}

function reply(status: number, data: unknown): Response {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
}
