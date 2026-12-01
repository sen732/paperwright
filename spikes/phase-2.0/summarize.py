#!/usr/bin/env python3
"""Condenses matrix.json into a readable table. Usage: summarize.py <matrix.json>"""
import json, sys
rows = json.load(open(sys.argv[1]))
def vis(v):
    if v is None: return '-'
    nums = [x for x in v if isinstance(x, (int, float))]
    return 'ERR' if len(nums) != len(v) else f'{max(nums):.2f}' if nums else '-'
print(f"{'file':26}{'engine':20}{'op':9}{'result':9}{'qpdf':5}{'vis%':6}{'sem-changed':28}{'sig in>out':14}{'enc':5}facts-changed / detail")
for r in rows:
    if r['outcome'] != 'WROTE':
        print(f"{r['file'][:25]:26}{r['engine']:20}{r['op']:9}{r['outcome']:9}{'':5}{'':6}{'':28}{'':14}{'':5}{(r.get('detail') or '')[:70]}")
        continue
    sem = ','.join(k for k in (r['semantic_changed'] or []) if k != 'text') + ('+TEXT' if 'text' in (r['semantic_changed'] or []) else '')
    sig = f"{r['sig_in']}>{r['sig_out']}" if r['sig_in'] else ''
    fc = r['facts_changed'] or {}
    print(f"{r['file'][:25]:26}{r['engine']:20}{r['op']:9}{'ok':9}{'Y' if r['qpdf_check'] else 'N':5}{vis(r['visual']):6}{sem[:27]:28}{sig[:13]:14}{str(r['encrypted_out'])[0]:5}{json.dumps(fc)[:90]}")
