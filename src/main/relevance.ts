/**
 * Request-local candidate collection, independent of the caller's delivery cap.
 * M8 lexical window score (IDF, log-saturated frequency, coverage, center bonus).
 * No persistent corpus, filesystem authority, or oracle dependency.
 */
import type { SearchHit } from './search.js';

export const CANDIDATE_LIMIT = 100_000;
export const CANDIDATE_BYTES = 24 * 1024 * 1024;
export const WINDOW_RADIUS = 12;
const compare = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0;
export interface Candidate extends SearchHit {
  line: number;
  mask: number;
  declaration: boolean;
  score?: number;
  windowMask?: number;
}
export function literalMask(text:string, terms:readonly string[], caseSensitive=false):number {
  const s=caseSensitive?text:text.toLowerCase();
  let mask=0;
  for(let i=0;i<terms.length;i++)if(s.includes(terms[i]!))mask|=1<<i;
  return mask>>>0;
}
/** Request-local Aho-Corasick matcher. Every overlapping literal contributes
 * exactly the bit literalMask would contribute. Scan each UTF-16 code unit
 * once after the identical per-line lowercase transformation. Bound the
 * dense transition table; uncommon oversized queries use the exact fallback. */
export function createSnapshotLiteralMatcher(terms:readonly string[],check?:()=>void):(lines:readonly string[])=>Uint32Array {
  const fallback=(lines:readonly string[])=>Uint32Array.from(lines,(s,i)=>{if((i&1023)===0)check?.();return literalMask(s,terms,false);});
  if(!terms.length||terms.length>20||terms.some(t=>!t)||terms.reduce((n,t)=>n+t.length,0)>8192)return fallback;
  const alphabet=new Uint16Array(65536);let width=1;
  for(const term of terms)for(let i=0;i<term.length;i++){
    const c=term.charCodeAt(i);if(!alphabet[c])alphabet[c]=width++;
  }
  const trie:Array<Map<number,number>>=[new Map()],outputs:number[]=[0];
  for(let k=0;k<terms.length;k++){
    let state=0;const term=terms[k]!;
    for(let i=0;i<term.length;i++){
      const c=alphabet[term.charCodeAt(i)]!;let next=trie[state]!.get(c);
      if(next===undefined){
        next=trie.length;
        if((next+1)*width>1024*1024)return fallback;
        trie[state]!.set(c,next);trie.push(new Map());outputs.push(0);
      }
      state=next;
    }
    outputs[state]=(outputs[state]!|(1<<k))>>>0;
  }
  const trans=new Uint16Array(trie.length*width),fail=new Uint16Array(trie.length),queue:number[]=[];
  for(const [c,s] of trie[0]!){trans[c]=s;queue.push(s);}
  for(let i=0;i<queue.length;i++){
    const state=queue[i]!,base=state*width,back=fail[state]!*width;
    for(let c=1;c<width;c++){
      const next=trie[state]!.get(c);
      if(next===undefined){trans[base+c]=trans[back+c]!;continue;}
      trans[base+c]=next;fail[next]=trans[back+c]!;
      outputs[next]=(outputs[next]!|outputs[fail[next]!]!)>>>0;
      queue.push(next);
    }
  }
  const out=Uint32Array.from(outputs);
  const shift=terms.length,maskLimit=(1<<shift)-1;
  const packed=trie.length*width<=2**(32-shift)?new Uint32Array(trans.length):null;
  if(packed)for(let i=0;i<trans.length;i++){
    const next=trans[i]!;
    packed[i]=((next*width<<shift)|out[next]!)>>>0;
  }
  return (lines)=>{
    const masks=new Uint32Array(lines.length);
    for(let i=0;i<lines.length;i++){
      if((i&1023)===0)check?.();
      const text=lines[i]!.toLowerCase();let state=0,mask=0;
      if(packed){
        for(let start=0;start<text.length;start+=65536){
          if(start)check?.();
          const end=Math.min(start+65536,text.length);
          for(let j=start;j<end;j++){
            state=packed[(state>>>shift)+alphabet[text.charCodeAt(j)]!]!;
            mask|=state;
          }
        }
        masks[i]=mask&maskLimit;
      }else{
        for(let start=0;start<text.length;start+=65536){
          if(start)check?.();
          const end=Math.min(start+65536,text.length);
          for(let j=start;j<end;j++){
            state=trans[state*width+alphabet[text.charCodeAt(j)]!]!;
            mask|=out[state]!;
          }
        }
        masks[i]=mask;
      }
    }
    return masks;
  };
}
/**
 * Zero-allocation, case-insensitive single-pass UTF-8 Buffer Aho-Corasick scanner for ASCII terms.
 * Because UTF-8 multi-byte code units are all >= 0x80 and map to alphabet[b] = 0, ASCII term matching
 * on raw UTF-8 bytes is mathematically identical to UTF-16 decode + split + toLowerCase, with zero
 * string allocations and zero lowerLines RAM. Returns null if any term is non-ASCII or automaton exceeds cap.
 */
