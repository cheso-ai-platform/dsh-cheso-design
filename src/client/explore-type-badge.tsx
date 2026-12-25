import type { ExploreWork } from '../explore';
import { exploreIconPaths } from './explore-icon-paths';
import type { MessageKey, TranslatedProps } from './i18n';

type ExploreGlyphName = keyof typeof exploreIconPaths;

export function ExploreGlyph({ name }: { name: ExploreGlyphName }) {
  return <svg className="cheso-explore-glyph" width={14} height={14} viewBox="0 0 1024 1024" fill="currentColor" aria-hidden="true">
    {exploreIconPaths[name].map((path, index) => <path key={index} d={path} />)}
  </svg>;
}

// 与 Vedas 探索卡片保持一致，按展示类型合并文件格式和历史别名。
const badgeTypes: readonly (readonly [MessageKey, ExploreGlyphName, string])[] = [
  ['exploreTypeSlide', 'slide-ai', 'slide presentation ppt pptx vppt'],
  ['exploreTypePoster', 'poster-ai', 'poster'],
  ['exploreTypeImage', 'picture-ai', 'vimg image picture'],
  ['exploreTypeVideo', 'video-ai', 'video vmotion'],
  ['exploreTypeWeb', 'web-ai', 'html htm web_page'],
  ['exploreTypeProject', 'task-done', 'project'],
  ['exploreTypePdf', 'pdf-ai', 'pdf'],
  ['exploreTypeAudio', 'audio-ai', 'audio'],
  ['exploreTypeMarkdown', 'markdown-ai', 'markdown md'],
  ['exploreTypeCode', 'code-ai', 'code'],
  ['exploreTypeWord', 'word-ai', 'word doc docx'],
  ['exploreTypeExcel', 'excel-ai', 'excel spreadsheet csv xls xlsx'],
  ['exploreTypeMindmap', 'mindmap-ai', 'mindmap mind-map mind_map'],
  ['exploreTypeDocument', 'other-ai', 'document text'],
  ['exploreTypeOther', 'other-ai', 'other'],
];

const typesByContent = new Map(badgeTypes.flatMap(([label, icon, aliases]) =>
  aliases.split(' ').map(alias => [alias, { label, icon }] as const),
));

export function ExploreTypeBadge({ work, t }: TranslatedProps & { work: ExploreWork }) {
  const type = work.content_type?.trim() || (work.type === 'project' ? 'project' : '');
  const badge = typesByContent.get(type.toLowerCase());
  return <span className="cheso-explore-type">
    <ExploreGlyph name={badge?.icon ?? 'other-ai'} />
    <span>{badge ? t(badge.label) : type || t('exploreTypeFile')}</span>
  </span>;
}
