#!/usr/bin/env python3
"""Session A: immutable, content-addressed document prefixes; no cache deletion."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.request
import urllib.error

ROOT=Path('/data/projects/hedgedoc')
STORE=Path('/backups/builds/memex-prefix-session-A.json')
PROXY='http://192.168.1.99:18081'
SERVER='http://192.168.1.99:8080'
MODEL='memex-gemma4-26b-q4km-v1'
BOUNDARY='\n\nMEMEX LIVE REVIEW CONTEXT\n'
PREFIX='memex-trail-prefix-v1-'


def need(ok,msg):
    if not ok: raise RuntimeError(msg)


def say(s): print(s,flush=True)


def request(base,path,data=None,timeout=1200):
    req=urllib.request.Request(base+path,data=None if data is None else json.dumps(data).encode(),headers={'Content-Type':'application/json','Accept':'application/json'})
    try:
        with urllib.request.urlopen(req,timeout=timeout) as r: return json.load(r)
    except urllib.error.HTTPError as e: raise RuntimeError(f'{path}: HTTP {e.code}: {e.read().decode(errors="replace")[:600]}') from e


def registry():
    d=request(PROXY,'/status',timeout=10)
    rows={r['session']:r for r in d['sessions'] if r['frontend']=='default' and r['model']==MODEL and r['session'].startswith(PREFIX)}
    say(f'G5 KV registry: {len(d["sessions"])} snapshots | {len(rows)} permanent prefixes | {d["total_size_bytes"]/2**30:.2f}/{d["max_cache_size_bytes"]/2**30:.2f} GiB')
    return rows


def capability():
    d=request(PROXY,'/memex/prefix-capability',timeout=10)
    need(d.get('immutable_prefix') is True and d.get('prepare_only') is True,'Install G5 Session A service patch first')


def render(prompt,system,cfg):
    need(cfg['provider']=='llamacpp','Session A requires llama.cpp')
    need(prompt.count(BOUNDARY)==1,'Unexpected document boundary; check G3 prefix patch')
    rendered=request(SERVER,'/apply-template',{'messages':[{'role':'system','content':system},{'role':'user','content':prompt}]})['prompt']
    need(rendered.count(BOUNDARY)==1,'Unexpected rendered document boundary')
    def tokens(text):
        ids=request(SERVER,'/tokenize',{'content':text,'add_special':True,'parse_special':True})['tokens']
        need(isinstance(ids,list) and ids and all(type(t) is int for t in ids),'Invalid token IDs')
        return ids
    full=tokens(rendered); pre=tokens(rendered.split(BOUNDARY,1)[0])
    n=next((i for i,(a,b) in enumerate(zip(pre,full)) if a!=b),min(len(pre),len(full)))
    need(0<n<len(full) and n>=len(pre)-4 and len(full)+cfg['maxTokens']<98304,'Invalid token boundary or context too long')
    sess=PREFIX+hashlib.sha256(json.dumps(full[:n],separators=(',',':')).encode()).hexdigest()
    return sess,{'model':MODEL,'prompt':full,'prefix_tokens':n,'n_predict':cfg['maxTokens'],'temperature':cfg['temperature']}


def matches(row,rec):
    return bool(row and row.get('n_saved')==rec['tokens'] and row.get('size_bytes',0)>0)


def load():
    if not STORE.exists(): return None
    d=json.loads(STORE.read_text()); need(d.get('version')==1 and d.get('model')==MODEL and isinstance(d.get('sources'),dict),'Invalid Session A manifest');return d


def save(d):
    fd,name=tempfile.mkstemp(prefix='.memex-session-A-',dir=STORE.parent)
    try:
        with os.fdopen(fd,'w') as f: json.dump(d,f,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
        os.replace(name,STORE)
    finally: Path(name).unlink(missing_ok=True)


def summarize(d,rows):
    if d is None: say('Session A: no manifest; choose Amend to prepare current indexed documents, or Save to register existing prefixes.');return
    good=sum(matches(rows.get(r['session']),r) for r in d['sources'].values())
    say(f'Session A: {good}/{len(d["sources"])} recorded document prefixes available; scope: {", ".join(d["bundles"])}')
    if good!=len(d['sources']): say('Some entries need preparation. No existing prefix was deleted.')


def manage(args,mod):
    capability(); rows=registry(); prior=load(); summarize(prior,rows)
    if args.action in ('kv-status','kv-load'):
        if args.action=='kv-load':
            need(prior is not None,'No saved Session A')
            need(all(matches(rows.get(r['session']),r) for r in prior['sources'].values()),'Session A incomplete; use Amend')
            say('SESSION A LOADED (metadata verified; each prefix restored on demand into the single physical slot).')
        return
    scope=sorted(set(args.bundle));need(scope,'Select at least one bundle')
    if prior and args.action!='kv-rebuild': need(prior['bundles']==scope,'Bundle scope differs; select original scope or Rebuild manifest')
    index=mod.INDEX_PATH.read_text(encoding='utf8'); all_sources=mod.parse_sources(index)
    bundle_map,_=mod.load_source_bundle_map(all_sources)
    sources=mod.filter_sources_by_bundles(all_sources,bundle_map,scope);need(sources,'No indexed sources in selected scope')
    cfg=mod.load_model_settings(); token=mod.read_token()
    anchor=mod.build_cache_anchor(sources,mod.TRAIL_CACHE_ANCHOR_CHARS)
    budget=max(10000,cfg['maxPromptChars']-6500-mod.TRAIL_CACHE_ANCHOR_CHARS-mod.TRAIL_SHORTLIST_CONTEXT_CHARS)
    # Obtain the exact production system/user prompt from the real review function without calling inference.
    class Captured(Exception): pass
    original=mod.llm_chat
    captured={}
    def capture(settings,prompt,system):
        captured.update(prompt=prompt,system=system);raise Captured()
    manifest={'version':1,'session':'A','model':MODEL,'bundles':scope,'sources':{}}
    missing=0; prepared=0; unchanged=0
    say(f'{args.action}: {len(sources)} real indexed sources; only missing/changed token prefixes are prepared')
    for i,source in enumerate(sources,1):
        alias=source['alias'];content=mod.fetch_source_content(alias,token)
        need(isinstance(content,str) and content.strip(),f'Empty source {alias}')
        fitted=mod.fit_text(content,budget)[0]
        captured.clear();mod.llm_chat=capture
        try:
            try: mod.review_one_source_with_trails(cfg,i,source,fitted,[],mod.compact_review_trail_context([],mod.TRAIL_SHORTLIST_CONTEXT_CHARS),anchor,len(sources))
            except Captured: pass
        finally: mod.llm_chat=original
        need('prompt' in captured,'Could not capture real source review prompt')
        sess,body=render(captured['prompt'],captured['system'],cfg)
        rec={'session':sess,'tokens':body['prefix_tokens']}
        if matches(rows.get(sess),rec):
            unchanged+=1;say(f'{i}/{len(sources)} {alias}: PRESENT {rec["tokens"]} tokens; no inference')
        elif args.action=='kv-amend':
            say(f'{i}/{len(sources)} {alias}: preparing new/changed prefix ({rec["tokens"]} tokens)')
            result=request(PROXY,'/memex/prefix-review',dict(body,prepare_only=True))['memex_kv']
            need(result.get('session')==sess and result.get('prefix_tokens')==rec['tokens'] and result.get('prepare_only') is True,'G5 prefix preparation mismatch')
            rows[sess]={'n_saved':rec['tokens'],'size_bytes':result['bytes']};prepared+=1
            say(f'{i}/{len(sources)} {alias}: SAVED and restored {rec["tokens"]} tokens; {result["bytes"]} bytes')
        else:
            missing+=1;say(f'{i}/{len(sources)} {alias}: MISSING; use Amend')
        manifest['sources'][alias]=rec
    need(len(manifest['sources'])==len(sources),'Duplicate source aliases')
    # Manifest replacement is atomic; prefixes saved during a partial run remain discoverable on retry.
    save(manifest)
    say(f'SESSION A SAVED | {unchanged} existing | {prepared} prepared | {missing} missing | {len(sources)} indexed')
    summarize(manifest,registry())
    say('Cache-only operation: no Trail decisions, index changes, Apply, or OKF.')


def preview(args,mod):
    capability()
    original=mod.llm_chat
    def chat(cfg,prompt,system):
        if BOUNDARY not in prompt:
            say('Non-document consolidation: normal inference (no permanent prefix write)')
            # Existing model route, not redirected to the prefix namespace.
            return original(cfg,prompt,system)
        sess,body=render(prompt,system,cfg)
        d=request(PROXY,'/memex/prefix-review',body);kv=d['memex_kv']
        n=body['prefix_tokens'];need(kv['session']==sess and kv['cached_tokens']==n and kv['prefix_tokens']==n,'Prefix reuse failed')
        say(f'G5 KV {kv["previous"]}: {sess} | prefix={n} | prefix_reuse=100.0% | full_prompt={len(body["prompt"])}')
        need(isinstance(d.get('content'),str) and d['content'].strip(),'Empty review content');return d['content']
    mod.llm_chat=chat
    sys.argv=[str(ROOT/'memex/refresh_trails.py'),'--action','preview']
    for b in args.bundle: sys.argv.extend(('--bundle',b))
    return mod.main()


def main():
    p=argparse.ArgumentParser();p.add_argument('--action',choices=['preview','apply','kv-status','kv-load','kv-save','kv-amend','kv-rebuild'],required=True);p.add_argument('--bundle',action='append',default=[]);p.add_argument('--preview-hash',default='');p.add_argument('--confirmation',default='');args=p.parse_args()
    os.umask(0o077)
    with STORE.with_suffix('.lock').open('a') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise RuntimeError('Another Session A / Trail UI operation is active')
        import refresh_trails as mod
        if args.action=='preview': return preview(args,mod)
        if args.action=='apply':
            sys.argv=[str(ROOT/'memex/refresh_trails.py'),'--action','apply','--preview-hash',args.preview_hash,'--confirmation',args.confirmation];return mod.main()
        manage(args,mod);return 0

if __name__=='__main__':
    try: sys.exit(main())
    except Exception as exc: say('FATAL: '+str(exc));sys.exit(1)
