import { useEffect, useMemo, useRef, useState } from 'react';
import { Spinner, Tab, TabList } from '@fluentui/react-components';
import { marked } from 'marked';
import { api } from '../api';
import { useApp } from '../store';

/** Renders the Markdown guides shipped with the app. They are local files written by the project, not web content. */
export function HelpPage() {
  const arg = useApp((s) => s.pageArg);
  const [docs, setDocs] = useState<{ name: string; title: string }[]>([]);
  const [current, setCurrent] = useState(arg || 'user-guide');
  const [text, setText] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);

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

  const html = useMemo(() => (text === null ? '' : (marked.parse(text, { async: false, gfm: true }) as string)), [text]);

  // Links inside the guides: other guides open in place, web links in the system browser.
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (/^https?:\/\//i.test(href)) void api.openExternal(href);
    else if (href.startsWith('#')) body.current?.querySelector(`[id="${CSS.escape(href.slice(1))}"]`)?.scrollIntoView({ behavior: 'smooth' });
    else {
      const m = /([\w-]+)\.md(#.*)?$/.exec(href);
      if (m) setCurrent(m[1]);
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
