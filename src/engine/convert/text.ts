import type { DocumentModel } from './model';

/** Plain text (UTF-8): paragraphs separated by a blank line, a form feed between pages. */
export function textFromModel(model: DocumentModel): { text: string; warnings: string[] } {
  const warnings = [...model.warnings];
  const pages = model.pages.map((p) => {
    for (const n of p.notes) warnings.push(`Page ${p.index + 1}: ${n}.`);
    const lines: string[] = [];
    for (const para of [...p.paras].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)) lines.push(para.text);
    return lines.join('\n\n');
  });
  return { text: pages.join('\n\f\n'), warnings };
}
