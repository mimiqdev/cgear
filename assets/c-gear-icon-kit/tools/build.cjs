#!/usr/bin/env node
'use strict';

// Technical export of the approved vector master. No network calls.
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');
const attr = s => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const n = x => Number(x.toFixed(4));

async function put(name, data) {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), {recursive: true});
  await fs.writeFile(file, data);
}
async function json(name, value) { await put(name, JSON.stringify(value, null, 2) + '\n'); }

function polygon(cx, cy, radius, trim) {
  const pts = Array.from({length: 6}, (_, i) => {
    const a = (-90 + i * 60) * Math.PI / 180;
    return [cx + radius * Math.cos(a), cy + radius * Math.sin(a)];
  });
  const near = (from, to) => {
    const f = trim / Math.hypot(to[0] - from[0], to[1] - from[1]);
    return [from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f];
  };
  let d = '';
  pts.forEach((v, i) => {
    const a = near(v, pts[(i + 5) % 6]);
    const b = near(v, pts[(i + 1) % 6]);
    d += `${i ? 'L' : 'M'}${n(a[0])} ${n(a[1])} Q${n(v[0])} ${n(v[1])} ${n(b[0])} ${n(b[1])} `;
  });
  return d + 'Z';
}

function svg(body, title = 'c-gear', width = 1024, height = width, viewBox = `0 0 ${width} ${height}`) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}" role="img" aria-label="${attr(title)}"><title>${attr(title)}</title>${body}</svg>\n`;
}

function srgb(hex) {
  const channels = hex.slice(1).match(/../g).map(v => (parseInt(v, 16) / 255).toFixed(5));
  return `srgb:${channels.join(',')},1.00000`;
}

async function png(source, name, size, alpha = false, gray = false) {
  // Render at 4x for stable antialiasing of even the 16px favicon.
  let p = sharp(Buffer.from(source), {density: 288}).resize(size, size, {kernel: 'lanczos3'});
  if (!alpha) p = p.flatten({background: '#1E1E1C'}).removeAlpha();
  if (gray) p = p.grayscale().toColourspace('srgb');
  p = p.withIccProfile('srgb');
  const bytes = await p.png({compressionLevel: 9, palette: false}).toBuffer();
  await put(name, bytes);
  return bytes;
}

function ico(frames) {
  // ICO container with PNG frames, supported by modern Windows and browsers.
  const h = Buffer.alloc(6 + 16 * frames.length);
  h.writeUInt16LE(1, 2);
  h.writeUInt16LE(frames.length, 4);
  let offset = h.length;
  frames.forEach(({size, bytes}, i) => {
    const p = 6 + i * 16;
    h[p] = size === 256 ? 0 : size;
    h[p + 1] = size === 256 ? 0 : size;
    h.writeUInt16LE(1, p + 4);
    h.writeUInt16LE(32, p + 6);
    h.writeUInt32LE(bytes.length, p + 8);
    h.writeUInt32LE(offset, p + 12);
    offset += bytes.length;
  });
  return Buffer.concat([h, ...frames.map(f => f.bytes)]);
}

