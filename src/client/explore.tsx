import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import icon from '../../assets/icon-180.png';
import { EXPLORE_API, exploreRemixUrl, exploreWorkUrl, type ExploreCategory, type ExploreDetail, type ExploreEmbedFile, type ExplorePage, type ExploreTags, type ExploreWork } from '../explore';
import type { MessageKey, TranslatedProps } from './i18n';
import { ExploreGlyph, ExploreTypeBadge } from './explore-type-badge';
import css from './explore.css';

export const explorePanelId = 'cheso-explore';

export function installExploreStyles() {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  return () => style.remove();
}

export function ExploreIcon({ size }: { size?: number }) {
  return <img className="cheso-explore-icon" src={icon} alt="" style={size ? { width: size, height: size } : undefined} />;
}

type Filters = { keyword: string; tag: string; category: ExploreCategory | ''; sort: string };
const defaults: Filters = { keyword: '', tag: '', category: '', sort: 'latest' };
const categories = [
  ['slide', 'exploreTypeSlide'],
  ['image', 'exploreCategoryImage'],
  ['video', 'exploreTypeVideo'],
  ['project', 'exploreTypeProject'],
  ['other', 'exploreTypeOther'],
] as const satisfies readonly (readonly [ExploreCategory, MessageKey])[];

class ExploreError extends Error {
  constructor(readonly status: number) {
    super(`Cheso Explore HTTP ${status}`);
  }
}

async function getExplore<T>(kind: string, params: Record<string, string>, signal: AbortSignal): Promise<T> {
  const query = new URLSearchParams({ ...params, locale: document.documentElement.lang });
  const response = await fetch(`${EXPLORE_API}/${kind}?${query}`, { signal });
  if (!response.ok) throw new ExploreError(response.status);
  return response.json();
}

function mediaUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function Cover({ work, full = false }: { work: ExploreWork; full?: boolean }) {
  const original = mediaUrl(work.cover_url);
  const thumbnail = mediaUrl(work.cover_thumbnail_url);
  const first = full ? original ?? thumbnail : thumbnail ?? original;
  const fallback = full ? thumbnail : original;
  return <CoverImage key={first} first={first} fallback={fallback} full={full} />;
}

function CoverImage({ first, fallback, full }: { first?: string; fallback?: string; full: boolean }) {
  const [src, setSrc] = useState(first);
  return src
    ? <img src={src} alt="" loading={full ? 'eager' : 'lazy'} referrerPolicy="no-referrer"
        onError={() => setSrc(src === first && fallback !== first ? fallback : undefined)} />
    : <span className="cheso-explore-placeholder" aria-hidden="true"><ExploreIcon /></span>;
}

const avatarKeys = new Set(['avatar-hat-right', 'avatar-hat-left', 'avatar-beanie-red', 'avatar-headphone']);

function AuthorAvatar({ first, preset, name }: { first: string; preset: string; name: string }) {
  const [src, setSrc] = useState<string | undefined>(first);
  return src
    ? <img className="cheso-explore-avatar" src={src} alt="" loading="lazy" referrerPolicy="no-referrer"
        onError={() => setSrc(src === preset ? undefined : preset)} />
    : <span className="cheso-explore-avatar cheso-explore-avatar-fallback" aria-hidden="true">{Array.from(name)[0]}</span>;
}

type StartRemix = (work: ExploreWork, site: string) => void;

function RemixAction({ work, site, startRemix, card, t }: TranslatedProps & {
  work: ExploreWork;
  site: string;
  startRemix?: StartRemix;
  card?: boolean;
}) {
  const className = card ? 'cheso-explore-remix' : 'cheso-explore-button cheso-explore-primary';
  const label = t('exploreRemix');
  const content = <>{card && <ExploreGlyph name="remix-filled" />}<span>{label}</span></>;
  const title = card ? `${label} · ${work.name}` : undefined;
  if (startRemix && (work.type === 'file' || work.type === 'file_collection' || work.type === 'project')) {
    return <button className={className} type="button" aria-label={title} onClick={() => startRemix(work, site)}>{content}</button>;
  }
  return <a className={className} href={exploreRemixUrl(site, work)} target="_blank" rel="noreferrer" aria-label={title}>{content}</a>;
}