export function createRawBufferLiteralMatcher(
  terms:readonly string[],
  check?:()=>void
):((buf:Uint8Array)=>{totalLines:number;positions:number[];masks:number[];lineBytesTotal:number})|null {
  if(!terms.length||terms.length>20||terms.some(t=>!t||!/^[\x01-\x7f]+$/.test(t))||terms.reduce((n,t)=>n+t.length,0)>8192)return null;
  const alphabet=new Uint8Array(256);let width=1;
  for(const term of terms)for(let i=0;i<term.length;i++){
    let c=term.charCodeAt(i);if(c>=65&&c<=90)c+=32;
    if(!alphabet[c]){
      if(width>=255)return null;
      const id=width++;
      alphabet[c]=id;
      if(c>=97&&c<=122)alphabet[c-32]=id;
    }
  }
  const trie:Array<Map<number,number>>=[new Map()],outputs:number[]=[0];
  for(let k=0;k<terms.length;k++){
    let state=0;const term=terms[k]!;
    for(let i=0;i<term.length;i++){
      let ch=term.charCodeAt(i);if(ch>=65&&ch<=90)ch+=32;
      const c=alphabet[ch]!;let next=trie[state]!.get(c);
      if(next===undefined){
        next=trie.length;
        if((next+1)*width>1024*1024)return null;
        trie[state]!.set(c,next);trie.push(new Map());outputs.push(0);
      }
      state=next;
    }
    outputs[state]=(outputs[state]!|(1<<k))>>>0;
  }
  const trans=new Uint16Array(trie.length*width),fail=new Uint16Array(trie.length),queue:number[]=[];
  for(const [c,s] of trie[0]!){trans[c]=s;queue.push(s);}
  for(let i=0;i<queue.length;i++){
    const state=queue[i]!,base=state*width,back=fail[state]!*width;
    for(let c=1;c<width;c++){
      const next=trie[state]!.get(c);
      if(next===undefined){trans[base+c]=trans[back+c]!;continue;}
      trans[base+c]=next;fail[next]=trans[back+c]!;
      outputs[next]=(outputs[next]!|outputs[fail[next]!]!)>>>0;
      queue.push(next);
    }
  }
  const shift=terms.length,maskLimit=(1<<shift)-1;
  if(trie.length*width>2**(32-shift))return null;
  const packed=new Uint32Array(trans.length);
  for(let i=0;i<trans.length;i++){
    const next=trans[i]!;
    packed[i]=((next*width<<shift)|outputs[next]!)>>>0;
  }
  return (buf:Uint8Array)=>{
    const len=buf.length;
    if(!len)return {totalLines:0,positions:[],masks:[],lineBytesTotal:0};
    const positions:number[]=[],masks:number[]=[];
    let line=1,lineStart=0,state=0,mask=0,lineBytesTotal=0;
    for(let chunkStart=0;chunkStart<len;chunkStart+=65536){
      if(chunkStart)check?.();
      const chunkEnd=Math.min(chunkStart+65536,len);
      for(let j=chunkStart;j<chunkEnd;j++){
        const b=buf[j]!;
        if(b===10){
          const hit=mask&maskLimit;
          if(hit){
            positions.push(line);
            masks.push(hit);
            lineBytesTotal+=Math.min(300,j-lineStart);
          }
          if(j+1<len)line++;
          lineStart=j+1;state=0;mask=0;
        }else{
          state=packed[(state>>>shift)+alphabet[b]!]!;
          mask|=state;
        }
      }
    }
    if(buf[len-1]!==10){
      const hit=mask&maskLimit;
      if(hit){
        positions.push(line);
        masks.push(hit);
        lineBytesTotal+=Math.min(300,len-lineStart);
      }
    }
    return {totalLines:line,positions,masks,lineBytesTotal};
  };
}
export function snapshotLiteralMasks(lines:readonly string[],terms:readonly string[]):Uint32Array {
  return createSnapshotLiteralMatcher(terms)(lines);
}
function bits(mask:number, f:(i:number)=>void) {
  while(mask){const b=mask&-mask;f(31-Math.clz32(b));mask=(mask^b)>>>0;}
}
export function lexicalWeights(df:readonly number[], n:number):number[] {
  return df.map(x=>x?Math.log(1+(n-x+.5)/(x+.5)):0);
}
function scoreCoordinates(lines:readonly number[],masks:readonly number[],weights:number[],factors:number[][],radius:number,write:(index:number,score:number,windowMask:number)=>void) {
  const terms=weights.length,counts=new Int32Array(terms),denominator=Math.min(6,Math.max(1,terms));
  let left=0,right=0,active=0;
  const update=(index:number,d:number)=>{
    let mask=masks[index]!;
    while(mask){const b=mask&-mask,k=31-Math.clz32(b),c=(counts[k]??0)+d;counts[k]=c;
      active=c?(active|b)>>>0:(active&~b)>>>0;mask=(mask^b)>>>0;}
  };
  for(let i=0;i<lines.length;i++){
    const line=lines[i]!,centerMask=masks[i]!;
    while(right<lines.length&&lines[right]!<=line+radius)update(right++,1);
    while(left<right&&lines[left]!<line-radius)update(left++,-1);
    let score=0,covered=0,center=0,mask=active;
    while(mask){const b=mask&-mask,k=31-Math.clz32(b);covered++;score+=factors[k]![counts[k]!]!;if(centerMask&b)center+=weights[k]!;mask=(mask^b)>>>0;}
    write(i,score*(.65+.35*covered/denominator)+.24*center,active);
  }
}
/** Exact M8 window arithmetic, using sparse coordinates rather than dense per-line arrays. */
export function rankWindows(rows:Candidate[], terms:number, totalLines?:number, radius=WINDOW_RADIUS):Candidate[] {
  if(!rows.length)return [];
  const df=Array<number>(terms).fill(0);
  for(const row of rows){let mask=row.mask;while(mask){const b=mask&-mask,i=31-Math.clz32(b);df[i]=(df[i]??0)+1;mask=(mask^b)>>>0;}}
  const weights=lexicalWeights(df,totalLines??rows.length);
  const factors=weights.map(w=>Array.from({length:2*radius+2},(_,c)=>c?w*(1+.18*Math.log1p(c)):0));
  const byFile=new Map<string,Candidate[]>();
  for(const r of rows){const group=byFile.get(r.path)??[];group.push(r);byFile.set(r.path,group);}
  for(const file of byFile.values()){
    if(file.some((r,i)=>i>0&&r.line<file[i-1]!.line))file.sort((a,b)=>a.line-b.line);
    scoreCoordinates(file.map(r=>r.line),file.map(r=>r.mask),weights,factors,radius,(i,score,windowMask)=>{
      file[i]!.score=score;file[i]!.windowMask=windowMask;
    });
  }
  return rows.sort((a,b)=>(b.score??0)-(a.score??0)||compare(a.path,b.path)||a.line-b.line);
}

