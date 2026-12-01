const cp=require('child_process'),path=require('path');
const env={...process.env};
function run(exe,t){const t0=process.hrtime.bigint();const r=cp.spawnSync(exe,[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:t.n,BENCH_REPS:'1'},encoding:'utf8'});if(r.status!==0)throw new Error(exe+' exit '+r.status);return {ms:Number(process.hrtime.bigint()-t0)/1e6,out:String(r.stdout).trim()};}
function med(x){const s=[...x].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
const A={name:'旧(生产 flag -O3 -march=native)',p:path.join(__dirname,'nested__arch_native.exe')};
const B={name:'新(本次改动 v4+lto)',p:path.join(__dirname,'nested_auto.exe')};
const t={n:'25000'};
console.log('输出:', run(A.p,t).out, '/', run(B.p,t).out);
const rs=[],as=[],bs=[];
for(let i=0;i<7;i++){const x=run(A.p,t),y=run(B.p,t);as.push(x.ms);bs.push(y.ms);rs.push(y.ms/x.ms);}
console.log(`旧 ${med(as).toFixed(1)}ms   新 ${med(bs).toFixed(1)}ms   比值 ${med(rs).toFixed(3)}x`);
