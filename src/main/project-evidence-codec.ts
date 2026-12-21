/** M8b counted-line representation. Applies only to a complete grouped legacy wire. */
import { createHash } from 'node:crypto';
export const RANGE_LEGEND='@range-v2: @ a-b = next b-a+1 literal lines (including blanks), numbered a..b; otherwise n<TAB>text.';
const bytes=(s:string)=>Buffer.byteLength(s);
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function invalid():never{throw new Error('INVALID_RANGE_WIRE');}
function positive(s:string):number{const n=Number(s);if(!Number.isSafeInteger(n)||n<1||String(n)!==s)invalid();return n;}
function linesOf(wire:string):string[]{if(!wire.endsWith('\n'))invalid();const a=wire.split('\n');a.pop();if(!a[0]?.startsWith('L0: '))invalid();return a;}
export function restoreRangeWire(wire:string):string {
  const lines=linesOf(wire);if(lines[1]!==RANGE_LEGEND)return wire;
  const out=[lines[0]!],files=new Set<string>();let rel:string|null=null,last=0;
  for(let i=2;i<lines.length;i++){
    const s=lines[i]!;
    if(s.startsWith('@@ ')){
      if(rel&&last===0)invalid();rel=s.slice(3);if(!rel||files.has(rel))invalid();files.add(rel);last=0;out.push(s);continue;
    }
    if(!rel)invalid();
    if(s.startsWith('@ ')){
      const m=/^@ ([1-9]\d*)-([1-9]\d*)$/.exec(s);if(!m)invalid();
      const start=positive(m[1]!),end=positive(m[2]!),count=end-start+1;
      if(start<=last||count<2||!Number.isSafeInteger(count)||count>lines.length-i-1)invalid();
      for(let k=0;k<count;k++)out.push(String(start+k)+'\t'+lines[++i]!);
      last=end;continue;
    }
    const tab=s.indexOf('\t');if(tab<1)invalid();const n=positive(s.slice(0,tab));if(n<=last)invalid();last=n;out.push(s);
  }
  if(!rel||last===0)invalid();
  const legacy=out.join('\n')+'\n';if(bytes(legacy)<=bytes(wire))invalid();return legacy;
}
export function encodeRangeWire(legacy:string) {
  const lines=linesOf(legacy),out=[lines[0]!,RANGE_LEGEND],files=new Set<string>();
  let rel:string|null=null,last=0,first=0,runStart=0,runEnd=0,runPrefix=0,rows=0,removedPrefixBytes=0,runHeaderBytes=0,runs=0,encodedRows=0;
  function flush(){
    if(!first)return;
    const count=runEnd-runStart+1,head='@ '+first+'-'+last,headerBytes=bytes(head+'\n');
    if(count>1&&headerBytes<runPrefix){
      out.push(head);for(let j=runStart;j<=runEnd;j++)out.push(lines[j]!.slice(lines[j]!.indexOf('\t')+1));
      removedPrefixBytes+=runPrefix;runHeaderBytes+=headerBytes;runs++;encodedRows+=count;
    }else for(let j=runStart;j<=runEnd;j++)out.push(lines[j]!);
    first=0;runPrefix=0;
  }
  for(let i=1;i<lines.length;i++){
    const s=lines[i]!;
    if(s.startsWith('@@ ')){
      flush();if(rel&&last===0)invalid();rel=s.slice(3);if(!rel||files.has(rel))invalid();files.add(rel);last=0;out.push(s);continue;
    }
    const tab=s.indexOf('\t');if(!rel||tab<1)invalid();const n=positive(s.slice(0,tab));if(n<=last)invalid();
    if(first&&n!==last+1)flush();
    if(!first){first=n;runStart=i;}last=n;runEnd=i;runPrefix+=tab+1;rows++;
  }
  flush();if(!rel||!last||!rows)invalid();
  const legendBytes=bytes(RANGE_LEGEND+'\n'),savedBytes=removedPrefixBytes-runHeaderBytes-legendBytes;
  if(savedBytes<=0)return null;
  const wire=out.join('\n')+'\n',legacyBytes=bytes(legacy),encodedBytes=bytes(wire);
  if(legacyBytes-encodedBytes!==savedBytes||restoreRangeWire(wire)!==legacy)invalid();
  return {wire,proof:{legacyHash:sha(legacy),legacyBytes,encodedHash:sha(wire),encodedBytes,savedBytes,removedPrefixBytes,runHeaderBytes,legendBytes,rows,runs,encodedRows}};
}

