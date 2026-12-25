import { extname } from 'node:path';
import { isEmbedFormat } from './embed-format';

/** 从文件名推断预览格式，兼容 Dockerfile 等无普通扩展名的文件。 */
export function formatOf(nameOrPath: string): string {
  const name = (nameOrPath.split(/[\\/]/).pop() ?? '').toLowerCase();
  const bareName = name.replace(/^\./, '');
  return extname(name).slice(1) || (isEmbedFormat(bareName) ? bareName : '');
}
