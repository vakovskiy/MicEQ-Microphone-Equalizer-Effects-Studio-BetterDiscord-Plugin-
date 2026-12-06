// Read the legacy little-endian 64-bit FAISS IndexIVFFlat / L2 format.
// No native FAISS, pickle execution or arbitrary file access.
export function readIVF(buffer) {
  const b=new DataView(buffer);
  let p=0;
  const need=n=>{if(!Number.isSafeInteger(n)||n<0||p+n>b.byteLength)throw Error("Truncated or oversized FAISS index");};
  const u8=()=>{need(1);return b.getUint8(p++);};
  const u32=()=>{need(4);const x=b.getUint32(p,true);p+=4;return x;};
  const u64=()=>{need(8);const x=b.getBigUint64(p,true);p+=8;if(x>BigInt(Number.MAX_SAFE_INTEGER))throw Error("Invalid index size");return Number(x);};
  const tag=()=>String.fromCharCode(u8(),u8(),u8(),u8());
  const skip=n=>{need(n);p+=n;};
  const check=(v,m)=>{if(!v)throw Error(m);};
  const floats=n=>{need(n*4);const arr=new Float32Array(n);for(let i=0;i<n;i++){const x=b.getFloat32(p,true);p+=4;if(!Number.isFinite(x))throw Error("Invalid index vector");arr[i]=x;}return arr;};
  const header=()=>{const d=u32(),total=u64();skip(16);const trained=u8(),metric=u32();check(d===768&&trained===1&&metric===1,"Expected trained 768D L2 FAISS index");return total;};
  check(tag()==="IwFl","Only IndexIVFFlat .index files are supported");
  const total=header(),nlist=u64(),probe=u64();
  check(total>0&&total<=250000&&nlist>0&&nlist<=8192,"Empty or oversized FAISS index; use added_*.index");
  check(tag()==="IxF2","Expected FlatL2 quantizer");
  check(header()===nlist,"Invalid centroid count");
  check(u64()===nlist*768,"Invalid centroid shape");
  const centroids=floats(nlist*768);
  check(u8()===0&&u64()===0,"Unsupported FAISS direct map");
  check(tag()==="ilar"&&u64()===nlist&&u64()===768*4,"Unsupported inverted lists");
  const type=tag(),count=u64(),sizes=new Array(nlist).fill(0);
  if(type==="full"){check(count===nlist,"Invalid full list");for(let i=0;i<nlist;i++)sizes[i]=u64();}
  else if(type==="sprs"){check(count<=2*nlist&&count%2===0,"Invalid sparse list");for(let i=0;i<count;i+=2){const id=u64();check(id<nlist&&sizes[id]===0,"Invalid sparse id");sizes[id]=u64();}}
  else throw Error("Unsupported FAISS list format");
  check(sizes.reduce((a,c)=>a+c,0)===total,"Index vector count mismatch");
  const lists=sizes.map(n=>{const data=floats(n*768);skip(n*8);return data;});
  check(p===b.byteLength,"Unexpected trailing FAISS data");
  return {centroids,lists,total,probe:Math.min(4,Math.max(1,probe))};
}
function distance(a,ao,b,bo){let s=0;for(let i=0;i<768;i++){const v=a[ao+i]-b[bo+i];s+=v*v;}return s;}
function bestInsert(arr,x,k){let i=arr.length;while(i>0&&x.d<arr[i-1].d)i--;if(i<k){arr.splice(i,0,x);if(arr.length>k)arr.pop();}}
export function blendIndex(features,index,ratio) {
  if(!index||ratio<=0)return features;
  if(features.length%768)throw Error("Invalid feature shape");
  const out=new Float32Array(features.length);
  for(let o=0;o<features.length;o+=768){
    const clusters=[];
    for(let i=0;i<index.lists.length;i++)if(index.lists[i].length)bestInsert(clusters,{i,d:distance(features,o,index.centroids,i*768)},index.probe);
    const hits=[];
    for(const c of clusters){const data=index.lists[c.i];for(let j=0;j<data.length;j+=768)bestInsert(hits,{data,j,d:distance(features,o,data,j)},8);}
    let weight=0;
    for(const hit of hits){hit.w=1/Math.pow(Math.max(hit.d,1e-6),2);weight+=hit.w;}
    for(let d=0;d<768;d++){
      let v=0;for(const hit of hits)v+=hit.data[hit.j+d]*hit.w;
      out[o+d]=weight>0?features[o+d]*(1-ratio)+v/weight*ratio:features[o+d];
    }
  }
  return out;
}
