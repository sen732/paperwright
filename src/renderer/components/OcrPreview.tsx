import { useEffect, useState } from 'react';
import type { OcrRunResult } from '../ocr/run-ocr';

/** Words below this confidence are pointed out. */
const DOUBTFUL = 75;

/**
 * What was recognized, before it goes into the document: the page's picture with a box around every word. A word can be corrected or
 * left out; doubtful ones are coloured, and one button goes from one doubtful word to the next.
 */
export function OcrPreview(props: {
  result: OcrRunResult;
  /** A picture of a page (0-based) as an address the window can show. */
  picture(page: number): Promise<{ url: string; width: number; height: number }>;
  change(result: OcrRunResult): void;
}) {
  const { result } = props;
  const [at, setAt] = useState(0);
  const [word, setWord] = useState(0);
  const [picture, setPicture] = useState<{ page: number; url: string; width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const index = Math.min(at, result.payload.length - 1);
  const entry = result.payload[index];
  const page = entry?.page;
  useEffect(() => {
    if (page === undefined) return undefined;
    let live = true;
    let made: string | null = null;
    setFailed(false);
    props.picture(page).then(
      (p) => {
        if (live) (setPicture({ page, ...p }), (made = p.url));
        else URL.revokeObjectURL(p.url);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  if (!entry) return <p>No words are left to add.</p>;
  const chosen = entry.words[Math.min(word, entry.words.length - 1)];
  const setWords = (words: typeof entry.words): void => props.change({ ...result, payload: result.payload.map((p, i) => (i === index ? { ...p, words } : p)).filter((p) => p.words.length > 0) });
  const current = Math.min(word, entry.words.length - 1);
  const doubtful = entry.words.map((w, i) => (w.conf < DOUBTFUL ? i : -1)).filter((i) => i >= 0);
  const next = doubtful.find((i) => i > current) ?? doubtful[0];
  const shown = picture?.page === entry.page ? picture : null;
  return (
    <div data-testid="ocr-preview" style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" disabled={index === 0} onClick={() => (setAt(index - 1), setWord(0))}>Previous page</button>
        <span>Page {entry.page + 1}: {entry.words.length} word{entry.words.length === 1 ? '' : 's'}, {doubtful.length} doubtful</span>
        <button type="button" disabled={index >= result.payload.length - 1} onClick={() => (setAt(index + 1), setWord(0))}>Next page</button>
        <button type="button" disabled={next === undefined} onClick={() => next !== undefined && setWord(next)}>Next doubtful word</button>
      </div>
      {chosen && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label>
            Word{' '}
            <input aria-label="Recognized word" value={chosen.text} onChange={(e) => setWords(entry.words.map((w, i) => (i === current ? { ...w, text: e.target.value.replace(/\s/g, '') } : w)))} />
          </label>
          <span>{Math.round(chosen.conf)}% sure</span>
          <button type="button" onClick={() => setWords(entry.words.filter((_, i) => i !== current))}>Leave this word out</button>
        </div>
      )}
      <div style={{ maxHeight: '45vh', overflow: 'auto', border: '1px solid var(--border)' }}>
        {failed && <p>The page could not be shown. The words can still be added.</p>}
        {!shown && !failed && <p>Drawing the page…</p>}
        {shown && (
          <div style={{ position: 'relative', width: '100%' }}>
            <img src={shown.url} alt={`Page ${entry.page + 1}`} style={{ display: 'block', width: '100%' }} />
            {entry.words.map((w, i) => (
              <button
                key={i}
                type="button"
                className={`pw-ocrword${w.conf < DOUBTFUL ? ' is-doubtful' : ''}${i === current ? ' is-chosen' : ''}`}
                title={`${w.text} (${Math.round(w.conf)}%)`}
                aria-label={`Word ${w.text}`}
                tabIndex={-1}
                style={{ left: `${(w.x / shown.width) * 100}%`, top: `${(w.y / shown.height) * 100}%`, width: `${(w.width / shown.width) * 100}%`, height: `${(w.height / shown.height) * 100}%`, ...(w.angle ? { transform: `rotate(${w.angle}rad)` } : {}) }}
                onClick={() => setWord(i)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