export type SnapshotSeed={path:string;line:number;score:number};
type SnapshotFile={path:string;positions:number[];masks:number[];adjustments?:number[];weight:number};
/** Same collection limits and same ranking arithmetic as the raw collector.
 * A hashed, unique file snapshot needs no per-hit object/digest/declaration
 * metadata. Only selected centers become objects. */
export class SnapshotCandidates {
  readonly files:SnapshotFile[]=[];
  private readonly seen=new Set<string>();
  private bytes=0;
  count=0;
  offer(path:string,lines:readonly string[],masks:Uint32Array,weight:number,symbolAdjustment?:(line:string)=>number):boolean {
    if(this.seen.has(path)||lines.length!==masks.length)throw new Error('SEARCH_EVIDENCE_INVALID: repeated or invalid snapshot');
    this.seen.add(path);
    const positions:number[]=[],values:number[]=[],adjustments=symbolAdjustment?[] as number[]:undefined;
    const pathBytes=Buffer.byteLength(path);
    for(let i=0;i<lines.length;i++){
      const mask=masks[i]!;if(!mask)continue;
      const raw=lines[i]!;
      this.bytes+=pathBytes+Buffer.byteLength(raw.trim().slice(0,300))+160;
      if(++this.count>CANDIDATE_LIMIT||this.bytes>CANDIDATE_BYTES)return false;
      positions.push(i+1);values.push(mask);
      if(adjustments)adjustments.push(symbolAdjustment!(raw));
    }
    if(positions.length)this.files.push({path,positions,masks:values,weight,adjustments});
    return true;
  }
  offerSparse(path:string,positions:number[],masks:number[],lineBytesTotal:number,weight:number,adjustments?:number[]):boolean {
    if(this.seen.has(path)||positions.length!==masks.length)throw new Error('SEARCH_EVIDENCE_INVALID: repeated or invalid snapshot');
    this.seen.add(path);
    if(!positions.length)return true;
    const pathBytes=Buffer.byteLength(path);
    this.count+=positions.length;
    this.bytes+=positions.length*(pathBytes+160)+lineBytesTotal;
    if(this.count>CANDIDATE_LIMIT||this.bytes>CANDIDATE_BYTES)return false;
    this.files.push({path,positions,masks,weight,adjustments});
    return true;
  }
  select(terms:number,totalLines:number,radius:number,limit:number):SnapshotSeed[]{
    const df=Array<number>(terms).fill(0);
    for(const file of this.files)for(const mask of file.masks)bits(mask,i=>{df[i]=(df[i]??0)+1;});
    const weights=lexicalWeights(df,totalLines);
    const factors=weights.map(w=>Array.from({length:2*WINDOW_RADIUS+2},(_,c)=>c?w*(1+.18*Math.log1p(c)):0));
    const files=this.files.map(file=>{
      const scores=new Float64Array(file.positions.length);
      scoreCoordinates(file.positions,file.masks,weights,factors,WINDOW_RADIUS,(i,score)=>{
        scores[i]=(score*file.weight)*(file.adjustments?.[i]??1);
      });
      return {file,scores,best:-1,picked:0};
    });
    type Ranked=typeof files[number];
    const findBest=(f:Ranked)=>{
      f.best=-1;let max=-Infinity;
      for(let i=0;i<f.scores.length;i++)if(f.scores[i]!>max){max=f.scores[i]!;f.best=i;}
    };
    const compareBest=(a:Ranked,b:Ranked)=>b.scores[b.best]!-a.scores[a.best]!||compare(a.file.path,b.file.path)||a.file.positions[a.best]!-b.file.positions[b.best]!;
    for(const f of files)findBest(f);
    const first=files.filter(f=>f.best>=0).sort(compareBest);
    const selected:SnapshotSeed[]=[];
    const choose=(f:Ranked)=>{
      const at=f.best,line=f.file.positions[at]!;
      selected.push({path:f.file.path,line,score:f.scores[at]!});f.picked++;
      for(let i=at;i<f.scores.length&&f.file.positions[i]!<=line+radius;i++)f.scores[i]=-Infinity;
      for(let i=at-1;i>=0&&f.file.positions[i]!>=line-radius;i--)f.scores[i]=-Infinity;
      findBest(f);
    };
    const threshold=first.length?first[0]!.scores[first[0]!.best]!*.18:Infinity;
    // First pass chooses one eligible center per file, exactly the sorted
    // global scan's order. Later passes use current maxima instead of
    // sorting and allocating all hits, with identical tie-breaking.
    for(const f of first){if(selected.length>=limit||f.scores[f.best]!<threshold)break;choose(f);}
    for(const cap of [6,Infinity])while(selected.length<limit){
      let best:Ranked|undefined;
      for(const f of files)if(f.best>=0&&f.picked<cap&&(!best||compareBest(f,best)<0))best=f;
      if(!best)break;choose(best);
    }
    return selected;
  }
}
/** Soft diversification, not a per-file quota. Preserve rare term centers before fill. */
export function selectCandidates(ranked:Candidate[], limit:number, terms:number):Candidate[] {
  if(ranked.length<=limit)return [...ranked].sort((a,b)=>compare(a.path,b.path)||a.line-b.line);
  const result:Candidate[]=[], used=new Set<Candidate>(), seen=new Map<string,number>();
  const offer=(row:Candidate)=>{if(result.length<limit&&!used.has(row)){result.push(row);used.add(row);}};
  const score=(r:Candidate)=>(r.score??0)+(r.declaration?2:0);
  const ordered=[...ranked].sort((a,b)=>score(b)-score(a)||compare(a.path,b.path)||a.line-b.line);
  const termCounts=Array<number>(terms).fill(0);
  for(const row of ordered)bits(row.mask,k=>{termCounts[k]=(termCounts[k]??0)+1;});
  const termOrder=termCounts.map((n,i)=>({n,i})).filter(x=>x.n>0).sort((a,b)=>a.n-b.n||a.i-b.i);
  for(const {i} of termOrder){const row=ordered.find(r=>r.mask&(1<<i));if(row)offer(row);}
  const adjusted=ordered.map(row=>{
    const count=seen.get(row.path)??0;seen.set(row.path,count+1);
    return {row,score:score(row)/(1+.45*Math.log1p(count))};
  }).sort((a,b)=>b.score-a.score||compare(a.row.path,b.row.path)||a.row.line-b.row.line);
  for(const {row} of adjusted){offer(row);if(result.length===limit)break;}
  return result;
}
export class CandidateCollector {
  readonly rows:Candidate[]=[];
  readonly terms:readonly string[];
  private readonly ids=new Map<string,Candidate>();
  private bytes=0;
  public incomplete=false;
  constructor(patterns:readonly string[],private readonly caseSensitive:boolean,private readonly regex=false) {
    this.terms=[...new Set(patterns.map(t=>caseSensitive?t:t.toLowerCase()))].slice(0,20);
  }
  offer(hit:SearchHit, raw:string):boolean {
    if(this.incomplete)return false;
    if(hit.line===undefined||!hit.lineDigest)throw new Error('SEARCH_EVIDENCE_INVALID: missing coordinate witness');
    const key=hit.path+'\0'+hit.line;
    const existing=this.ids.get(key);
    if(existing){
      if(existing.lineDigest!==hit.lineDigest)throw new Error('SEARCH_EVIDENCE_CHANGED: conflicting candidate coordinate');
      return true;
    }
    const cost=Buffer.byteLength(hit.path)+Buffer.byteLength(hit.text??'')+160;
    if(this.rows.length>=CANDIDATE_LIMIT||this.bytes+cost>CANDIDATE_BYTES){this.incomplete=true;return false;}
    const mask=literalMask(raw,this.terms,this.caseSensitive)||(this.regex?1:0);
    const row:Candidate={...hit,line:hit.line,mask,declaration:/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+[A-Za-z_$]/.test(raw)};
    this.bytes+=cost;this.rows.push(row);this.ids.set(key,row);
    return true;
  }
  finish(limit:number):SearchHit[] {
    const ranked=rankWindows(this.rows,this.terms.length);
    return selectCandidates(ranked,limit,this.terms.length).map(({path,line,text,lineDigest})=>({path,line,text,lineDigest}));
  }
}

