#!/usr/bin/env node
'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const sharp=require('sharp');
const root=path.resolve(__dirname,'..');
const results=[];
async function read(file){return JSON.parse(await fs.readFile(path.join(root,file),'utf8'));}
async function dimensions(file,w,h){const m=await sharp(path.join(root,file)).metadata();assert.equal(m.width,w,file);assert.equal(m.height,h,file);return m;}
async function main(){
  for(const folder of ['ios/asset-catalog/Assets.xcassets/AppIcon.appiconset','ios/legacy-all-sizes/Assets.xcassets/AppIcon.appiconset']){
    const contents=await read(folder+'/Contents.json');
    const slots=new Set();
    for(const entry of contents.images){
      const appearance=entry.appearances?.[0]?.value||'any';
      const key=[entry.idiom,entry.platform,entry.size,entry.scale,appearance].join('|');
      assert(!slots.has(key),'Duplicate app icon slot '+key);slots.add(key);
      assert(['any','dark','tinted'].includes(appearance),'Unsupported appearance');
      const [w,h]=entry.size.split('x').map(Number);const scale=parseFloat(entry.scale||'1');
      const m=await dimensions(folder+'/'+entry.filename,w*scale,h*scale);
      if(appearance==='any')assert.equal(m.hasAlpha,false,'Default icons must be opaque');
      if(appearance==='dark'){
        assert.equal(m.hasAlpha,true,'Dark must contain a foreground alpha layer');
        const {data,info}=await sharp(path.join(root,folder,entry.filename)).ensureAlpha().raw().toBuffer({resolveWithObject:true});
        let zero=0,opaque=0;
        for(let i=3;i<data.length;i+=info.channels){zero+=data[i]===0;opaque+=data[i]===255;}
        assert(zero>0&&opaque>0,'Dark layer needs transparent holes and solid foreground');
      }
      if(appearance==='tinted'){
        const {data,info}=await sharp(path.join(root,folder,entry.filename)).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
        for(let i=0;i<data.length;i+=info.channels)assert(data[i]===data[i+1]&&data[i]===data[i+2],'Tinted must be grayscale');
      }
    }
    results.push({check:folder,result:'pass',entries:contents.images.length});
  }
  const icon=await read('ios/icon-composer/Cgear.icon/icon.json');
  assert(icon.groups.length<=4);
  let layerCount=0;
  for(const group of icon.groups)for(const layer of group.layers){
    assert(!layer['image-name'].includes('/'));
    const file='ios/icon-composer/Cgear.icon/Assets/'+layer['image-name'];
    const data=await fs.readFile(path.join(root,file),'utf8');
    assert(data.includes('viewBox="0 0 1024 1024"'),file);
    const raster=await sharp(Buffer.from(data)).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    assert.equal(raster.info.channels,4);
    assert(raster.data[3]===0,file+' corner must be transparent');layerCount++;
  }
  results.push({check:'Icon Composer JSON and layer references',result:'pass',layers:layerCount,nativeCompilation:'not run'});
  for(const filename of await fs.readdir(path.join(root,'brand'))){
    if(!filename.endsWith('.svg'))continue;
    const contents=await fs.readFile(path.join(root,'brand',filename),'utf8');
    assert(!/<(?:image|text|script|foreignObject)\b/.test(contents),filename+' must contain only vector shapes');
    assert(!/\b(?:href|xlink:href)=/.test(contents),filename+' must be self contained');
    const m=await sharp(Buffer.from(contents)).metadata();assert(m.width>0&&m.height>0);
  }
  results.push({check:'Brand SVGs: self-contained paths, no text or embedded raster',result:'pass'});
  const manifest=await read('web/public/site.webmanifest');
  for(const entry of manifest.icons){
    const [w,h]=entry.sizes.split('x').map(Number);
    const m=await dimensions('web/public/'+entry.src,w,h);assert.equal(m.hasAlpha,false);
    assert(['any','maskable'].includes(entry.purpose));
  }
  await dimensions('web/public/apple-touch-icon.png',180,180);
  const ico=await fs.readFile(path.join(root,'web/public/favicon.ico'));
  assert.equal(ico.readUInt16LE(2),1);assert.equal(ico.readUInt16LE(4),3);
  const frameSizes=[];
  for(let i=0;i<3;i++){
    const pos=6+16*i,w=ico[pos]||256,h=ico[pos+1]||256;
    const length=ico.readUInt32LE(pos+8),offset=ico.readUInt32LE(pos+12);
    assert(offset+length<=ico.length);
    const m=await sharp(ico.subarray(offset,offset+length)).metadata();assert.equal(m.width,w);assert.equal(m.height,h);frameSizes.push(w);
  }
  assert.deepEqual(frameSizes,[16,32,48]);results.push({check:'Web manifest references, sizes, alpha, ICO frames',result:'pass',icoFrames:frameSizes});
  const {data,info}=await sharp(path.join(root,'web/public/pwa-maskable-512.png')).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const design=await read('source/design.json');
  const bg=design.palette.background.slice(1).match(/../g).map(v=>parseInt(v,16));
  let maxRadius=0,foregroundPixels=0;
  for(let y=0;y<info.height;y++)for(let x=0;x<info.width;x++){
    const p=(y*info.width+x)*info.channels;
    const diff=Math.max(...bg.map((v,c)=>Math.abs(data[p+c]-v)));
    if(diff>12){foregroundPixels++;maxRadius=Math.max(maxRadius,Math.hypot(x+0.5-256,y+0.5-256));}
  }
  assert(foregroundPixels>0);assert(maxRadius<512*.4,'Maskable artwork outside safe circle');
  results.push({check:'Maskable foreground safe circle',result:'pass',radiusPixels:Number(maxRadius.toFixed(3)),safeRadiusPixels:204.8});
  const report={generatedAt:new Date().toISOString(),checks:results,limitations:['No macOS Icon Composer, Xcode actool compilation, or physical iOS device preview was run.','The overview is a static export preview, not a native Liquid Glass rendering.']};
  await fs.mkdir(path.join(root,'verification'),{recursive:true});
  await fs.writeFile(path.join(root,'verification/report.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
