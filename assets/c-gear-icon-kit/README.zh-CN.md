# c-gear 图标与品牌资源

版本：1.0.0 · 2026-12-23

这套资源沿用已确认的三枚六边形通信模块，以珊瑚朱红、琥珀、暖白和炭黑组成。所有图标由同一份矢量几何生成。矢量母版保留了原设计的轮廓、布局和配色，移除了生成预览里的细微材质纹理；原生光照和材质由 Icon Composer 处理。

## 从哪里开始

| 需求 | 文件或目录 |
| --- | --- |
| 直接导入 Xcode 的图标 | `ios/asset-catalog/Assets.xcassets/AppIcon.appiconset/` |
| 编辑新版 iOS 的原生材质 | `ios/icon-composer/Cgear.icon/` |
| 单独导入 Icon Composer 的 SVG 层 | `ios/layers/` |
| App Store 主图 | `ios/AppStore-1024.png` |
| 旧项目的 All Sizes 资源 | `ios/legacy-all-sizes/Assets.xcassets/AppIcon.appiconset/` |
| 网页 favicon、主屏幕及 PWA 图标 | `web/public/` |
| 网页接入代码 | `web/head-snippet.html` |
| 浅背景品牌 logo | `brand/c-gear-logo.svg` |
| 深背景品牌 logo | `brand/c-gear-logo-on-dark.svg` |
| 纯图形、单色及字标 | `brand/` |
| 视觉总览 | `preview/c-gear-overview.png` 或 `preview/index.html` |
| 配色和几何母版 | `source/design.json`、`source/c-gear-master.svg` |
| 导出与校验脚本 | `tools/build.cjs`、`tools/verify.cjs` |

## iOS：直接使用 AppIcon 资源目录

1. 在 Xcode 中打开项目已有的 `Assets.xcassets`。
2. 将 `ios/asset-catalog/Assets.xcassets/AppIcon.appiconset` 拖进去。项目已有同名 AppIcon 时，用本套资源替换它。
3. 在 target 的 General → App Icons and Launch Screen 中选择 `AppIcon`。相应的 build setting 是 `ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon`。
4. 构建并在模拟器或设备上查看图标。

这套目录包含三个 1024 × 1024 PNG 和对应的 `Contents.json`。Xcode 的 Single Size 模式可生成其余所需尺寸。[1]

| 外观 | 图像内容 |
| --- | --- |
| Any | RGB、不透明、sRGB；炭黑背景，三枚彩色模块。它也是 App Store 主图。 |
| Dark | RGBA、sRGB；只保留三枚模块，背景和六边形中空区域透明，让系统背景透出。 |
| Tinted | 不透明 RGB 灰度图；三个通道相同，由系统应用用户选择的 tint。 |

所有 iOS 位图都是完整方形，未预裁圆角。默认外观采用深底是本品牌的设计选择，Any 不等于必须使用白底。

现代 asset catalog 使用 Any、Dark、Tinted 槽位，没有添加未经确认的 `clear` 字段。Clear 的精细控制使用下一节的 Icon Composer 文件。[1][2]

### All Sizes 兼容目录

旧项目若仍使用 All Sizes 模式，可改用 `ios/legacy-all-sizes/` 下的资源目录。它包含 18 个 iPhone／iPad／App Store 槽位，引用 13 个独立尺寸：20、29、40、58、60、76、80、87、120、152、167、180、1024 px。[3]

Single Size 和 All Sizes 是两种接入选择。不要在同一 asset catalog 中同时导入两个同名 `AppIcon`。

## iOS：使用 Icon Composer 的分层源文件

`Cgear.icon` 是一个包含 `icon.json` 和 `Assets/` 的目录包。解压后在 macOS 上用 Icon Composer 打开整个 `.icon` 包，不是打开其中的 JSON。

包内背景为实色，三个前景 SVG 都是 1024 × 1024 的透明画布，已在同一坐标系中定位。模块拥有独立的图层名称，便于修改颜色和材质。文件启用了独立光照与轻微阴影，保留实色主体；素材本身没有烘焙高光、阴影、透明玻璃或外框。

