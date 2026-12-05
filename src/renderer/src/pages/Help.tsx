import { useEffect, useMemo, useRef, useState } from 'react';
import { Spinner, Tab, TabList } from '@fluentui/react-components';
import { marked } from 'marked';
import { api } from '../api';
import { useApp } from '../store';

/** Anchor of a heading, built the way GitHub does it, so links work in the app and on the project page alike. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s/g, '-');
}

/** Markdown to HTML with an id on every heading (the tables of contents of the guides link to them). */
function render(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  const used = new Map<string, number>();
  return html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_all, level: string, inner: string) => {
    const base = slug(inner);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return `<h${level} id="${n ? `${base}-${n}` : base}">${inner}</h${level}>`;
  });
}

/** Renders the Markdown guides shipped with the app. They are local files written by the project, not web content. */
export function HelpPage() {
  const arg = useApp((s) => s.pageArg);
  const [docs, setDocs] = useState<{ name: string; title: string }[]>([]);
  const [current, setCurrent] = useState(arg || 'user-guide');
  const [text, setText] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  /** Anchor to scroll to once the guide a link pointed at has been loaded. */
  const pendingAnchor = useRef('');

  useEffect(() => {
    void api.listDocs().then(setDocs, () => {});
  }, []);
  useEffect(() => {
    if (arg) setCurrent(arg);
  }, [arg]);
  useEffect(() => {
    let alive = true;
    setText(null);
    api.getDoc(current).then(
      (t) => alive && setText(t),
      () => alive && setText('# Not available\n\nThis guide could not be loaded.'),
    );
    return () => {
      alive = false;
    };
  }, [current]);

  const html = useMemo(() => (text === null ? '' : render(text)), [text]);

  const scrollTo = (anchor: string, smooth: boolean) => {
    const el = anchor ? body.current?.querySelector(`[id="${CSS.escape(anchor)}"]`) : null;
    if (el) el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto' });
    else body.current?.parentElement?.scrollTo({ top: 0 });
  };
  useEffect(() => {
    if (text === null) return;
    scrollTo(pendingAnchor.current, false);
    pendingAnchor.current = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html]);

  // Links inside the guides: other guides open in place, web links in the system browser.
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (/^https?:\/\//i.test(href)) void api.openExternal(href);
    else if (href.startsWith('#')) scrollTo(decodeURIComponent(href.slice(1)), true);
    else {
      const m = /([\w-]+)\.md(?:#(.*))?$/.exec(href);
      if (!m) return;
      const anchor = m[2] ? decodeURIComponent(m[2]) : '';
      if (m[1] === current) scrollTo(anchor, true);
      else {
        pendingAnchor.current = anchor;
        setCurrent(m[1]);
      }
    }
  };

  return (
    <>
      <div className="toolbar">
        <TabList size="small" selectedValue={current} onTabSelect={(_, d) => setCurrent(d.value as string)}>
          {docs.map((d) => (
            <Tab key={d.name} value={d.name}>
              {d.title}
            </Tab>
          ))}
        </TabList>
      </div>
      <div className="page">{text === null ? <Spinner size="small" /> : <div ref={body} className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />}</div>
    </>
  );
}