async function main() {
  const design = JSON.parse(await fs.readFile(path.join(root, 'source/design.json'), 'utf8'));
  const word = JSON.parse(await fs.readFile(path.join(root, 'source/wordmark-paths.json'), 'utf8'));
  const pal = design.palette, hex = design.hexagon;
  const modulePaths = design.modules.map(m => ({...m, d:
    polygon(...m.center, hex.outerRadius, hex.outerCornerTrim) + ' ' +
    polygon(...m.center, hex.innerRadius, hex.innerCornerTrim)
  }));
  const mark = (mode = 'color', scale = 1) => {
    let body = modulePaths.map(m => {
      const fill = mode === 'mono' ? 'currentColor' :
        mode === 'white' ? '#FFFFFF' :
        mode === 'tinted' ? '#EBEBEB' :
        mode === 'light' && m.id === 'porcelain' ? pal.ink : pal[m.id];
      return `<path id="${m.id}" fill="${fill}" fill-rule="evenodd" d="${m.d}"/>`;
    }).join('');
    if (scale !== 1) body = `<g transform="translate(512 512) scale(${scale}) translate(-512 -512)">${body}</g>`;
    return body;
  };
  const background = (color = pal.background, radius = 0) => `<rect width="1024" height="1024" rx="${radius}" fill="${color}"/>`;
  const anySvg = svg(background() + mark());
  const darkSvg = svg(mark());
  const tintedSvg = svg(background('#000000') + mark('tinted'));
  const webSvg = svg(background(pal.background, 196) + mark());
  const maskableSvg = svg(background() + mark('color', design.maskableScale));
  await put('source/c-gear-master.svg', svg(`<g id="background">${background()}</g><g id="modules">${mark()}</g>`));
  await put('source/c-gear-foreground.svg', darkSvg);
  await put('source/c-gear-maskable.svg', maskableSvg);
  await json('source/vector-paths.json', {viewBox: '0 0 1024 1024', modules: modulePaths});

  // Brand files use a tighter box than the app icon, and contain no raster or fonts.
  const symbolBox = '128 136 768 768';
  await put('brand/c-gear-symbol.svg', svg(mark('light'), 'c-gear symbol for light backgrounds', 768, 768, symbolBox));
  await put('brand/c-gear-symbol-on-dark.svg', svg(mark(), 'c-gear symbol for dark backgrounds', 768, 768, symbolBox));
  await put('brand/c-gear-symbol-on-light.svg', svg(mark('light'), 'c-gear symbol for light backgrounds', 768, 768, symbolBox));
  await put('brand/c-gear-symbol-mono.svg', svg(mark('mono'), 'c-gear monochrome symbol', 768, 768, symbolBox));
  await put('brand/c-gear-symbol-white.svg', svg(mark('white'), 'c-gear white symbol', 768, 768, symbolBox));

  const wordScale = 190 / word.bounds.height;
  const logoWidth = Math.ceil(424 + word.bounds.width * wordScale + 24);
  function lockup(mode) {
    const textColor = mode === 'light' ? pal.ink : mode === 'mono' ? 'currentColor' : pal.porcelain;
    const symbolMode = mode === 'light' ? 'light' : mode === 'mono' ? 'mono' : 'color';
    const baseline = 132 + word.bounds.yMax * wordScale;
    return svg(
      `<g transform="translate(-40 -8) scale(0.421875)">${mark(symbolMode)}</g>` +
      `<g fill="${textColor}" transform="translate(${n(424 - word.bounds.xMin * wordScale)} ${n(baseline)}) scale(${n(wordScale)} ${n(-wordScale)})"><path d="${word.path}"/></g>`,
      'c-gear', logoWidth, 432);
  }
  await put('brand/c-gear-logo.svg', lockup('light'));
  await put('brand/c-gear-logo-on-dark.svg', lockup('dark'));
  await put('brand/c-gear-logo-mono.svg', lockup('mono'));
  await put('brand/c-gear-wordmark.svg', svg(`<g fill="currentColor" transform="translate(${-word.bounds.xMin} ${word.bounds.yMax}) scale(1 -1)"><path d="${word.path}"/></g>`, 'c-gear wordmark', word.bounds.width, word.bounds.height));

  // Modern asset catalog, one 1024px image for each supported appearance slot.
  const cat = 'ios/asset-catalog/Assets.xcassets';
  const app = cat + '/AppIcon.appiconset';
  const info = {author: 'xcode', version: 1};
  await json(cat + '/Contents.json', {info});
  const images = [];
  for (const [name, source, appearance, alpha, gray] of [
    ['AppIcon-Any.png', anySvg, null, false, false],
    ['AppIcon-Dark.png', darkSvg, 'dark', true, false],
    ['AppIcon-Tinted.png', tintedSvg, 'tinted', false, true]
  ]) {
    await png(source, app + '/' + name, 1024, alpha, gray);
    const entry = {filename: name, idiom: 'universal', platform: 'ios', size: '1024x1024'};
    if (appearance) entry.appearances = [{appearance: 'luminosity', value: appearance}];
    images.push(entry);
  }
  await json(app + '/Contents.json', {images, info});
  await fs.copyFile(path.join(root, app, 'AppIcon-Any.png'), path.join(root, 'ios/AppStore-1024.png'));

  // All Sizes catalog is an alternative, not an additional AppIcon to import.
  const legacy = 'ios/legacy-all-sizes/Assets.xcassets';
  await json(legacy + '/Contents.json', {info});
  const entries = [];
  const rendered = new Set();
  for (const [idiom, specs] of [
    ['iphone', [[20,[2,3]], [29,[2,3]], [40,[2,3]], [60,[2,3]]]],
    ['ipad', [[20,[1,2]], [29,[1,2]], [40,[1,2]], [76,[1,2]], [83.5,[2]]]],
    ['ios-marketing', [[1024,[1]]]]
  ]) {
    for (const [pt, scales] of specs) for (const scale of scales) {
      const size = pt * scale;
      const filename = `AppIcon-${size}.png`;
      entries.push({filename, idiom, size: `${pt}x${pt}`, scale: `${scale}x`});
      if (!rendered.has(size)) {
        await png(anySvg, `${legacy}/AppIcon.appiconset/${filename}`, size);
        rendered.add(size);
      }
    }
  }
  await json(legacy + '/AppIcon.appiconset/Contents.json', {images: entries, info});

  // Icon Composer source. Structure checked against Apple's own sample projects.
  const iconPath = 'ios/icon-composer/Cgear.icon';
  for (const m of modulePaths) {
    const layer = svg(`<path fill="${pal[m.id]}" fill-rule="evenodd" d="${m.d}"/>`, m.name);
    await put(`${iconPath}/Assets/${m.file}`, layer);
    await put(`ios/layers/${m.file}`, layer);
  }
  const fills = [{value: 'automatic'}, {appearance: 'tinted', value: {solid: srgb('#EBEBEB')}}];
  const layer = m => ({'image-name': m.file, name: m.name, glass: true, 'fill-specializations': fills});
  await json(iconPath + '/icon.json', {
    fill: {solid: srgb(pal.background)},
    'fill-specializations': [{appearance: 'dark', value: {solid: srgb(pal.background)}}],
    groups: [{name: 'Communication modules', layers: modulePaths.map(layer), lighting: 'individual',
      shadow: {kind: 'neutral', opacity: 0.15}, specular: true,
      translucency: {enabled: false, value: 0.5}}],
    'supported-platforms': {squares: 'shared'}
  });

  // Web favicon, Apple touch icon, and two distinct PWA purposes.
  await put('web/public/favicon.svg', webSvg);
  const icoFrames = [];
  for (const size of [16, 32, 48]) icoFrames.push({size,
    bytes: await png(webSvg, `web/public/favicon-${size}.png`, size, true)});
  await put('web/public/favicon.ico', ico(icoFrames));
  await png(anySvg, 'web/public/apple-touch-icon.png', 180);
  for (const size of [192, 512]) {
    await png(anySvg, `web/public/pwa-${size}.png`, size);
    await png(maskableSvg, `web/public/pwa-maskable-${size}.png`, size);
  }
  await json('web/public/site.webmanifest', {
    id: './', name: 'c-gear', short_name: 'c-gear', start_url: './', scope: './',
    display: 'standalone', background_color: pal.background, theme_color: pal.background,
    icons: [
      ...[192, 512].map(size => ({src: `./pwa-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any'})),
      ...[192, 512].map(size => ({src: `./pwa-maskable-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'maskable'}))
    ]
  });
  await put('web/head-snippet.html', `<!-- Default assumes icons are served from the site root; adjust the prefix for a subpath deployment. -->\n<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">\n<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">\n<link rel="manifest" href="/site.webmanifest">\n<meta name="theme-color" content="${pal.background}">\n`);
  await put('brand/colors.css', `:root {\n${Object.entries(pal).map(([k,v]) => `  --c-gear-${k}: ${v};`).join('\n')}\n}\n`);

  await png(anySvg, 'preview/c-gear-app-icon.png', 1024);
  const preview = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>c-gear — icon kit</title><style>
  *{box-sizing:border-box}body{margin:0;background:#F5F1E9;color:#292927;font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.page{max-width:1280px;margin:auto;padding:46px 48px}header{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:28px}h1{font-size:27px;letter-spacing:-1px;margin:0}header span{font-size:12px;color:#6f6b63}.row{display:grid;grid-template-columns:1fr 1fr;gap:18px}.panel{border:1px solid #ded8ce;border-radius:20px;padding:28px}.dark{background:#1E1E1C;border-color:#1E1E1C;color:#E9E1D2}.logo{width:91%;height:138px;object-fit:contain}h2{font-size:12px;letter-spacing:.12em;text-transform:uppercase;margin:0 0 22px;font-weight:600;opacity:.65}.icons{display:flex;gap:34px;align-items:flex-end}.icon{width:112px;height:112px;border-radius:25px;display:block}.stage{background:#272827;border-radius:25px;width:112px;height:112px}.cell{font-size:11px;color:#7b756c;margin-top:12px}.dark .cell{color:#b5ac9b}.section{margin-top:18px}.small{display:flex;gap:28px;align-items:center;min-height:66px}.small img{image-rendering:auto;display:block}.sizes{display:flex;gap:22px;align-items:flex-end}.sizes div{text-align:center}.swatches{display:flex;gap:14px}.swatches i{width:24px;height:24px;border-radius:50%;display:inline-block;vertical-align:middle;margin-right:8px}.swatches span{font-size:11px}.note{font-size:12px;color:#777169;margin:22px 0 0}.pwa{border-radius:50%;width:112px;height:112px}.footer{margin-top:28px;display:flex;gap:24px;justify-content:space-between;font-size:12px;color:#6f6b63}@media(max-width:800px){.page{padding:24px}.row{grid-template-columns:1fr}.icons{gap:18px}.icon,.stage,.pwa{width:84px;height:84px}.swatches{flex-wrap:wrap}}
  </style><main class="page"><header><h1>c-gear</h1><span>iOS · Web · Vector identity / v1.0</span></header><div class="row"><section class="panel"><h2>Brand / light surface</h2><img class="logo" src="../brand/c-gear-logo.svg" alt="c-gear logo on light background"></section><section class="panel dark"><h2>Brand / dark surface</h2><img class="logo" src="../brand/c-gear-logo-on-dark.svg" alt="c-gear logo on dark background"></section></div><div class="row section"><section class="panel"><h2>iOS / exported assets</h2><div class="icons"><div><img class="icon" src="../ios/asset-catalog/Assets.xcassets/AppIcon.appiconset/AppIcon-Any.png" alt="Default"><div class="cell">Default · 1024 px</div></div><div><div class="stage"><img class="icon" src="../ios/asset-catalog/Assets.xcassets/AppIcon.appiconset/AppIcon-Dark.png" alt="Dark foreground"></div><div class="cell">Dark · alpha layer</div></div><div><img class="icon" src="../ios/asset-catalog/Assets.xcassets/AppIcon.appiconset/AppIcon-Tinted.png" alt="Tinted grayscale source"><div class="cell">Tinted · grayscale</div></div></div><p class="note">静态素材预览；圆角仅用于此页面展示，未烘焙进 iOS 文件。</p></section><section class="panel dark"><h2>Web / browser and install icons</h2><div class="icons"><div><img class="icon" src="../web/public/pwa-192.png" alt="PWA standard"><div class="cell">PWA · standard</div></div><div><img class="pwa" src="../web/public/pwa-maskable-512.png" alt="PWA circular mask preview"><div class="cell">Maskable · circle</div></div><div><div class="small"><img width="16" height="16" src="../web/public/favicon-16.png" alt="16px favicon"><img width="32" height="32" src="../web/public/favicon-32.png" alt="32px favicon"><img width="48" height="48" src="../web/public/favicon-48.png" alt="48px favicon"></div><div class="cell">Favicon · 16 / 32 / 48</div></div></div><p class="note" style="color:#b5ac9b">Maskable 版为独立构图，前景缩放到普通图标的 84%。</p></section></div><div class="row section"><section class="panel"><h2>Symbols / vector scale</h2><div class="sizes">${[24,48,80].map(s=>`<div><img width="${s}" height="${s}" src="../brand/c-gear-symbol-on-light.svg" alt="${s}px symbol"><div class="cell">${s} px</div></div>`).join('')}<div style="margin-left:28px"><img width="80" height="80" src="../brand/c-gear-symbol-mono.svg" alt="Monochrome symbol"><div class="cell">Mono</div></div></div></section><section class="panel"><h2>Palette / solid colors</h2><div class="swatches">${['coral','amber','porcelain','background'].map(k=>`<span><i style="background:${pal[k]}"></i>${pal[k]}</span>`).join('')}</div><p class="note">SVG 为路径；无嵌入位图、无字体依赖、无渐变。</p></section></div><div class="footer"><span>3 modules. One shared vector master.</span><span>Icon Composer 的动态光照需在 macOS / iOS 中预览。</span></div></main></html>`;
  await put('preview/index.html', preview);
  await require('./preview.cjs')(root, design);
  console.log('Generated iOS, web, brand SVG, and preview assets.');
}
main().catch(e => {console.error(e); process.exitCode = 1;});
