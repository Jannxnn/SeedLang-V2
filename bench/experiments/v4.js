const cp=require('child_process'),path=require('path');
const env={...process.env,PATH:`C://msys64//ucrt64//bin;${process.env.PATH}`};
function run(exe,t){const t0=process.hrtime.bigint();const r=cp.spawnSync(exe,[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:t.n,BENCH_REPS:'1'},encoding:'utf8'});if(r.status!==0)throw new Error('exit '+r.status);return Number(process.hrtime.bigint()-t0)/1e6;}
function med(x){const s=[...x].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
for(const t of [{name:'loop',n:'1000000000'},{name:'nested',n:'25000'}]){
  const a=path.join(__dirname,t.name+'__arch_native.exe'), b=path.join(__dirname,t.name+'__arch_v4.exe');
  run(a,t);run(b,t);
  const rs=[],as=[],bs=[];
  for(let i=0;i<7;i++){const x=run(a,t),y=run(b,t);as.push(x);bs.push(y);rs.push(y/x);}
  console.log(`${t.name}: native med ${med(as).toFixed(1)}ms  v4 med ${med(bs).toFixed(1)}ms  ratio v4/native = ${med(rs).toFixed(3)}x  [${Math.min(...rs).toFixed(2)}-${Math.max(...rs).toFixed(2)}]`);
}
