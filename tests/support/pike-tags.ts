/** An independent reader of the tag tree and parent tree, written against the PDF specification with pikepdf. */
export const PIKE = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
root = pdf.Root.get('/StructTreeRoot')
out = {'tagged': root is not None, 'marked': bool(pdf.Root.get('/MarkInfo', {}).get('/Marked', False)), 'lang': str(pdf.Root.get('/Lang')) if '/Lang' in pdf.Root else None, 'roles': {}, 'bad': [], 'alt': {}, 'order': [], 'S': {}}
if root is not None:
    nt = pikepdf.NumberTree(root.ParentTree) if '/ParentTree' in root else None
    pages = {p.objgen: p for p in pdf.pages}
    def kids(e):
        k = e.get('/K')
        if k is None: return []
        return list(k) if isinstance(k, pikepdf.Array) else [k]
    def walk(e, pg, depth=0):
        if depth > 60: return
        if '/Pg' in e: pg = e.Pg
        s = str(e.get('/S', ''))
        s = s[1:]
        out['roles'][s] = out['roles'].get(s, 0) + 1
        if e.objgen != (0, 0):
            out['S'][f'{e.objgen[0]} {e.objgen[1]}'] = s
            if '/Alt' in e: out['alt'][f'{e.objgen[0]} {e.objgen[1]}'] = str(e.Alt)
        for k in kids(e):
            if isinstance(k, pikepdf.Dictionary) and '/S' in k:
                out['order'].append([f'{e.objgen[0]} {e.objgen[1]}', f'{k.objgen[0]} {k.objgen[1]}'])
                walk(k, pg, depth + 1)
            elif isinstance(k, int) or (isinstance(k, pikepdf.Dictionary) and str(k.get('/Type')) == '/MCR'):
                mcid = k if isinstance(k, int) else int(k.MCID)
                page = k.Pg if isinstance(k, pikepdf.Dictionary) and '/Pg' in k else pg
                if nt is None or '/StructParents' not in page:
                    out['bad'].append('no parent tree for a marked content reference'); continue
                arr = nt.get(int(page.StructParents))
                if arr is None or mcid >= len(arr) or arr[mcid] is None or arr[mcid].objgen != e.objgen:
                    out['bad'].append(f'parent tree does not lead back from MCID {mcid}')
            elif isinstance(k, pikepdf.Dictionary) and str(k.get('/Type')) == '/OBJR':
                o = k.Obj
                if nt is None or '/StructParent' not in o:
                    out['bad'].append('annotation without StructParent'); continue
                v = nt.get(int(o.StructParent))
                if v is None or v.objgen != e.objgen:
                    out['bad'].append('parent tree does not lead back from an annotation')
    top = root.K
    for e in (list(top) if isinstance(top, pikepdf.Array) else [top]):
        walk(e, None)
print(json.dumps(out))
`;
export interface Pike {
  tagged: boolean;
  marked: boolean;
  lang: string | null;
  roles: Record<string, number>;
  bad: string[];
  alt: Record<string, string>;
  order: Array<[string, string]>;
  S: Record<string, string>;
}