1. 打开 `ios/icon-composer/Cgear.icon`。
2. 查看 Default、Dark 和 Mono；在 Mono 的预览选项中分别检查 Clear 与 Tinted。
3. 若需要微调材质，在 Icon Composer 中修改，保存 `.icon` 包。
4. 将整个 `Cgear.icon` 添加到 Xcode 的 Project navigator，并加入 app target。它应作为独立的图标源文件，不要放入 `AppIcon.appiconset` 内。
5. 将 Primary App Icon Set Name 设置为 `Cgear`，即去掉 `.icon` 后的文件名。

Apple 的 `.icon` 路线会由系统生成不同尺寸和外观，并为较早系统生成兼容图像。它会替代项目原先的 icon asset catalog；不能假设同时导入的静态 AppIcon 会自动只供旧系统使用。[2]

`.icon` 的目录和字段已对照 Apple 官方 Landmarks / Alternate App Icons 样本。当前工作环境没有 macOS、Icon Composer 或 Xcode，因此交付前完成的是 JSON、图层引用、SVG 及图像检查，没有执行 `actool` 编译或真机预览。原生 Liquid Glass 的最终高光、折射及系统裁切应在 Mac 上打开文件确认。

如果所用 Icon Composer 版本不能读取目录包，可新建图标文件，背景设为 `#1E1E1C`，将 `ios/layers/` 的三个 SVG 拖入侧栏；不需要重新绘图或手工定位。[2]

## 网页：favicon、主屏幕及 PWA

将 `web/public/` 内的文件复制到项目的静态资源目录。常见前端项目对应 `public/`，构建后这些文件按原名发布。

| 文件 | 用途 |
| --- | --- |
| `favicon.svg` | 可缩放的浏览器标签图标，含用于 Web 的圆角底形。 |
| `favicon.ico` | 包含 16、32、48 px 三个 PNG 帧的 ICO。 |
| `favicon-16.png`、`favicon-32.png`、`favicon-48.png` | 单独的 PNG 备用文件。 |
| `apple-touch-icon.png` | 180 × 180、不透明 PNG，用于添加到 Apple 设备主屏幕。 |
| `pwa-192.png`、`pwa-512.png` | PWA 标准 `any` 图标。 |
| `pwa-maskable-192.png`、`pwa-maskable-512.png` | 独立的 `maskable` 图标。 |
| `site.webmanifest` | 图标及安装元数据模板。 |

在 HTML 的 `<head>` 中加入：

```html
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
<link rel="manifest" href="/site.webmanifest">
<meta name="theme-color" content="#1E1E1C">
```

模板默认图标发布在站点根目录。如果 app 部署在 `/c-gear/` 等子路径，给上面 `href` 加上对应前缀。Manifest 里的 `src`、`id`、`start_url` 和 `scope` 使用相对路径，与 manifest 所在位置关联；接入已有 app 时保留项目原来的启动地址和 app identity，只合并需要的图标条目。

Maskable 版将前景相对普通版本缩至 84%，背景仍铺满。已检查主体落在画布中心、半径为边长 40% 的安全圆内，可用于圆形等系统裁切。标准 PWA 图标保留较大的主体，不与 maskable 共用同一文件。[4]

这些文件提供图标和 manifest 元数据，不包含 service worker、离线缓存或完整 PWA 应用逻辑。192 / 512 px 是常用的 Chromium 安装图标覆盖组合。[5]

## SVG 品牌 logo

`brand/` 下的 SVG 均为纯路径矢量，不包含 PNG/JPEG、外部资源或活字体。横版 logo 的 `c-gear` 字标使用 Inter Bold 的轮廓，因此浏览器、Figma、Illustrator 或其他 SVG 工具无需安装 Inter 也能显示一致。

