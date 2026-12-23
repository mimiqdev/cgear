'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

module.exports = async function preview(root, design) {
  const parts = [];
  const text = (x,y,s,body,color='#292927',weight=400) => parts.push(`<text x="${x}" y="${y}" fill="${color}" font-family="Inter, sans-serif" font-size="${s}" font-weight="${weight}">${body}</text>`);
  const rect = (x,y,w,h,c,rx=20) => parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${c}"/>`);
  const image = async (file,x,y,w,h,clip='') => {
    const buffer = await fs.readFile(path.join(root,file));
    const mime = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
    parts.push(`<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet"${clip ? ` clip-path="url(#${clip})"` : ''} href="data:${mime};base64,${buffer.toString('base64')}"/>`);
  };
  rect(0,0,1440,1040,'#F5F1E9',0);
  text(54,63,29,'c-gear','#292927',700);
  text(1050,61,13,'iOS / Web / SVG identity — v1.0','#746D63');
  rect(48,92,662,220,'#EDE7DD'); rect(730,92,662,220,'#1E1E1C');
  text(76,128,11,'BRAND / LIGHT SURFACE','#746D63',600);
  text(758,128,11,'BRAND / DARK SURFACE','#C5BCAE',600);
  await image('brand/c-gear-logo.svg',78,154,580,135);
  await image('brand/c-gear-logo-on-dark.svg',760,154,580,135);

  rect(48,332,662,344,'#FFFFFF'); rect(730,332,662,344,'#252623');
  text(76,372,11,'iOS / EXPORTED APPEARANCE ASSETS','#746D63',600);
  text(758,372,11,'WEB / BROWSER AND INSTALL ICONS','#C5BCAE',600);
  const xs=[90,296,502];
  const ap='ios/asset-catalog/Assets.xcassets/AppIcon.appiconset/';
  parts.push('<defs>'+xs.map((x,i)=>`<clipPath id="ios${i}"><rect x="${x}" y="408" width="144" height="144" rx="32"/></clipPath>`).join('')+'<clipPath id="pwa"><rect x="770" y="408" width="144" height="144" rx="32"/></clipPath><clipPath id="mask"><circle cx="1036" cy="480" r="72"/></clipPath></defs>');
  rect(xs[1],408,144,144,'#33342F',32);
  for (const [i,name] of ['Any','Dark','Tinted'].entries()) {
    await image(ap+`AppIcon-${name}.png`,xs[i],408,144,144,`ios${i}`);
    text(xs[i],580,13,name==='Any'?'Default / 1024 px':name==='Dark'?'Dark / alpha':'Tinted / grayscale','#6F695F');
  }
  text(76,635,12,'Static preview. iOS files keep square, unmasked corners.','#877E73');
  await image('web/public/pwa-192.png',770,408,144,144,'pwa');
  await image('web/public/pwa-maskable-512.png',964,408,144,144,'mask');
  text(770,580,13,'PWA / standard','#C5BCAE'); text(964,580,13,'Maskable / circle','#C5BCAE');
  await image('web/public/favicon-16.png',1150,455,16,16);
  await image('web/public/favicon-32.png',1183,447,32,32);
  await image('web/public/favicon-48.png',1232,439,48,48);
  text(1150,580,13,'Favicon / 16, 32, 48','#C5BCAE');
  text(758,635,12,'Maskable artwork fits inside the safe circle.','#C5BCAE');

  rect(48,696,662,240,'#EDE7DD'); rect(730,696,662,240,'#EDE7DD');
  text(76,736,11,'SYMBOLS / VECTOR SCALE','#746D63',600);
  for(const [x,s] of [[90,24],[164,48],[270,80]]) {
    await image('brand/c-gear-symbol.svg',x,850-s,s,s);
    text(x,882,12,s+' px','#746D63');
  }
  await image('brand/c-gear-symbol-mono.svg',438,770,80,80);text(438,882,12,'Monochrome','#746D63');
  text(758,736,11,'PALETTE / SOLID COLORS','#746D63',600);
  for(const [i,k] of ['coral','amber','porcelain','background'].entries()) {
    const x=762+i*151, c=design.palette[k];
    rect(x,774,108,54,c,11);text(x,855,12,c,'#746D63');
  }
  text(758,901,12,'SVG paths. Outlined wordmark. No embedded images or fonts.','#746D63');
  text(54,994,13,'Three communication modules. One shared vector master.','#746D63');
  text(864,994,12,'Native Liquid Glass is previewed in Icon Composer / iOS.','#746D63');
  const result=`<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1040" viewBox="0 0 1440 1040">${parts.join('')}</svg>`;
  await fs.writeFile(path.join(root,'preview/c-gear-overview.svg'),result);
  await sharp(Buffer.from(result)).withIccProfile('srgb').png().toFile(path.join(root,'preview/c-gear-overview.png'));
};
