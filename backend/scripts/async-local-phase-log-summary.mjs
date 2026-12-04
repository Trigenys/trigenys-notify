// Offline reader for the known local console format only; not a hosted qualification.
export function summarizeLocalPhaseLogs(log){
 if(typeof log!=='string'||log.length>10_000_000)throw Error('INVALID_LOCAL_LOG_INPUT');
 const phases=['claim','rearm','reconcile','execute','finish'];
 const keys=['calls','samples','invalidSamples','totalMs','maxMs'];
 const totals=Object.fromEntries(phases.map(p=>[p,{calls:0,samples:0,invalidSamples:0,totalMs:0,maxMs:0}]));
 let blocks=0,invalidBlocks=0,completeBlocks=0,buffer=null,depth=0,linesInBlock=0;
 const grammar=new RegExp('^\\s*\\{\\s*'+phases.map(p=>p+'\\s*:\\s*\\{\\s*'+keys.map(k=>k+'\\s*:\\s*(\\d{1,16})').join('\\s*,\\s*')+'\\s*,?\\s*\\}').join('\\s*,\\s*')+'\\s*,?\\s*\\}\\s*,?\\s*$');
 function finish(){
   const match=grammar.exec(buffer);
   buffer=null;depth=0;linesInBlock=0;
   if(!match){invalidBlocks++;return;}
   const records=phases.map((p,i)=>Object.fromEntries(keys.map((k,j)=>[k,Number(match[1+i*keys.length+j])])));
   if(records.some(x=>!keys.every(k=>Number.isSafeInteger(x[k]))||x.calls!==x.samples+x.invalidSamples||x.maxMs>x.totalMs||x.maxMs>900000||x.totalMs>x.samples*x.maxMs||(!x.samples&&(x.totalMs||x.maxMs)))){invalidBlocks++;return;}
   for(let i=0;i<phases.length;i++){
     const a=totals[phases[i]],x=records[i];
     for(const k of keys)if(k!=='maxMs'&&!Number.isSafeInteger(a[k]+x[k]))throw Error('LOCAL_LOG_AGGREGATE_OVERFLOW');
   }
   for(let i=0;i<phases.length;i++){const a=totals[phases[i]],x=records[i];for(const k of keys)a[k]=k==='maxMs'?Math.max(a[k],x[k]):a[k]+x[k];}
   completeBlocks++;
 }
 for(const raw of log.split(/\r?\n/)){
   const line=raw.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s/,'').trim();
   const marker=/^phaseTiming\s*:\s*(\{.*)$/.exec(line);
   if(marker){
     if(buffer!==null)invalidBlocks++;
     blocks++;buffer='';depth=0;linesInBlock=0;
   }
   if(buffer===null)continue;
   const part=marker?marker[1]:line;
   buffer+=part+'\n';linesInBlock++;
   depth+=(part.match(/\{/g)||[]).length-(part.match(/\}/g)||[]).length;
   if(depth===0){finish();continue;}
   if(depth<0||linesInBlock>64||buffer.length>8192){invalidBlocks++;buffer=null;depth=0;}
 }
 if(buffer!==null)invalidBlocks++;
 const samples=Object.values(totals).reduce((a,b)=>a+b.samples,0),invalidSamples=Object.values(totals).reduce((a,b)=>a+b.invalidSamples,0);
 if(!Number.isSafeInteger(samples)||!Number.isSafeInteger(invalidSamples))throw Error('LOCAL_LOG_AGGREGATE_OVERFLOW');
 return {scope:'LOCAL_CONSOLE_VISIBLE_ONLY',blocks,completeBlocks,invalidBlocks,samples,invalidSamples,phases:totals,
   coverage:blocks>0&&invalidBlocks===0&&invalidSamples===0&&phases.every(p=>totals[p].samples>0)?'ALL_PHASES_OBSERVED':'LIMITED_LOCAL_EVIDENCE'};
}