function ExploreCard({ work, site, open, startRemix, t }: TranslatedProps & {
  work: ExploreWork;
  site: string;
  open: () => void;
  startRemix?: StartRemix;
}) {
  const name = work.author?.username?.trim();
  const avatar = work.author?.avatar?.trim() ?? '';
  const preset = `https://cdn.cheso.ai/cdn/frontend/image/avatar/${avatarKeys.has(avatar) ? avatar : 'avatar-default'}.webp`;
  const avatarSrc = mediaUrl(work.author?.avatar_url) ?? preset;
  const tags = [...new Set(work.tags?.map(tag => tag.tag_label?.trim() || tag.tag_code?.trim()).filter(Boolean))];
  return (
    <li className="cheso-explore-card">
      <button className="cheso-explore-card-trigger" type="button" onClick={open}>
        <span className="cheso-explore-cover">
          <Cover work={work} />
          <ExploreTypeBadge work={work} t={t} />
          {tags.length > 0 && <span className="cheso-explore-card-tags">
            {tags.map(tag => <span className="cheso-explore-card-tag" key={tag}>{tag}</span>)}
          </span>}
        </span>
        <span className="cheso-explore-card-body">
          <strong>{work.name}</strong>
          <span className="cheso-explore-card-meta">
            <span className="cheso-explore-author">
              {name && <><AuthorAvatar key={avatarSrc} first={avatarSrc} preset={preset} name={name} /><span>{name}</span></>}
            </span>
            {typeof work.favorite_count === 'number' &&
              <span className="cheso-explore-likes" aria-label={t('exploreLikes', { count: work.favorite_count })}>
                <ExploreGlyph name="love" />{work.favorite_count}
              </span>}
          </span>
        </span>
      </button>
      <RemixAction work={work} site={site} startRemix={startRemix} card t={t} />
    </li>
  );
}

type RenderEmbed = (work: ExploreWork, file: ExploreEmbedFile, site: string, renderError: (message: string) => ReactNode) => ReactNode;

function WorkPreview({ work, site, close, t, renderEmbed, startRemix }: TranslatedProps & {
  work: ExploreWork;
  site: string;
  close: () => void;
  renderEmbed: RenderEmbed;
  startRemix?: StartRemix;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [detail, setDetail] = useState<ExploreDetail>();
  const [unavailable, setUnavailable] = useState(false);
  const [failedSources, setFailedSources] = useState<string[]>([]);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getExplore<ExploreDetail>('detail', { site, id: work.compilation_id }, controller.signal).then(value => {
      if (!controller.signal.aborted) setDetail(value);
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true);
    });
    return () => controller.abort();
  }, [site, work.compilation_id]);

  const current = detail ?? work;
  const source = detail?.preview;
  const fullVideo = source?.kind === 'video' ? mediaUrl(source.url) : undefined;
  const clip = current.cover_media?.type === 'video' && current.cover_media.mime_type === 'video/mp4'
    ? mediaUrl(current.cover_media.url) : undefined;
  const video = [fullVideo, clip].find(url => url && !failedSources.includes(url));
  const playable = source?.kind === 'video' || (source?.kind === 'embed' ? source.format === 'vmotion' : Boolean(clip));
  const media = video
    ? <video key={video} src={video} poster={mediaUrl(current.cover_url)} controls playsInline preload="metadata"
        aria-label={current.name} onError={() => setFailedSources(failed => [...failed, video])} />
    : <Cover work={current} full />;
  return (
    <dialog className="cheso-explore-dialog" ref={dialog} aria-labelledby={title} onCancel={event => { event.preventDefault(); close(); }}>
      <header className="cheso-explore-dialog-heading">
        <h2 id={title}>{current.name}</h2>
        <button className="cheso-explore-button" type="button" onClick={close} autoFocus>{t('exploreClose')}</button>
      </header>
      <div className="cheso-explore-preview">
        {source?.kind === 'embed'
          ? <div className="cheso-explore-embed">
              {renderEmbed(current, source, site, message => (
                <div className="cheso-explore-embed-fallback">
                  {media}
                  <span className="cheso-explore-media-message" role="status">{message}</span>
                </div>
              ))}
            </div>
          : media}
      </div>
      {current.author?.username && <p className="cheso-explore-muted">{current.author.username}</p>}
      {current.description && <p className="cheso-explore-description">{current.description}</p>}
      {unavailable && <p className="cheso-explore-muted" role="status">{t('previewLoadFailed')}</p>}
      <footer className="cheso-explore-actions">
        <a className="cheso-explore-button" href={exploreWorkUrl(site, current)} target="_blank" rel="noreferrer">
          {t(playable ? 'explorePlayInCheso' : 'openInCheso')}
        </a>
        <RemixAction work={current} site={site} t={t} startRemix={startRemix && ((work, site) => {
          close();
          startRemix(work, site);
        })} />
      </footer>
    </dialog>
  );
}

