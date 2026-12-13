/**
 * Independent inspection of PDF bytes through pdf.js (a different
 * implementation from the pdf-lib code that wrote them): page text, geometry,
 * bookmarks, links, page labels and form fields, all resolved to page indices.
 */

import { createNodePdfEngine } from '../../src/engine/node/node-engine';

const engine = createNodePdfEngine();

export interface OutlineNode {
  title: string;
  /** 0-based page index the bookmark opens, or null if it has no usable destination. */
  page: number | null;
  items: OutlineNode[];
}

export interface LinkInfo {
  /** 0-based page index, or null for a link with no internal destination. */
  page: number | null;
}

export interface Inspection {
  numPages: number;
  texts: string[];
  rotations: number[];
  sizes: Array<{ width: number; height: number }>;
  outline: OutlineNode[];
  links: LinkInfo[][];
  labels: string[] | null;
  fieldNames: string[];
}

type Proxy = Awaited<ReturnType<typeof engine.open>>['proxy'];

async function destToPage(proxy: Proxy, dest: unknown): Promise<number | null> {
  try {
    let explicit: unknown = dest;
    if (typeof dest === 'string') explicit = await proxy.getDestination(dest);
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const target = explicit[0] as unknown;
    if (typeof target === 'number') return target;
    if (target && typeof target === 'object') return await proxy.getPageIndex(target as never);
    return null;
  } catch {
    return null;
  }
}

async function outlineOf(proxy: Proxy, nodes: Array<{ title: string; dest: unknown; items: unknown[] }> | null): Promise<OutlineNode[]> {
  const out: OutlineNode[] = [];
  for (const n of nodes ?? []) {
    out.push({
      title: n.title,
      page: n.dest ? await destToPage(proxy, n.dest) : null,
      items: await outlineOf(proxy, n.items as never),
    });
  }
  return out;
}

export async function inspect(bytes: Uint8Array): Promise<Inspection> {
  const session = await engine.open(bytes);
  try {
    const proxy = session.proxy;
    const texts: string[] = [];
    const rotations: number[] = [];
    const sizes: Array<{ width: number; height: number }> = [];
    const links: LinkInfo[][] = [];
    for (let n = 1; n <= session.numPages; n++) {
      texts.push((await session.getText(n)).trim());
      const geometry = await session.getPageGeometry(n);
      rotations.push(geometry.rotate);
      sizes.push(geometry.size);
      const page = await session.getPage(n);
      const pageLinks: LinkInfo[] = [];
      for (const annot of await page.getAnnotations()) {
        const a = annot as { subtype?: string; dest?: unknown };
        if (a.subtype === 'Link') pageLinks.push({ page: a.dest ? await destToPage(proxy, a.dest) : null });
      }
      links.push(pageLinks);
    }
    const labels = (await proxy.getPageLabels()) as string[] | null;
    // pdf.js 6.5 (the version in package-lock.json, as installed on Windows) returns a Map; older versions a plain object.
    const rawFields = (await proxy.getFieldObjects()) as Map<string, unknown> | Record<string, unknown> | null;
    const fields = rawFields instanceof Map ? Object.fromEntries(rawFields) : rawFields;
    return {
      numPages: session.numPages,
      texts,
      rotations,
      sizes,
      outline: await outlineOf(proxy, (await proxy.getOutline()) as never),
      links,
      labels,
      fieldNames: fields ? Object.keys(fields).sort() : [],
    };
  } finally {
    await session.destroy();
  }
}

/** Page numbers (1-based, as written in the fixtures) read from each page's text. */
export function pageNumbers(inspection: Inspection, label = ''): number[] {
  return inspection.texts.map((t) => {
    const m = new RegExp(`${label}Page (\\d+)`).exec(t);
    return m ? Number(m[1]) : -1;
  });
}

export function flattenOutline(nodes: OutlineNode[]): OutlineNode[] {
  return nodes.flatMap((n) => [n, ...flattenOutline(n.items)]);
}
