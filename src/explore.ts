export const EXPLORE_API = '/api/cheso/explore';

// 与 Vedas 探索页的内容分类一致。卡片展示继续使用作品的细类型。
export const exploreCategoryFormats = {
  slide: ['ppt', 'vppt'],
  image: ['image', 'vimg'],
  video: ['video', 'vmotion'],
  project: ['project'],
  other: ['other', 'audio', 'excel', 'csv', 'vboard', 'code', 'html', 'word', 'pdf', 'markdown', 'text'],
} as const;

export type ExploreCategory = keyof typeof exploreCategoryFormats;

export function isExploreCategory(value: string): value is ExploreCategory {
  return Object.prototype.hasOwnProperty.call(exploreCategoryFormats, value);
}

export interface ExploreWork {
  compilation_id: string;
  type: string;
  content_type?: string;
  name: string;
  description?: string;
  cover_url?: string;
  cover_thumbnail_url?: string;
  cover_media?: { type: string; mime_type: string; url: string };
  tags?: { tag_code?: string; tag_label?: string }[];
  author?: { username?: string; avatar?: string; avatar_url?: string };
  favorite_count?: number;
}

export interface ExplorePage {
  site: string;
  compilations: ExploreWork[];
  page_info: { page_current: number; page_size: number; total: number };
}

export interface ExploreEmbedFile {
  kind: 'embed';
  file_id: string;
  version: number;
  format: string;
}

export interface ExploreDetail extends ExploreWork {
  preview?: { kind: 'video'; url: string } | ExploreEmbedFile;
  remix_ref?: { file_id: string; compilation_ref_id?: string };
  remix_project_id?: string;
}

export function parseExploreWorkUrl(value: string): { origin: string; id: string } | undefined {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return;
  const match = /^\/explore\/(compilation_[A-Za-z0-9_-]{1,115})\/?$/.exec(url.pathname);
  if (match) return { origin: url.origin, id: match[1] };
}

export interface ExploreTags {
  tags?: Array<{ tag_code: string; tag_label: string; tag_group: string }> | null;
}

export function exploreWorkUrl(site: string, work: ExploreWork): string {
  return new URL(`/explore/${encodeURIComponent(work.compilation_id)}`, site).href;
}

/** 与 Cheso 探索页的做同款路由保持一致，由网站处理登录和创作上下文。 */
export function exploreRemixUrl(site: string, work: ExploreWork): string {
  if (work.type === 'project') return exploreWorkUrl(site, work) + '/remix';
  const url = new URL('/agent', site);
  url.searchParams.set('source', 'explore_make_similar');
  url.searchParams.set('exploreSource', work.compilation_id);
  return url.href;
}