| 版本 | 使用场景 |
| --- | --- |
| `c-gear-logo.svg` | 浅色背景横版；左下模块与字标使用炭黑。 |
| `c-gear-logo-on-dark.svg` | 深色背景横版；左下模块与字标使用暖白。 |
| `c-gear-logo-mono.svg` | 单色横版，使用 `currentColor`。 |
| `c-gear-symbol.svg` / `c-gear-symbol-on-light.svg` | 浅背景纯图形；两者内容相同。 |
| `c-gear-symbol-on-dark.svg` | 深背景纯图形，采用图标的三色配方。 |
| `c-gear-symbol-mono.svg` | 单色纯图形，使用 `currentColor`。 |
| `c-gear-symbol-white.svg` | 固定白色纯图形。 |
| `c-gear-wordmark.svg` | 独立字标，使用 `currentColor`。 |

Mono 文件内联到 HTML 时可以通过 CSS `color` 控制颜色。通过 `<img src>` 引用的外部 SVG 不会继承宿主元素的 `color`；这种用法可使用已有固定色版本，或在 SVG 内修改填色。

Inter 的许可和出处放在 `licenses/Inter-OFL.txt`。没有分发字体二进制，导出和运行也不依赖字体文件。

## 配色与自动化维护

| Token | 色值 |
| --- | --- |
| Coral | `#EA5D49` |
| Amber | `#E69B41` |
| Porcelain | `#E9E1D2` |
| Background | `#1E1E1C` |
| Ink | `#292927` |
| Paper | `#F5F1E9` |

修改 `source/design.json` 中的配色或几何，再运行导出脚本。所有 PNG、SVG、Icon Composer 层、asset catalog 和 Web 资源都会重新生成。

```bash
npm ci
npm run build
npm run verify
```

需要 Node.js 20.9 或更新版本。项目固定 Sharp 版本并附依赖锁文件；导出脚本不访问网络。`npm ci` 首次安装依赖需要联网。也可在 SVG 编辑器中编辑输出文件，但直接编辑导出物会被下次 build 覆盖；需要长期保留的改动应回写至 `source/design.json` 或轮廓源文件。

`source/wordmark-paths.json` 保存已经转为轮廓的字标。修改品牌文字时，需要重新生成该轮廓；仅修改 `design.json` 的文字描述不会改变字标形状。

## 验证范围

`verification/report.json` 记录本次检查结果，`npm run verify` 可再次执行：

- iOS 槽位引用、尺寸与重复项；Any 及 App Store 图像无 alpha。
- Dark 包含有效透明区域；Tinted 三通道为相同灰度值。
- `.icon` 的图层引用均存在，分层 SVG 画布一致。
- 品牌 SVG 可渲染、仅使用矢量路径，不依赖字体和嵌入位图。
- Web manifest 引用、PNG 尺寸、ICO 三帧及 maskable 安全区。

预览页面和总览图用于检查静态资源，不表示已完成原生系统材质预览。字体授权信息见许可证文件。

## 规范与格式来源

1. Apple — Configuring your app icon using an asset catalog: https://developer.apple.com/documentation/xcode/configuring-your-app-icon
2. Apple — Creating your app icon using Icon Composer: https://developer.apple.com/documentation/xcode/creating-your-app-icon-using-icon-composer
3. Apple — Asset Catalog Format Reference, App Icon Type: https://developer.apple.com/library/archive/documentation/Xcode/Reference/xcode_ref-Asset_Catalog_Format/AppIconType.html
4. W3C — Web Application Manifest, icon masks and safe zone: https://www.w3.org/TR/appmanifest/#icon-masks-and-safe-zone
5. Google — Add a web app manifest: https://web.dev/articles/add-manifest
6. Apple — App icons, Human Interface Guidelines: https://developer.apple.com/design/human-interface-guidelines/app-icons
7. Apple official sample — Landmarks: https://developer.apple.com/documentation/swiftui/landmarks-building-an-app-with-liquid-glass
8. Apple official sample — Alternate app icons: https://developer.apple.com/documentation/xcode/configuring-your-app-to-use-alternate-app-icons
9. WHATWG — Link type icon: https://html.spec.whatwg.org/multipage/links.html#rel-icon
10. Inter project: https://github.com/rsms/inter
