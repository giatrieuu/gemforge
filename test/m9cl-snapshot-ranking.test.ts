import { expect, it } from 'vitest';
import { CandidateCollector, SnapshotCandidates, literalMask, snapshotLiteralMasks, rankWindows } from '../src/main/relevance.js';
import { searchLineDigest } from '../src/main/search.js';

it('preserves exact M8 candidate coordinates and masks in compact snapshots',()=>{
  const terms=['café','reserve','guard'];
  const old=new CandidateCollector(terms,false), next=new SnapshotCandidates();
  for(const file of ['/fixture/z.ts','/fixture/a.ts']){
    const lines=Array.from({length:5001},(_,i)=>i===5000?'export function caféGuard() { return reserve; }':i%7===0?'café reserve 🐢':'literal reserve');
    const masks=snapshotLiteralMasks(lines,terms);
    expect(next.offer(file,lines,masks,1)).toBe(true);
    for(let i=0;i<lines.length;i++){
      const raw=lines[i]!,mask=literalMask(raw,terms),hit={path:file,line:i+1,text:raw.trim().slice(0,300)};
      if(!mask)continue;
      expect(old.offer({...hit,lineDigest:searchLineDigest(raw)},raw)).toBe(true);
    }
  }
  expect(next.files.flatMap(f=>f.positions.map((line,i)=>[f.path,line,f.masks[i]]))).toEqual(old.rows.map(r=>[r.path,r.line,r.mask]));
});
it('refuses repeated or invalid compact snapshots; raw coordinate witness stays strict',()=>{
  const c=new SnapshotCandidates();
  expect(c.offer('/a',['test'],new Uint32Array([1]),1)).toBe(true);
  expect(()=>c.offer('/a',['test'],new Uint32Array([1]),1)).toThrow('repeated or invalid snapshot');
  expect(()=>c.offer('/b',['test'],new Uint32Array(),1)).toThrow('repeated or invalid snapshot');
  const raw=new CandidateCollector(['test'],false);
  expect(()=>raw.offer({path:'/c',line:1,text:'test'},'test')).toThrow('missing coordinate witness');
  expect(raw.offer({path:'/c',line:1,text:'test',lineDigest:searchLineDigest('test')},'test')).toBe(true);
  expect(()=>raw.offer({path:'/c',line:1,text:'other',lineDigest:searchLineDigest('other')},'other')).toThrow('conflicting candidate coordinate');
});
it('bulk matching exactly preserves substring overlap, case folding and line coordinates',()=>{
  const lines=['','Lease release LEASE','\u0130STANBUL','\u039f\u03a3','\u03a3','foo','','bar','a'.repeat(100000)+'tail','abcabc',''];
  const terms=['lease','release','i','\u0307','\u03c2','\u03c3','foo','bar','tail','abc','bc'];
  expect([...snapshotLiteralMasks(lines,terms)]).toEqual(lines.map(s=>literalMask(s,terms)));
  let state=123;
  const rand=()=>((state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296);
  const alphabet=['a','B','c','\u0130','\u03a3','\u00e9','\u0301',' ','_','$'];
  const sample=Array.from({length:5000},()=>Array.from({length:Math.floor(rand()*90)},()=>alphabet[Math.floor(rand()*alphabet.length)]).join(''));
  expect([...snapshotLiteralMasks(sample,['a','b','bc','i','\u0307','\u03c2','\u03c3','_','\u00e9','$'])]).toEqual(sample.map(s=>literalMask(s,['a','b','bc','i','\u0307','\u03c2','\u03c3','_','\u00e9','$'])));
});
it('compact file maxima choose the same centers and scores as the exhaustive sorted scan',()=>{
  const terms=['lease','release','guard','stop'];
  const old=new CandidateCollector(terms,false), compact=new SnapshotCandidates();
  let total=0;
  for(const file of ['/z','/a','/m','/b','/x']){
    const lines=Array.from({length:4401},(_,i)=>i%71===0?'guard stop':i%17===0?'release guard':i%7===0?'lease':'noise');
    const masks=snapshotLiteralMasks(lines,terms),weight=file==='/m'?2.8:1;
    const adjust=(line:string)=>line.includes('stop')?3:.5;
    total+=lines.length;
    expect(compact.offer(file,lines,masks,weight,adjust)).toBe(true);
    for(let i=0;i<lines.length;i++)if(masks[i]){
      const raw=lines[i]!;
      expect(old.offer({path:file,line:i+1,text:raw,lineDigest:searchLineDigest(raw)},raw)).toBe(true);
    }
  }
  const ranked=rankWindows(old.rows,terms.length,total);
  for(const row of ranked)row.score=row.score!*(row.path==='/m'?2.8:1)*(row.text!.includes('stop')?3:.5);
  ranked.sort((a,b)=>b.score!-a.score!||(a.path<b.path?-1:a.path>b.path?1:0)||a.line-b.line);
  for(const [radius,limit] of [[10,40],[24,30],[1,12]]){
    const selected:typeof ranked=[],counts=new Map<string,number>();
    const choose=(row:typeof ranked[number])=>{
      if(selected.length>=limit!||selected.some(x=>x.path===row.path&&Math.abs(x.line-row.line)<=radius!))return;
      selected.push(row);counts.set(row.path,(counts.get(row.path)??0)+1);
    };
    for(const row of ranked)if(!counts.has(row.path)&&row.score!>=ranked[0]!.score!*.18)choose(row);
    for(const row of ranked)if((counts.get(row.path)??0)<6)choose(row);
    for(const row of ranked)choose(row);
    expect(compact.select(terms.length,total,radius!,limit!)).toEqual(selected.map(({path,line,score})=>({path,line,score})));
  }
});