export function ExplorePanel({ t, renderEmbed, startRemix }: TranslatedProps & { renderEmbed: RenderEmbed; startRemix?: StartRemix }) {
  const [draft, setDraft] = useState('');
  const [filters, setFilters] = useState(defaults);
  const [feed, setFeed] = useState<ExplorePage>();
  const [tagSet, setTagSet] = useState<{ site: string; tags: NonNullable<ExploreTags['tags']> }>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<ExploreWork>();
  const pending = useRef<AbortController>();
  const scrollRoot = useRef<HTMLElement>(null);
  const nextPage = useRef<HTMLDivElement>(null);
  const [site, setSite] = useState<string>();
  const tags = site && tagSet?.site === site ? tagSet.tags : [];
  const locale = document.documentElement.lang;

  function load(page: number, controller: AbortController, previous?: ExplorePage) {
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    void getExplore<ExplorePage>('list', {
      ...filters, page: String(page), ...(site ? { site } : {}),
    }, signal).then(next => {
      if (signal.aborted) return;
      if (previous) {
        const seen = new Set(previous.compilations.map(work => work.compilation_id));
        next = { ...next, compilations: [...previous.compilations, ...next.compilations.filter(work => !seen.has(work.compilation_id))] };
      }
      setSite(next.site);
      setFeed(next);
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ExploreError && error.status === 409) {
        setSite(undefined);
        setTagSet(undefined);
        setFilters({ ...filters, tag: '' });
      } else {
        setFailed(true);
      }
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    setFeed(undefined);
    load(1, controller);
    return () => pending.current?.abort();
  }, [filters, reload, locale]);

  useEffect(() => {
    if (!site) return;
    const controller = new AbortController();
    void getExplore<ExploreTags>('tags', { site }, controller.signal).then(value => {
      if (!controller.signal.aborted) setTagSet({ site, tags: value.tags ?? [] });
    }).catch(() => {});
    return () => controller.abort();
  }, [site, locale]);

  function update(next: Partial<Filters>) {
    pending.current?.abort();
    setLoading(true);
    setFailed(false);
    setFilters({ ...filters, ...next });
  }

  function loadMore() {
    if (!feed || loading) return;
    const controller = new AbortController();
    pending.current = controller;
    load(feed.page_info.page_current + 1, controller, feed);
  }

  const hasMore = feed && feed.page_info.page_current * feed.page_info.page_size < feed.page_info.total;

  useEffect(() => {
    const root = scrollRoot.current;
    const target = nextPage.current;
    if (!root || !target || !hasMore || loading || failed) return;
    const generation = pending.current;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || pending.current !== generation || generation?.signal.aborted) return;
      observer.disconnect();
      loadMore();
    }, { root, rootMargin: '0px 0px 320px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [feed, hasMore, loading, failed]);

  return (
    <section className="cheso-explore" aria-label={t('exploreTitle')} ref={scrollRoot}>
      <div className="cheso-explore-content">
        <header className="cheso-explore-header">
          <h1><ExploreIcon />{t('exploreTitle')}</h1>
          {site && <a className="cheso-explore-button" href={new URL('/explore', site).href} target="_blank" rel="noreferrer">{t('openInCheso')} ↗</a>}
        </header>
        <div className="cheso-explore-tools">
          <form role="search" onSubmit={event => { event.preventDefault(); update({ keyword: draft.trim() }); }}>
            <input aria-label={t('exploreSearch')} placeholder={t('exploreSearch')} type="search" maxLength={100} value={draft}
              onChange={event => {
                const value = event.currentTarget.value;
                setDraft(value);
                if (!value && filters.keyword) update({ keyword: '' });
              }} />
            <button className="cheso-explore-button cheso-explore-primary" type="submit">{t('exploreSearchAction')}</button>
          </form>
          <div className="cheso-explore-sort">
            <select value={filters.sort} aria-label={t('exploreSort')} onChange={event => update({ sort: event.currentTarget.value })}>
              <option value="latest">{t('exploreLatest')}</option>
              <option value="most_favorite">{t('explorePopular')}</option>
            </select>
          </div>
        </div>
        <div className="cheso-explore-tags" role="group" aria-label={t('exploreCategory')}>
          <button className="cheso-explore-button" type="button" aria-pressed={!filters.tag && !filters.category}
            onClick={() => update({ tag: '', category: '' })}>{t('exploreAll')}</button>
          {tags.map(tag => <button className="cheso-explore-button" key={tag.tag_code} type="button"
            aria-pressed={filters.tag === tag.tag_code} onClick={() => update({ tag: tag.tag_code, category: '' })}>{tag.tag_label}</button>)}
          <div className="cheso-explore-content-filters">
            {categories.map(([category, label]) => <button className="cheso-explore-button" type="button" key={category}
              aria-pressed={filters.category === category} onClick={() => update({ tag: '', category })}>{t(label)}</button>)}
          </div>
        </div>
        {!!feed?.compilations.length && <ul className="cheso-explore-grid">
          {feed.compilations.map(work => <ExploreCard key={work.compilation_id} work={work} site={feed.site}
            open={() => setPreview(work)} startRemix={startRemix} t={t} />)}
        </ul>}
        {hasMore && <div className="cheso-explore-next-page" ref={nextPage} aria-hidden="true" />}
        {(loading || failed || feed?.compilations.length === 0) && <div className="cheso-explore-status">
          {loading && <p role="status"><span className="cheso-explore-spinner" aria-hidden="true" />{t('exploreLoading')}</p>}
          {failed && <>
            <p role="alert">{t('exploreFailed')}</p>
            <button className="cheso-explore-button" type="button" onClick={() => feed ? loadMore() : setReload(value => value + 1)}>{t('exploreRetry')}</button>
          </>}
          {!loading && !failed && feed?.compilations.length === 0 && <p role="status">{t('exploreEmpty')}</p>}
        </div>}
      </div>
      {preview && site && <WorkPreview work={preview} site={site} close={() => setPreview(undefined)} t={t}
        renderEmbed={renderEmbed} startRemix={startRemix} />}
    </section>
  );
}
