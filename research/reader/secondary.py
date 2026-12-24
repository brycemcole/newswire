import json,sys
from pathlib import Path
from fit import read,eligible,linear
root=Path(sys.argv[1])
policies=json.loads(Path('policies.json').read_text())['policies']
base=read(root/'train.jsonl')+read(root/'evaluation.jsonl')
external={(r['source'],r['key']):r for r in read(root/'compare.jsonl')}
def value(r,side,name):
    return external[r['source'],r['key']][side][name]
def accepted(r):return r['original']['chars']>=400
cal=[r for r in base if r['role']=='calibrate' and accepted(r)]
ev=[r for r in base if r['role']=='eval']
good=[r for r in ev if accepted(r) and (r['f1'] or 0)>=.8]
bad=[r for r in ev if eligible(r) and r['residual']['chars']>=400]
for name in ('mozilla','webxtract','articleScore','bodyScore'):
    scores=[value(r,'original',name) for r in cal]
    valid=sorted(x for x in scores if x is not None)
    threshold=.5 if name in ('mozilla','webxtract') else valid[len(valid)//100]
    print(name,threshold)
    for rows,side in [(good,'original'),(bad,'residual')]:
        v=[value(r,side,name) for r in rows]
        print(side,len(v),sum(x is not None and x<threshold for x in v),'missing',v.count(None))
for rows in [bad,[r for r in bad if r['after']==0]]:
    p=policies['paired']
    print('flagged',sum(linear(r['residual'],p['weights'])<p['cut'] for r in rows),'of',len(rows))
