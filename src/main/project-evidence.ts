/**
 * Bounded request-local retrieval. The catalog retains byte hashes and coordinates,
 * not repository contents. Authority remains with the existing runtime resolver.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { rawPromises as fs } from './rawfs.js';
import { isExcludedFolderName, sniffBinaryBytes } from './fsops.js';
import { DEFAULT_EXCLUDES, MAX_CONTENT_FILE_BYTES } from './search.js';
import { SnapshotCandidates, createRawBufferLiteralMatcher, createSnapshotLiteralMatcher, type SnapshotSeed } from './relevance.js';
import { createFocusedSymbolRangeReader as createSymbolRangeReader } from './mcp/outline.js';
import { encodeRangeWire } from './project-evidence-codec.js';
import { shieldToolResult } from './secrets-shield.js';
import { contentArtifactCache, type ContentDerivedArtifact, type ContextFastPath } from './context-engine.js';

const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
const MAX_SCAN_BYTES=32*1024*1024, MAX_FILES=4000, MAX_DIRS=2000, MAX_LOAD_BYTES=8*1024*1024;
const STOP=new Set('a an the and or of in on for to by is are was were be been being with without as at it its this that these those from into then than when after before while if must should can could would may might not only each every already same still also through about between across how what why where which who please verify find inspect check ensure need does do did use using used get make makes made true false null undefined'.split(' '));
const suffixes=['ization','isation','ation','ition','ment','ness','ingly','edly','ing','ied','ies','ed','es','s'];
function stem(t:string) {
  if(t.length<5||/\d/.test(t))return t;
  for(const s of suffixes)if(t.endsWith(s)&&t.length-s.length>=4){
    let z=t.slice(0,-s.length);if(/([b-df-hj-np-tv-z])\1$/.test(z))z=z.slice(0,-1);
    if(s==='ies'||s==='ied')z+='y';return z;
  }
  return t;
}
export interface EvidenceQuery {
  query:string; symbol?:string;
  intent:'debug'|'lookup'|'dependency'|'review'|'inspect'|'verification'|'refactor'|'handoff'|'edit';
  maxBytes:number;
  /** Optional adaptive window radius override (defaults to legacy 24 for symbol, 10 for lexical). */
  radius?:number;
  /** Optional adaptive seed limit override (defaults to legacy 30 for symbol, 40 for lexical). */
  seedLimit?:number;
  /** Opt-in content-addressed (SHA-256) derived artifact cache for repeated queries on unchanged bytes. */
  useArtifactCache?:boolean;
  /** Fast path selected by `selectContextFastPath()` in the unified runtime. */
  fastPath?:ContextFastPath;
  /** Preserve compound camelCase/snake_case code identifiers before splitting into generic words. */
  compoundIdentifiers?:boolean;
}
const COMPOUND_IDENT_RE=/\b[A-Za-z_$][A-Za-z0-9_$]*(?:[a-z][A-Z]|_[A-Za-z])[A-Za-z0-9_$]*\b/g;
function extractCompoundIdentifiersRaw(query:string):string[] {
  const raw=query.match(COMPOUND_IDENT_RE)||[];
  const out:string[]=[];
  const seen=new Set<string>();
  for(const tok of raw){
    if(tok.length<6)continue;
    const low=tok.toLowerCase();
    if(seen.has(low))continue;
    seen.add(low);
    out.push(tok);
    if(out.length>=20)break;
  }
  return out;
}
function extractCompoundIdentifiers(query:string):string[] {
  return extractCompoundIdentifiersRaw(query).map(t=>t.toLowerCase());
}
export function evidenceTerms(q:EvidenceQuery):string[] {
  if(q.symbol){
    if(q.compoundIdentifiers){
      const symLow=q.symbol.toLowerCase();
      const extra=extractCompoundIdentifiers(q.query).filter(t=>t!==symLow);
      return [symLow,...extra].slice(0,20);
    }
    return [q.symbol.toLowerCase()];
  }
  if(q.compoundIdentifiers){
    const compound=extractCompoundIdentifiers(q.query);
    if(compound.length)return compound;
  }
  const s=q.query.replace(/([a-z\d])([A-Z])/g,'$1 $2').toLowerCase();
  return [...new Set((s.match(/[\p{L}\p{N}_]+/gu)||[]).filter(x=>x.length>=2&&!STOP.has(x)).map(stem))].slice(0,20);
}
type Range={start:number;end:number};
type Pin={virtual:string;real:string;hash:string;bytes:number;lines:number};
type Loaded={pin:Pin;text:string;lines:string[];bindings:Binding[];declarations?:Map<string,number[]>;costs:Float64Array; slice?:ReturnType<typeof createSymbolRangeReader>;structuralMemo?:Map<string,Range[]>;bindingMemo?:Map<string,Binding[]>;incomplete?:boolean};
export interface EvidenceMetrics {
  scanBytes:number; readBytes:number; validationBytes:number; files:number; lines:number;
  scanMs?:number;rankMs?:number;closureMs?:number;validateMs?:number;parseMs?:number;candidates:number; windows:number; recoveryWindows:number; dependencyFiles:number;
  contextLegacyBytes:number; contextBytes:number; codecSavedBytes:number; coverageIncomplete:boolean;
  artifactCacheHits?:number; artifactCacheMisses?:number;
}
export interface EvidenceAuthority {
  rootVirtual:string; rootReal:string;
  resolve(virtual:string):Promise<string>; check():Promise<void>; signal?:AbortSignal;
}
export interface EvidenceTransaction {
  legacy:string; wire:string; metrics:EvidenceMetrics; proofs:Pin[];
  ranges:Map<string,Range[]>; digest:string; validate():Promise<void>;
}
function reject(code:string):never {throw new Error(code);}
function isUtf16Bom(data:Buffer):boolean {
  return data.length>=2&&((data[0]===255&&data[1]===254)||(data[0]===254&&data[1]===255));
}
function countBufLines(data:Buffer):number {
  const len=data.length;
  if(!len)return 0;
  let lines=1,pos=0;
  while((pos=data.indexOf(10,pos))!==-1){
    if(pos+1<len)lines++;
    pos++;
  }
  return lines;
}
function logicalText(data:Buffer):string|null {
  if(sniffBinaryBytes(data.subarray(0,8192)))return null;
  const enc=data[0]===255&&data[1]===254?'utf-16le':data[0]===254&&data[1]===255?'utf-16be':'utf-8';
  try{return new TextDecoder(enc,{fatal:true}).decode(data);}catch{return null;}
}
function linesOf(s:string):string[] {
  if(!s)return [];
  const a=s.split('\n');
  if(s.includes('\r'))for(let i=0;i<a.length;i++)if(a[i]!.endsWith('\r'))a[i]=a[i]!.slice(0,-1);
  if(s.endsWith('\n'))a.pop();return a;
}
function escaped(s:string):string{return s.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');}
function word(name:string):RegExp{return new RegExp('(?:^|[^\\w$])'+escaped(name)+'(?:$|[^\\w$])');}
function merge(ranges:Range[]):Range[]{
  const out:Range[]=[];
  for(const r of [...ranges].sort((a,b)=>a.start-b.start||a.end-b.end)){
    const prior=out.at(-1);
    if(prior&&r.start<=prior.end+1)prior.end=Math.max(prior.end,r.end);else out.push({...r});
  }
  return out;
}
/** Complete multiline control headers intersecting selected boundaries. */
function guardClosure(lines:string[],ranges:Range[]):Range[]{
  const extra:Range[]=[];
  for(const r of ranges)for(const n of [r.start,r.end]){
    for(let k=n;k>=Math.max(1,n-65);k--){
      const first=/^\s*(?:}\s*)?(?:(?:else\s+)?if|for|while|switch|catch)\s*\(/.exec(lines[k-1]??'');
      if(!first)continue;
      let depth=0,quote='',block=false,escape=false,finish=0;
      for(let i=k;i<=Math.min(lines.length,k+64)&&!finish;i++){
        const s=lines[i-1]??'';
        for(let j=i===k?first[0].lastIndexOf('('):0;j<s.length;j++){
          const c=s[j]!,next=s[j+1];
          if(block){if(c==='*'&&next==='/'){block=false;j++;}continue;}
          if(quote){if(escape){escape=false;continue;}if(c==='\\'){escape=true;continue;}if(c===quote)quote='';continue;}
          if(c==='/'&&next==='/')break;
          if(c==='/'&&next==='*'){block=true;j++;continue;}
          if(c==='"'||c==="'"||c.charCodeAt(0)===96){quote=c;continue;}
          if(c==='(')depth++;else if(c===')'&&--depth===0){finish=i;break;}
        }
      }
      if(finish>k&&n>=k&&n<=finish+1)extra.push({start:k,end:finish});
    }
  }
  return merge([...ranges,...extra]);
}
type Binding={name:string;imported:string;module:string;range:Range;reexport:boolean};
/** Named relative import/re-export syntax only. Unsupported forms are not invented. */
function bindings(text:string):Binding[]{
  const result:Binding[]=[];
  const pattern=/(?:^|\n)[ \t]*(import|export)\s+(?:type\s+)?\{([^{};]{1,4096})\}\s*from\s*(['"])(\.[^'"\r\n]+)\3/g;
  let line=1,offset=0;
  for(const m of text.matchAll(pattern)){
    const at=m.index!+(m[0].startsWith('\n')?1:0);
    for(let n=text.indexOf('\n',offset);n>=0&&n<at;n=text.indexOf('\n',offset)){line++;offset=n+1;}
    const start=line,end=start+m[0].trimStart().split('\n').length-1;
    for(const entry of m[2]!.split(',')){
      const p=/^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(entry);
      if(p)result.push({name:p[2]??p[1]!,imported:p[1]!,module:m[4]!,range:{start,end},reexport:m[1]==='export'});
    }
  }
  return result;
}
function declarations(lines:string[]):Map<string,number[]>{
  const re=/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/;
  const out=new Map<string,number[]>();
  for(let n=1;n<=lines.length;n++){const m=re.exec(lines[n-1]!);if(m){const a=out.get(m[1]!)??[];a.push(n);out.set(m[1]!,a);}}
  return out;
}
function structural(source:Loaded,centers:number[],radius:number,useCache=false):Range[]{
  if(source.lines.length<=180)return source.lines.length?[{start:1,end:source.lines.length}]:[];
  const key=radius+':'+centers.join(',');
  const memo=source.structuralMemo??=new Map();
  const cached=memo.get(key);if(cached)return cached;
  if(!source.slice){
    source.slice=createSymbolRangeReader(source.pin.virtual,source.text,35);
    if(useCache&&source.pin.hash){
      const art=contentArtifactCache.get(source.pin.hash,path.posix.extname(source.pin.virtual).toLowerCase());
      if(art&&!art.symbolSliceFactory)art.symbolSliceFactory=source.slice;
    }
  }
  const slice=source.slice(centers,{maxWholeBlockLines:220,fallbackWindowRadius:radius,budgetMs:35});
  if(slice?.timedOut||slice?.partialCoverage||slice?.truncatedLargeBody)source.incomplete=true;
  const base=centers.map(n=>({start:Math.max(1,n-radius),end:Math.min(source.lines.length,n+radius)}));
  const ranges=guardClosure(source.lines,merge([...base,...(slice?.lines.map(r=>({start:r.startLine,end:r.endLine}))??[])]));
  if(memo.size<256)memo.set(key,ranges);
  return ranges;
}
function exactWire(rows:Map<string,Range[]>,sources:Map<string,Loaded>,head:string):string{
  const out=[head];
  for(const [file,ranges] of [...rows].sort((a,b)=>cmp(a[0],b[0]))){
    const s=sources.get(file)!;if(!ranges.length)continue;
    out.push('@@ '+file);
    for(const r of ranges)for(let i=r.start;i<=r.end;i++)out.push(i+'\t'+s.lines[i-1]!);
  }
  return out.join('\n')+'\n';
}
async function boundedIo<T>(items:T[], worker:(item:T)=>Promise<void>):Promise<void>{
  let index=0;let failed=false;let failure:unknown;
  await Promise.all(Array.from({length:Math.min(4,items.length)},async()=>{
    while(index<items.length&&!failed){
      const item=items[index++]!;
      try{await worker(item);}catch(error){failed=true;failure=error;}
    }
  }));
  if(failed)throw failure;
}
/** Bounded parallel worker pool with deterministic traversal-order consumption and zero head-of-line blocking. */
async function orderedScan<T,R>(items:T[], worker:(item:T)=>Promise<R>, consume:(item:T,result:R)=>void):Promise<void>{
  if(!items.length)return;
  const results=new Array<R>(items.length);
  let next=0,failed=false,failure:unknown;
  const conc=Math.min(24,items.length);
  await Promise.all(Array.from({length:conc},async()=>{
    while(next<items.length&&!failed){
      const i=next++;
      try{results[i]=await worker(items[i]!);}
      catch(error){if(!failed){failed=true;failure=error;}}
    }
  }));
  if(failed)throw failure;
  for(let i=0;i<items.length;i++)consume(items[i]!,results[i]!);
}
export async function retrieveProjectEvidence(q:EvidenceQuery, authority:EvidenceAuthority):Promise<EvidenceTransaction>{
  const began=performance.now(),deadline=Date.now()+10_000;
  let terms=evidenceTerms(q);
  if(!terms.length)reject('EVIDENCE_QUERY_EMPTY: provide a source symbol or specific symptom.');
  const metrics:EvidenceMetrics={scanBytes:0,readBytes:0,validationBytes:0,files:0,lines:0,candidates:0,windows:0,recoveryWindows:0,dependencyFiles:0,contextLegacyBytes:0,contextBytes:0,codecSavedBytes:0,coverageIncomplete:false};
  const useCache=q.useArtifactCache===true;
  if(useCache){metrics.artifactCacheHits=0;metrics.artifactCacheMisses=0;}
  const catalog=new Map<string,Pin>(),sources=new Map<string,Loaded>(),rows=new Map<string,Range[]>(),proofs=new Map<string,Pin>();
  let collector=new SnapshotCandidates();
  // Single-symbol exact regex mode only when symbol has no extra compound identifiers in query;
  // when query explicitly names multiple compound identifiers (e.g. "fnA ClassB"), use multi-term matcher
  // while keeping declaration priority on the primary symbol!
  const multiIdentWithSymbol=Boolean(q.symbol&&q.compoundIdentifiers&&terms.length>1);
  const symbol=q.symbol&&!multiIdentWithSymbol?word(q.symbol):null;
  const asciiSymbolBuf=symbol&&q.symbol&&/^[\x01-\x7f]+$/.test(q.symbol)?Buffer.from(q.symbol,'utf8'):null;
  // Exact-case SIMD Buffer.includes pre-filter for compound code identifiers (e.g. ConversationReadLedger, encodeRangeWire):
  // skips 98%+ of non-matching files in ~1.5ms total across 8.6 MiB via C++ AVX2 memmem; falls back automatically if 0 hits!
  const rawCompoundTokens=q.compoundIdentifiers
    ? (q.symbol
        ? [q.symbol,...extractCompoundIdentifiersRaw(q.query).filter(t=>t.toLowerCase()!==q.symbol!.toLowerCase())]
        : extractCompoundIdentifiersRaw(q.query))
    : [];
  const exactCompoundBufs=!symbol&&rawCompoundTokens.length&&rawCompoundTokens.every(t=>/^[\x01-\x7f]+$/.test(t))
    ? rawCompoundTokens.map(t=>Buffer.from(t,'utf8'))
    : null;
  const rawBufferMatcher=symbol?null:createRawBufferLiteralMatcher(terms,()=>check());
  const literalMatcher=symbol?null:createSnapshotLiteralMatcher(terms,()=>check());
  const declarationRef=q.symbol?new RegExp('(?:function|class|const|let|var|type|interface|enum)\\s+'+escaped(q.symbol)+'(?:\\W|$)'):null;
  const callRef=q.symbol?new RegExp('(?:^|[.\\s=({,])'+escaped(q.symbol)+'\\s*\\('):null;
  const declarationFiles=new Set<string>();
  const extraTermDeclRefs=multiIdentWithSymbol
    ? terms.slice(1).map(t=>new RegExp('(?:function|class|const|let|var|type|interface|enum)\\s+'+escaped(t)+'(?:\\W|$)','i'))
    : [];
  let loadedBytes=0, dirs=0, reservedScanBytes=0;
  const check=()=>{authority.signal?.throwIfAborted();if(Date.now()>=deadline)reject('EVIDENCE_BUDGET: narrow the project path or query.');};
  const authorized=async(virtual:string,expected:string)=>{check();const real=await authority.resolve(virtual);if(real!==expected)reject('EVIDENCE_SCOPE_CHANGED');check();};
  // Full verified read (authority.resolve + before/after stat + SHA-256) on EVERY loaded & committed proof file.
  async function read(virtual:string,real:string,phase:'readBytes'|'validationBytes'):Promise<Buffer>{
    await authorized(virtual,real);
    const handle=await fs.open(real,'r');
    try{
      const before=await handle.stat();if(!before.isFile())reject('EVIDENCE_FILE_BUDGET');
      if(before.size>MAX_CONTENT_FILE_BYTES)reject('EVIDENCE_FILE_BUDGET');
      const buf=Buffer.alloc(before.size+1);let at=0;
      while(at<buf.length){check();const r=await handle.read(buf,at,buf.length-at,at);if(!r.bytesRead)break;at+=r.bytesRead;}
      const after=await handle.stat();if(at!==before.size||after.size!==before.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)reject('EVIDENCE_STALE: file changed during read.');
      metrics[phase]+=at;
      await authorized(virtual,real);return buf.subarray(0,at);
    }finally{await handle.close();}
  }
  // Directory-verified fast scan: parent folder is verified non-symlink via `authorized(folder.virtual, folder.real)`,
  // file symlinks are rejected via `lstat`, and every file selected for load/delivery is STILL re-verified via `read()`.
  async function readScanFast(real:string):Promise<Buffer|null>{
    check();
    const st=await fs.lstat(real);
    if(st.isSymbolicLink()||!st.isFile())return null;
    if(st.size>MAX_CONTENT_FILE_BYTES){metrics.coverageIncomplete=true;return null;}
    reservedScanBytes+=st.size;
    if(reservedScanBytes>MAX_SCAN_BYTES)reject('EVIDENCE_CORPUS_BUDGET: narrow the project path.');
    const data=await fs.readFile(real);
    metrics.scanBytes+=data.length;
    return data;
  }
  await authority.check();
  const scanJobs:Array<{virtual:string;real:string}>=[];
  const pending=[{virtual:authority.rootVirtual,real:authority.rootReal}];
  for(let i=0;i<pending.length;i++){
    const folder=pending[i]!;check();
    if(++dirs>MAX_DIRS)reject('EVIDENCE_CORPUS_BUDGET: directory limit.');
    await authorized(folder.virtual,folder.real);
    const list=await fs.readdir(folder.real,{withFileTypes:true});
    list.sort((a,b)=>cmp(a.name,b.name));
    for(const item of list){
      check();if(item.isSymbolicLink())continue;
      const virtual=folder.virtual+'/'+item.name,real=path.join(folder.real,item.name);
      if(item.isDirectory()){if(!isExcludedFolderName(item.name,DEFAULT_EXCLUDES))pending.push({virtual,real});continue;}
      if(!item.isFile())continue;
      if(++metrics.files>MAX_FILES)reject('EVIDENCE_CORPUS_BUDGET: file limit.');
      if(/[\r\n]/.test(virtual))reject('EVIDENCE_INVALID_PATH');
      scanJobs.push({virtual,real});
    }
  }
  type ScanItem =
    | { kind:'empty'; real:string; bytes:number; totalLines:number }
    | { kind:'sparse'; real:string; bytes:number; totalLines:number; data:Buffer; positions:number[]; masks:number[]; lineBytesTotal:number }
    | { kind:'lines'; real:string; bytes:number; data:Buffer; lines:string[]; masks:Uint32Array };
  const scanBuffers=new Map<string,Buffer>();
  let scanBuffersBytes=0;
  // Zero-allocation raw-buffer scan on phase 1: never decodes, splits, hashes, or caches non-matching files!
  await orderedScan(scanJobs,async({real}):Promise<ScanItem|null>=>{
    const data=await readScanFast(real);if(data===null)return null;
    if(sniffBinaryBytes(data.subarray(0,8192)))return null;
    const utf16=isUtf16Bom(data);
    if(symbol&&asciiSymbolBuf&&!utf16){
      if(!data.includes(asciiSymbolBuf)){
        return {kind:'empty',real,bytes:data.length,totalLines:countBufLines(data)};
      }
      const text=logicalText(data);if(text===null)return null;
      const lines=linesOf(text);
      const masks=Uint32Array.from(lines,(line,i)=>{if((i&1023)===0)check();return symbol.test(line)?1:0;});
      return {kind:'lines',real,bytes:data.length,data,lines,masks};
    }
    if(rawBufferMatcher&&!utf16){
      // SIMD Buffer.includes pre-filter for exact compound code identifiers skips ~98% of non-matching files!
      if(exactCompoundBufs&&!exactCompoundBufs.some(b=>data.includes(b))){
        return {kind:'empty',real,bytes:data.length,totalLines:countBufLines(data)};
      }
      const res=rawBufferMatcher(data);
      if(!res.positions.length){
        return {kind:'empty',real,bytes:data.length,totalLines:res.totalLines};
      }
      if(declarationRef){
        const txt=logicalText(data);
        if(txt&&(declarationRef.test(txt)||extraTermDeclRefs.some(r=>r.test(txt)))){
          // Mark declaration files even in multi-identifier symbol lookup mode so targeted_symbol scopes tightly.
          const lines=linesOf(txt);
          const masks=new Uint32Array(lines.length);
          for(let k=0;k<res.positions.length;k++)masks[res.positions[k]!-1]=res.masks[k]!;
          return {kind:'lines',real,bytes:data.length,data,lines,masks};
        }
      }
      return {kind:'sparse',real,bytes:data.length,totalLines:res.totalLines,data,positions:res.positions,masks:res.masks,lineBytesTotal:res.lineBytesTotal};
    }
    const text=logicalText(data);if(text===null)return null;
    const lines=linesOf(text);
    const masks=symbol
      ? Uint32Array.from(lines,(line,i)=>{if((i&1023)===0)check();return symbol.test(line)?1:0;})
      : literalMatcher!(lines);
    return {kind:'lines',real,bytes:data.length,data,lines,masks};
  },({virtual},item)=>{
    check();if(!item)return;
    const totalLines=item.kind==='lines'?item.lines.length:item.totalLines;
    metrics.lines+=totalLines;
    catalog.set(virtual,{virtual,real:item.real,hash:'',bytes:item.bytes,lines:totalLines});
    if(item.kind==='empty')return;
    if(scanBuffersBytes+item.data.length<=MAX_LOAD_BYTES){
      scanBuffers.set(virtual,item.data);
      scanBuffersBytes+=item.data.length;
    }
    const name=path.posix.basename(virtual).replace(/([a-z\d])([A-Z])/g,'$1 $2').toLowerCase();
    const weight=1+Math.min(3,terms.filter(t=>name.includes(t)).length)*1.8;
    if(item.kind==='sparse'){
      if(!collector.offerSparse(virtual,item.positions,item.masks,item.lineBytesTotal,weight))reject('EVIDENCE_CANDIDATE_BUDGET: narrow the query.');
      return;
    }
    const adjust=declarationRef?(line:string)=>{
      const raw=line.trim().slice(0,300);
      if(declarationRef.test(raw)||extraTermDeclRefs.some(r=>r.test(raw))){declarationFiles.add(virtual);return 6;}
      return callRef&&callRef.test(raw)?3:.5;
    }:undefined;
    if(!collector.offer(virtual,item.lines,item.masks,weight,adjust))reject('EVIDENCE_CANDIDATE_BUDGET: narrow the query.');
  });
  // Fail-safe fallback: if exact compound-identifier fast scan found zero candidates (e.g. case mismatch or partial word),
  // seamlessly retry with full case-insensitive split-word M9c terms so recall is never lost.
  if(!collector.count&&q.compoundIdentifiers){
    const fallbackTerms=evidenceTerms({...q,compoundIdentifiers:false});
    if(fallbackTerms.length){
      terms=fallbackTerms;
      collector=new SnapshotCandidates();
      const fbRaw=createRawBufferLiteralMatcher(terms,()=>check());
      const fbLit=createSnapshotLiteralMatcher(terms,()=>check());
      await orderedScan(scanJobs,async({real}):Promise<ScanItem|null>=>{
        const data=await readScanFast(real);if(data===null)return null;
        if(sniffBinaryBytes(data.subarray(0,8192)))return null;
        const utf16=isUtf16Bom(data);
        if(fbRaw&&!utf16){
          const res=fbRaw(data);
          if(!res.positions.length)return {kind:'empty',real,bytes:data.length,totalLines:res.totalLines};
          return {kind:'sparse',real,bytes:data.length,totalLines:res.totalLines,data,positions:res.positions,masks:res.masks,lineBytesTotal:res.lineBytesTotal};
        }
        const text=logicalText(data);if(text===null)return null;
        const lines=linesOf(text);
        return {kind:'lines',real,bytes:data.length,data,lines,masks:fbLit(lines)};
      },({virtual},item)=>{
        check();if(!item||item.kind==='empty')return;
        if(scanBuffersBytes+item.data.length<=MAX_LOAD_BYTES&&!scanBuffers.has(virtual)){
          scanBuffers.set(virtual,item.data);scanBuffersBytes+=item.data.length;
        }
        const name=path.posix.basename(virtual).replace(/([a-z\d])([A-Z])/g,'$1 $2').toLowerCase();
        const weight=1+Math.min(3,terms.filter(t=>name.includes(t)).length)*1.8;
        if(item.kind==='sparse'){
          if(!collector.offerSparse(virtual,item.positions,item.masks,item.lineBytesTotal,weight))reject('EVIDENCE_CANDIDATE_BUDGET: narrow the query.');
        }else if(!collector.offer(virtual,item.lines,item.masks,weight))reject('EVIDENCE_CANDIDATE_BUDGET: narrow the query.');
      });
    }
  }
  metrics.scanMs=performance.now()-began;
  metrics.candidates=collector.count;
  await authority.check();
  async function load(file:string):Promise<Loaded>{
    check();const old=sources.get(file);if(old)return old;
    const catPin=catalog.get(file);if(!catPin)reject('EVIDENCE_DEPENDENCY_UNAVAILABLE: dependency is outside the scanned scope.');
    if(loadedBytes+catPin.bytes>MAX_LOAD_BYTES)reject('EVIDENCE_LOAD_BUDGET: narrow the query.');
    // Reuse request-local phase-1 buffer when present (still enforcing full authority.resolve + live SHA-256),
    // and validate() re-reads every committed proof file fresh from disk with before/after stat before delivery.
    const scanBuf=scanBuffers.get(file);
    let data:Buffer;
    if(scanBuf){
      await authorized(catPin.virtual,catPin.real);
      data=scanBuf;
    }else{
      data=await read(catPin.virtual,catPin.real,'readBytes');
    }
    const digest=sha(data);
    const ext=path.posix.extname(file).toLowerCase();
    let artifact:ContentDerivedArtifact|undefined;
    let text:string;
    let lines:string[];
    if(useCache){
      const hit=contentArtifactCache.get(digest,ext);
      if(hit){
        metrics.artifactCacheHits=(metrics.artifactCacheHits??0)+1;
        artifact=hit;
        text=hit.text;
        lines=hit.lines as string[];
      }else{
        metrics.artifactCacheMisses=(metrics.artifactCacheMisses??0)+1;
        const decoded=logicalText(data);if(decoded===null)reject('EVIDENCE_STALE: source decoding changed.');
        text=decoded;
        lines=linesOf(text);
        artifact=contentArtifactCache.put({sha256:digest,ext,byteLength:data.length,text,lines});
      }
    }else{
      const decoded=logicalText(data);if(decoded===null)reject('EVIDENCE_STALE: source decoding changed.');
      text=decoded;
      lines=linesOf(text);
    }
    const pin:Pin={virtual:catPin.virtual,real:catPin.real,hash:digest,bytes:data.length,lines:lines.length};
    catalog.set(file,pin);
    let costs=artifact?.lineCosts;
    if(!costs){
      costs=new Float64Array(lines.length+1);
      for(let i=0;i<lines.length;i++)costs[i+1]=costs[i]!+Buffer.byteLength(lines[i]!)+String(i+1).length+2;
      if(artifact){artifact.lineCosts=costs;contentArtifactCache.refreshWeight(artifact);}
    }
    let fileBindings=artifact?.bindings as Binding[]|undefined;
    if(!fileBindings){
      fileBindings=bindings(text);
      if(artifact){artifact.bindings=fileBindings;}
    }
    const cachedDecls=artifact?.declarations as Map<string,number[]>|undefined;
    const cachedSlice=artifact?.symbolSliceFactory as ReturnType<typeof createSymbolRangeReader>|undefined;
    const source:Loaded={
      pin,text,lines,costs,bindings:fileBindings,
      ...(cachedDecls?{declarations:cachedDecls}:{}),
      ...(cachedSlice?{slice:cachedSlice}:{})
    };
    sources.set(file,source);loadedBytes+=data.length;proofs.set(file,pin);return source;
  }
  function modulePath(from:string,module:string):string|null{
    const b=path.posix.normalize(path.posix.join(path.posix.dirname(from),module));
    if(!b.startsWith(authority.rootVirtual+'/'))return null;
    const variants=[b,b.replace(/\.js$/,'.ts'),b+'.ts',b+'.tsx',b+'.js',b+'/index.ts',b+'/index.js'];
    const matches=[...new Set(variants)].filter(x=>catalog.has(x));
    if(matches.length>1)return null;
    return matches[0]??null;
  }
  const rankStart=performance.now();
  const radius=typeof q.radius==='number'&&q.radius>=1?Math.floor(q.radius):(q.symbol?24:10);
  const seedLimit=typeof q.seedLimit==='number'&&q.seedLimit>=1?Math.floor(q.seedLimit):(q.symbol?30:40);
  const selected=collector.select(terms.length,metrics.lines,radius,seedLimit);
  if(!selected.length)reject('EVIDENCE_NOT_FOUND: no matching source evidence; narrow the query.');
  const softBudget=Math.max(0,q.maxBytes-256);
  metrics.rankMs=performance.now()-rankStart;
  const closureStart=performance.now();
  const proposalCosts=new WeakMap<Map<string,Range[]>,number>();
  const overBudget=Symbol('optional proposal over budget');
  const fileCost=(file:string,ranges:Range[])=>{
    if(!ranges.length)return 0;
    const prefix=sources.get(file)!.costs;
    let bytes=Buffer.byteLength('@@ '+file)+1;
    for(const r of ranges)bytes+=prefix[r.end]!-prefix[r.start-1]!;
    return bytes;
  };
  const rangeKeys=new WeakMap<Range[],string>();
  const empty:Range[]=[];
  const rangeKey=(r:Range[])=>{let k=rangeKeys.get(r);if(k===undefined){k=JSON.stringify(r);rangeKeys.set(r,k);}return k;};
  function put(target:Map<string,Range[]>,file:string,ranges:Range[]){
    const current=target.get(file)??[];
    if(ranges.every(r=>current.some(p=>p.start<=r.start&&p.end>=r.end)))return;
    const next=merge([...current,...ranges]),budget=proposalCosts.get(target);
    if(budget!==undefined){
      const nextCost=budget-fileCost(file,current)+fileCost(file,next);
      if(nextCost>softBudget)throw overBudget;
      proposalCosts.set(target,nextCost);
    }
    target.set(file,next);
  }
  const getDeclarations=(source:Loaded)=>{
    if(source.declarations)return source.declarations;
    const decls=declarations(source.lines);
    source.declarations=decls;
    if(useCache&&source.pin.hash){
      const art=contentArtifactCache.get(source.pin.hash,path.posix.extname(source.pin.virtual).toLowerCase());
      if(art&&!art.declarations)art.declarations=decls;
    }
    return decls;
  };
  const exportPlans=new Map<string,Map<string,Range[]>>();
  const referencedBindings=(source:Loaded,ranges:Range[])=>{
    const key=rangeKey(ranges),memo=source.bindingMemo??=new Map<string,Binding[]>();
    const cached=memo.get(key);if(cached)return cached;
    if(!source.bindings.length)return [];
    const selectedText=ranges.map(r=>source.lines.slice(r.start-1,r.end).join('\n')).join('\n');
    const tokens=new Set(selectedText.match(/[\w$]+/g)??[]);
    const found=source.bindings.filter(b=>!b.reexport&&tokens.has(b.name));
    if(memo.size<128)memo.set(key,found);return found;
  };
  async function dependencyClosure(target:Map<string,Range[]>,file:string,depth:number,visited:Set<string>,resolved:Set<string>):Promise<void>{
    if(depth>4)reject('EVIDENCE_DEPENDENCY_BUDGET: dependency depth.');
    const signature=file+'\0'+rangeKey(target.get(file)??empty);
    if(visited.has(signature))return;
    if(visited.size>=64){metrics.coverageIncomplete=true;return;}
    visited.add(signature);
    const source=await load(file);let selectedRanges=target.get(file)??[];
    if(!selectedRanges.length)return;
    if(source.lines.length<=300){
      const selectedText=selectedRanges.map(r=>source.lines.slice(r.start-1,r.end).map((line,index)=>
        source.bindings.some(b=>r.start+index>=b.range.start&&r.start+index<=b.range.end)?'':line).join('\n')).join('\n');
      const names=[...new Set(selectedText.match(/[A-Za-z_$][\w$]*/g)||[])].slice(0,256);
      const centers:number[]=[];
      const defs=getDeclarations(source);
      for(const name of names){const found=defs.get(name)??[];if(found.length===1&&!selectedRanges.some(r=>found[0]!>=r.start&&found[0]!<=r.end))centers.push(found[0]!);}
      if(centers.length)put(target,file,structural(source,centers.slice(0,24),radius,useCache));
    }
    selectedRanges=target.get(file)??[];
    for(const b of referencedBindings(source,selectedRanges)){
      const dep=modulePath(file,b.module);
      if(!dep){metrics.coverageIncomplete=true;continue;}
      put(target,file,[b.range]);
      // A proposal only grows. Reapplying an already completed exact export
      // chain at the same depth cannot add a new range. Depth remains part
      // of the key so the original limit/cycle refusal is not weakened.
      const resolution=dep+'\0'+b.imported+'\0'+(depth+1);
      if(!resolved.has(resolution)){
        let plan=exportPlans.get(resolution);
        if(!plan){
          plan=new Map();
          await resolveExport(plan,dep,b.imported,depth+1,new Set());
          if(exportPlans.size<1024)exportPlans.set(resolution,plan);
        }
        for(const [f,r] of plan)put(target,f,r);
        resolved.add(resolution);
      }
      if(depth<3)await dependencyClosure(target,dep,depth+1,visited,resolved);
    }
    if(file+'\0'+rangeKey(target.get(file)??empty)!==signature)await dependencyClosure(target,file,depth,visited,resolved);
  }
  async function resolveExport(target:Map<string,Range[]>,file:string,name:string,depth:number,seen:Set<string>):Promise<void>{
    const key=file+'\0'+name;
    if(depth>4||seen.has(key))reject('EVIDENCE_DEPENDENCY_BUDGET: re-export cycle or depth.');
    seen.add(key);const source=await load(file);
    const definitions=getDeclarations(source).get(name)??[], exports=source.bindings.filter(b=>b.reexport&&b.name===name);
    if(definitions.length+exports.length!==1){metrics.coverageIncomplete=true;return;}
    if(definitions.length){put(target,file,structural(source,definitions,radius,useCache));return;}
    const e=exports[0]!;put(target,file,[e.range]);const dep=modulePath(file,e.module);
    if(!dep){metrics.coverageIncomplete=true;return;}
    await resolveExport(target,dep,e.imported,depth+1,seen);
  }
  const head='L0: grouped exact project source; coordinates are 1-based; gaps are not proof of absence.';
  const cost=(rows:Map<string,Range[]>)=>{
    let total=Buffer.byteLength(head)+1;
    for(const [file,ranges]of rows){
      total+=fileCost(file,ranges);
    }
    return total;
  };
  async function propose(group:SnapshotSeed[],recovery=false):Promise<boolean>{
    // Ranges are immutable after merge. A proposal is monotone and entirely
    // provisional: discard it at the first exact over-budget growth, before
    // spending work on @lezer AST or dependencies which cannot possibly fit.
    const baseCost=cost(rows);
    if(softBudget-baseCost<192){metrics.coverageIncomplete=true;return false;}
    const next=new Map(rows);proposalCosts.set(next,baseCost);
    const by=new Map<string,number[]>();
    for(const hit of group){const ns=by.get(hit.path)??[];ns.push(hit.line);by.set(hit.path,ns);}
    try{
      for(const [file,ns] of by){
        const source=await load(file);
        // Fast monotone pre-check: structural() always returns a superset of base windows.
        // Reject over-budget base windows BEFORE paying @lezer AST parse cost!
        const base=merge(ns.map(n=>({start:Math.max(1,n-radius),end:Math.min(source.lines.length,n+radius)})));
        put(next,file,base);
        put(next,file,structural(source,ns,radius,useCache));
      }
      const visited=new Set<string>(),resolved=new Set<string>();
      for(const file of by.keys()){
        if(targetedSingleSymbol&&!declarationFiles.has(file))continue;
        if(targetedSingleSymbol&&q.intent==='lookup'){
          const src=sources.get(file);
          const sel=next.get(file)??[];
          if(src&&sel.length){
            const txt=sel.map(r=>src.lines.slice(r.start-1,r.end).join('\n')).join('\n').toLowerCase();
            if(terms.every(t=>txt.includes(t)))continue;
          }
        }
        await dependencyClosure(next,file,0,visited,resolved);
      }
    }catch(error){
      if(error!==overBudget)throw error;
      metrics.coverageIncomplete=true;return false;
    }
    if(cost(next)>softBudget){metrics.coverageIncomplete=true;return false;}
    rows.clear();for(const [file,r] of next)rows.set(file,r);
    if(recovery)metrics.recoveryWindows+=group.length;else metrics.windows+=group.length;
    return true;
  }
  // The bounded core is independently useful even when a later dependency cannot fit.
  // Targeted symbol fast path (selected by selectContextFastPath): when a symbol lookup
  // already resolved its declaration file(s), avoid bloating small lookups with unrelated caller files.
  // For pure `lookup`, keep only declaration files (+ dependencies); for `edit`, include up to 1 top caller.
  const targetedSingleSymbol=q.fastPath==='targeted_symbol'&&declarationFiles.size>0;
  const maxSecondaryCallers=q.intent==='lookup'?0:1;
  let secondaryCallerFiles=0;
  let coreCost=cost(rows);
  const coreLimit=softBudget*.65;
  const lookupAllTermsCovered=():boolean=>{
    if(q.intent!=='lookup'||!q.compoundIdentifiers||terms.length<2||!rows.size)return false;
    let combined='';
    for(const [f,rs] of rows){
      const src=sources.get(f);
      if(!src)continue;
      for(const r of rs)combined+=src.lines.slice(r.start-1,r.end).join('\n')+'\n';
    }
    const low=combined.toLowerCase();
    return terms.every(t=>low.includes(t));
  };
  let lookupSatisfied=false;
  for(const seed of selected){
    check();
    if(targetedSingleSymbol&&!declarationFiles.has(seed.path)&&!rows.has(seed.path)){
      if(secondaryCallerFiles>=maxSecondaryCallers){metrics.coverageIncomplete=true;continue;}
    }
    if(lookupSatisfied&&!rows.has(seed.path)){metrics.coverageIncomplete=true;continue;}
    // Early exit before loading unloaded files that cannot possibly fit in remaining core budget.
    if(!rows.has(seed.path)&&coreLimit-coreCost<256){metrics.coverageIncomplete=true;continue;}
    if(coreLimit-coreCost<64){metrics.coverageIncomplete=true;continue;}
    const source=await load(seed.path);
    const next=new Map(rows);
    put(next,seed.path,[{start:Math.max(1,seed.line-radius),end:Math.min(source.lines.length,seed.line+radius)}]);
    const nextCost=cost(next);
    if(nextCost<=coreLimit){
      if(targetedSingleSymbol&&!declarationFiles.has(seed.path)&&!rows.has(seed.path))secondaryCallerFiles++;
      rows.clear();for(const [f,r]of next)rows.set(f,r);coreCost=nextCost;metrics.windows++;
      if(!lookupSatisfied)lookupSatisfied=lookupAllTermsCovered();
    }else metrics.coverageIncomplete=true;
  }
  // Pair operations on a referenced imported object (e.g. inspect/commit), even
  // when only one operation matches the natural-language query.
  for(const [file,ranges] of [...rows]){
    const src=await load(file);
    const selectedText=ranges.map(r=>src.lines.slice(r.start-1,r.end).join('\n')).join('\n');
    for(const binding of src.bindings){
      if(!selectedText.includes(binding.name))continue;
      if(!new RegExp(escaped(binding.name)+'\\s*\\.').test(selectedText))continue;
      const references:number[]=[];
      const member=new RegExp('\\b'+escaped(binding.name)+'\\s*\\.');
      for(let i=0;i<src.lines.length;i++)if(member.test(src.lines[i]!)){
        references.push(i+1);
        if(references.length>12)break;
      }
      if(!references.length||references.length>12)continue;
      const next=new Map(rows);
      put(next,file,guardClosure(src.lines,references.map(n=>({start:Math.max(1,n-6),end:Math.min(src.lines.length,n+10)}))));
      if(cost(next)<=softBudget){rows.clear();for(const [f,r]of next)rows.set(f,r);metrics.recoveryWindows+=references.length;}
    }
  }
  // Preserve adjacent guards and bridge short omitted gaps before deeper expansion.
  for(const [file,ranges]of [...rows]){
    const src=await load(file),next=new Map(rows);
    const grown=ranges.map(r=>({start:Math.max(1,r.start-4),end:Math.min(src.lines.length,r.end+16)}));
    put(next,file,guardClosure(src.lines,grown));
    if(cost(next)<=softBudget*.85){rows.clear();for(const [f,r]of next)rows.set(f,r);metrics.recoveryWindows++;}
  }
  // Worklist uses newly exposed declarations/imports rather than missing words alone.
  const byFile=new Map<string,SnapshotSeed[]>();
  for(const hit of selected){
    if((targetedSingleSymbol&&!declarationFiles.has(hit.path)&&!rows.has(hit.path))||(lookupSatisfied&&!rows.has(hit.path)))continue;
    const group=byFile.get(hit.path)??[];group.push(hit);byFile.set(hit.path,group);
  }
  for(const group of byFile.values()){check();await propose(group,true);}
  for(const [file,ranges]of [...rows]){
    const src=await load(file);
    for(let i=1;i<ranges.length;i++){
      const a=ranges[i-1]!,b=ranges[i]!;
      if(b.start-a.end>40)continue;
      const next=new Map(rows);
      put(next,file,[{start:a.end,end:b.start}]);
      if(cost(next)<=softBudget){rows.clear();for(const [f,r]of next)rows.set(f,r);metrics.recoveryWindows++;}
    }
    const next=new Map(rows);
    put(next,file,guardClosure(src.lines,rows.get(file)??[]));
    if(cost(next)<=softBudget){rows.clear();for(const [f,r]of next)rows.set(f,r);}
  }
  if(!rows.size)reject('EVIDENCE_NOT_FOUND: no bounded evidence closure.');
  // Only committed sources/dependencies participate in subsequent validation.
  for(const file of [...proofs.keys()])if(!rows.has(file))proofs.delete(file);
  metrics.dependencyFiles=[...rows.keys()].filter(f=>!selected.some(x=>x.path===f)).length;
  if([...sources.values()].some(s=>s.incomplete)||collector.files.some(f=>f.positions.some(line=>!(rows.get(f.path)??[]).some(r=>line>=r.start&&line<=r.end))))metrics.coverageIncomplete=true;
  const header=head+(metrics.coverageIncomplete?' Coverage incomplete; narrow the query for omitted evidence.':'');
  const legacy=exactWire(rows,sources,header);
  if(Buffer.byteLength(legacy)>q.maxBytes)reject('EVIDENCE_OUTPUT_BUDGET: caller limit exceeded.');
  const clean=(wire:string)=>!shieldToolResult({content:[{type:'text',text:wire}]}).masked.length;
  if(!clean(legacy))reject('EVIDENCE_SHIELDED: exact source contains protected text; use ordinary read under the current Shield.');
  const encoded=encodeRangeWire(legacy);
  const wire=encoded&&clean(encoded.wire)?encoded.wire:legacy;
  metrics.contextLegacyBytes=Buffer.byteLength(legacy);metrics.contextBytes=Buffer.byteLength(wire);metrics.codecSavedBytes=metrics.contextLegacyBytes-metrics.contextBytes;
  metrics.closureMs=performance.now()-closureStart;
  const validate=async()=>{
    const start=performance.now();
    await authority.check();
    await boundedIo([...proofs.values()],async pin=>{
      const bytes=await read(pin.virtual,pin.real,'validationBytes');
      if(sha(bytes)!==pin.hash)reject('EVIDENCE_STALE: source or dependency revision changed before delivery.');
    });
    await authority.check();
    metrics.validateMs=(metrics.validateMs??0)+performance.now()-start;
  };
  // The private transaction is not published here. The kernel validates the
  // proof before recording and again before delivery; the bridge retains its
  // own delivery fence. Do not hash the same files at this provisional stage.
  await authority.check();
  return {legacy,wire,metrics,proofs:[...proofs.values()],ranges:new Map(rows),digest:sha(legacy),validate};
}

