const cp=require('child_process'),path=require('path');
const env={...process.env,PATH:`C://msys64//ucrt64//bin;${process.env.PATH}`};
const base=path.join(__dirname,'array__O3n.exe'), lto=path.join(__dirname,'array__O3n_lto.exe');
const run=e=>{const t=process.hrtime.bigint();const r=cp.spawnSync(e,[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:'80000000',BENCH_REPS:'1'},encoding:'utf8'});if(r.status!==0)throw new Error('exit '+r.status);return Number(process.hrtime.bigint()-t)/1e6;};
for(const e of [base,lto]) run(e);
const rs=[];
for(let i=0;i<7;i++){const a=run(base),b=run(lto);rs.push(b/a);console.log(`  round ${i+1}: base ${a.toFixed(1)}ms  lto ${b.toFixed(1)}ms  ratio ${(b/a).toFixed(3)}`);}
rs.sort((x,y)=>x-y);console.log(`\nmedian ratio lto/base = ${rs[3].toFixed(3)}x   (7 rounds)`);
