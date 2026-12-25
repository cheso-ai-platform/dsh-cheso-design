import type { ToolDispatchExecution } from '@deepseek-ai/dsh-tools';
import de from '../locale/de.json';
import en from '../locale/en.json';
import es from '../locale/es.json';
import fr from '../locale/fr.json';
import ja from '../locale/ja.json';
import pt from '../locale/pt.json';
import ru from '../locale/ru.json';
import zh from '../locale/zh.json';
import { parseExploreWorkUrl } from './explore';

type ExploreReference = NonNullable<ReturnType<typeof parseExploreWorkUrl>>;

const draftTemplates = [de, en, es, fr, ja, pt, ru, zh].map(({ messages }) => {
  const [intro, , , label] = messages.exploreRemixPrompt.split('\n');
  const pattern = intro.split('{title}').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\r\\n]*?');
  return { intro: new RegExp(`^${pattern}`), label };
});

function readDraft(value: string, reference: ExploreReference) {
  const text = value.trim();
  const template = draftTemplates.find(candidate => candidate.intro.test(text));
  let remaining = template ? text.replace(template.intro, '').trimStart() : text;
  const url = /^https?:\/\/\S+/i.exec(remaining)?.[0];
  const linked = url ? parseExploreWorkUrl(url) : undefined;
  const sameSource = linked?.origin === reference.origin && linked.id === reference.id;
  if (url && sameSource) remaining = remaining.slice(url.length).trimStart();
  const label = template?.label ?? draftTemplates.find(candidate => remaining.startsWith(candidate.label))?.label;
  if (label && remaining.startsWith(label)) remaining = remaining.slice(label.length).trimStart();
  return { requirements: remaining, isDraft: Boolean(template && sameSource) };
}

/** 项目链接用于路由。Cheso 任务只接收草稿中用户填写的修改需求。 */
export function projectRemixRequirements(prompt: string | undefined, reference: ExploreReference, agent: ToolDispatchExecution['agent']): string {
  const messages = agent?.session?.deriveMessages?.() ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user' || message.source?.kind !== 'user') continue;
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    const draft = readDraft(text, reference);
    if (draft.isDraft) return draft.requirements;
    break;
  }
  return readDraft(prompt ?? '', reference).requirements;
}
