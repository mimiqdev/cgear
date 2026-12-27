import type { Accessor, MotionSpec, StyleProp, ViewStyle } from "nsh";
import { cleanup, createMotion, effect, Image, reduceMotion } from "nsh";
import { Button } from "nsh-shadcn";
import {
  buildRotateSpringSpec,
  firstNumericKeyframeValue,
  resolveIconMotionSpec,
  type IconMotionPreset,
} from "./iconMotion";

export type { IconMotionPreset };

function svgDataUri(paths: string): string {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'>${paths}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function rawSvgDataUri(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const CGEAR_SYMBOL_PATHS =
  "<path fill='__PORCELAIN__' fill-rule='evenodd' d='M299.2154 486 Q320 474 340.7846 486 L482.8128 568 Q503.5974 580 503.5974 604 L503.5974 768 Q503.5974 792 482.8128 804 L340.7846 886 Q320 898 299.2154 886 L157.1872 804 Q136.4026 792 136.4026 768 L136.4026 604 Q136.4026 580 157.1872 568 Z M306.1436 552 Q320 544 333.8564 552 L429.1192 607 Q442.9756 615 442.9756 631 L442.9756 741 Q442.9756 757 429.1192 765 L333.8564 820 Q320 828 306.1436 820 L210.8808 765 Q197.0244 757 197.0244 741 L197.0244 631 Q197.0244 615 210.8808 607 Z'/>" +
  "<path fill='#E69B41' fill-rule='evenodd' d='M683.2154 486 Q704 474 724.7846 486 L866.8128 568 Q887.5974 580 887.5974 604 L887.5974 768 Q887.5974 792 866.8128 804 L724.7846 886 Q704 898 683.2154 886 L541.1872 804 Q520.4026 792 520.4026 768 L520.4026 604 Q520.4026 580 541.1872 568 Z M690.1436 552 Q704 544 717.8564 552 L813.1192 607 Q826.9756 615 826.9756 631 L826.9756 741 Q826.9756 757 813.1192 765 L717.8564 820 Q704 828 690.1436 820 L594.8808 765 Q581.0244 757 581.0244 741 L581.0244 631 Q581.0244 615 594.8808 607 Z'/>" +
  "<path fill='#EA5D49' fill-rule='evenodd' d='M491.2154 150 Q512 138 532.7846 150 L674.8128 232 Q695.5974 244 695.5974 268 L695.5974 432 Q695.5974 456 674.8128 468 L532.7846 550 Q512 562 491.2154 550 L349.1872 468 Q328.4026 456 328.4026 432 L328.4026 268 Q328.4026 244 349.1872 232 Z M498.1436 216 Q512 208 525.8564 216 L621.1192 271 Q634.9756 279 634.9756 295 L634.9756 405 Q634.9756 421 621.1192 429 L525.8564 484 Q512 492 498.1436 484 L402.8808 429 Q389.0244 421 389.0244 405 L389.0244 295 Q389.0244 279 402.8808 271 Z'/>";

export const CGEAR_SYMBOL_LIGHT = rawSvgDataUri(
  `<svg xmlns='http://www.w3.org/2000/svg' viewBox='128 136 768 768'>${CGEAR_SYMBOL_PATHS.replace("__PORCELAIN__", "#292927")}</svg>`,
);

export const CGEAR_SYMBOL_DARK = rawSvgDataUri(
  `<svg xmlns='http://www.w3.org/2000/svg' viewBox='128 136 768 768'>${CGEAR_SYMBOL_PATHS.replace("__PORCELAIN__", "#E9E1D2")}</svg>`,
);

export function CGearMark(props: { class?: string; dark?: boolean }) {
  return (
    <Image
      src={props.dark ? CGEAR_SYMBOL_DARK : CGEAR_SYMBOL_LIGHT}
      class={props.class ?? "size-4 shrink-0"}
    />
  );
}

export const ICONS = {
  plus: svgDataUri("<path d='M5 12h14'/><path d='M12 5v14'/>"),
  search: svgDataUri("<circle cx='11' cy='11' r='8'/><path d='m21 21-4.3-4.3'/>"),
  settings: svgDataUri(
    "<circle cx='12' cy='12' r='3'/><path d='M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'/>",
  ),
  squareMenu: svgDataUri("<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M7 8h10M7 12h10M7 16h10'/>"),
  panelRight: svgDataUri("<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M15 3v18'/>"),
  panelLeft: svgDataUri("<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M9 3v18'/>"),
  gitBranch: svgDataUri(
    "<line x1='6' x2='6' y1='3' y2='15'/><circle cx='18' cy='6' r='3'/><circle cx='6' cy='18' r='3'/><path d='M18 9a9 9 0 0 1-9 9'/>",
  ),
  gitFork: svgDataUri(
    "<circle cx='12' cy='18' r='3'/><circle cx='6' cy='6' r='3'/><circle cx='18' cy='6' r='3'/><path d='M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9'/><path d='M12 12v3'/>",
  ),
  gitPullRequest: svgDataUri(
    "<circle cx='18' cy='18' r='3'/><circle cx='6' cy='6' r='3'/><path d='M13 6h3a2 2 0 0 1 2 2v7'/><line x1='6' x2='6' y1='9' y2='21'/>",
  ),
  gitMerge: svgDataUri(
    "<circle cx='18' cy='18' r='3'/><circle cx='6' cy='6' r='3'/><path d='M6 21V9a9 9 0 0 0 9 9'/>",
  ),
  gitCommit: svgDataUri(
    "<circle cx='12' cy='12' r='3'/><line x1='3' x2='9' y1='12' y2='12'/><line x1='15' x2='21' y1='12' y2='12'/>",
  ),
  listFilter: svgDataUri(
    "<path d='M3 6h18'/><path d='M7 12h10'/><path d='M10 18h4'/>",
  ),
  arrowUpDown: svgDataUri(
    "<path d='m21 16-4 4-4-4'/><path d='M17 20V4'/><path d='m3 8 4-4 4 4'/><path d='M7 4v16'/>",
  ),
  eye: svgDataUri(
    "<path d='M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0'/><circle cx='12' cy='12' r='3'/>",
  ),
  eyeOff: svgDataUri(
    "<path d='M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49'/><path d='M14.084 14.158a3 3 0 0 1-4.242-4.242'/><path d='M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143'/><path d='m2 2 20 20'/>",
  ),
  messageSquare: svgDataUri(
    "<path d='M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'/>",
  ),
  pin: svgDataUri(
    "<path d='M12 17v5'/><path d='M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'/>",
  ),
  archive: svgDataUri(
    "<rect width='20' height='5' x='2' y='3' rx='1'/><path d='M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8'/><path d='M10 12h4'/>",
  ),
  paperclip: svgDataUri(
    "<path d='m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48'/>",
  ),
  arrowUp: svgDataUri("<path d='m5 12 7-7 7 7'/><path d='M12 19V5'/>"),
  arrowLeft: svgDataUri("<path d='m12 19-7-7 7-7'/><path d='M19 12H5'/>"),
  fileDiff: svgDataUri(
    "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M9 10h6'/><path d='M12 13V7'/><path d='M9 17h6'/>",
  ),
  checkCircle: svgDataUri(
    "<circle cx='12' cy='12' r='10'/><path d='m9 12 2 2 4-4'/>",
  ),
  xCircle: svgDataUri(
    "<circle cx='12' cy='12' r='10'/><path d='m15 9-6 6'/><path d='m9 9 6 6'/>",
  ),
  square: svgDataUri("<rect width='14' height='14' x='5' y='5' rx='2'/>"),
  chevronDown: svgDataUri("<path d='m6 9 6 6 6-6'/>"),
  chevronRight: svgDataUri("<path d='m9 18 6-6-6-6'/>"),
  check: svgDataUri("<path d='M20 6 9 17l-5-5'/>"),
  copy: svgDataUri(
    "<rect width='14' height='14' x='8' y='8' rx='2' ry='2'/><path d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/>",
  ),
  quote: svgDataUri(
    "<path d='M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z'/><path d='M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z'/>",
  ),
  terminal: svgDataUri("<polyline points='4 17 10 11 4 5'/><line x1='12' x2='20' y1='19' y2='19'/>"),
  fileCode: svgDataUri(
    "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/><path d='m10 13-2 2 2 2'/><path d='m14 17 2-2-2-2'/>",
  ),
  folder: svgDataUri(
    "<path d='M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'/>",
  ),
  sparkles: svgDataUri(
    "<path d='m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z'/>",
  ),
  server: svgDataUri(
    "<rect width='20' height='8' x='2' y='2' rx='2' ry='2'/><rect width='20' height='8' x='2' y='14' rx='2' ry='2'/><line x1='6' x2='6.01' y1='6' y2='6'/><line x1='6' x2='6.01' y1='18' y2='18'/>",
  ),
  sun: svgDataUri(
    "<circle cx='12' cy='12' r='4'/><path d='M12 2v2'/><path d='M12 20v2'/><path d='m4.93 4.93 1.41 1.41'/><path d='m17.66 17.66 1.41 1.41'/><path d='M2 12h2'/><path d='M20 12h2'/><path d='m6.34 17.66-1.41 1.41'/><path d='m19.07 4.93-1.41 1.41'/>",
  ),
  moon: svgDataUri("<path d='M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z'/>"),
  monitor: svgDataUri(
    "<rect width='20' height='14' x='2' y='3' rx='2'/><line x1='8' x2='16' y1='21' y2='21'/><line x1='12' x2='12' y1='17' y2='21'/>",
  ),
  x: svgDataUri("<path d='M18 6 6 18'/><path d='m6 6 12 12'/>"),
  refresh: svgDataUri(
    "<path d='M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8'/><path d='M21 3v5h-5'/><path d='M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16'/><path d='M8 16H3v5'/>",
  ),
  trash: svgDataUri(
    "<path d='M3 6h18'/><path d='M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6'/><path d='M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'/>",
  ),
  pencil: svgDataUri(
    "<path d='M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z'/>",
  ),
  command: svgDataUri(
    "<path d='M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3'/>",
  ),
  arrowRightLeft: svgDataUri(
    "<path d='m16 3 4 4-4 4'/><path d='M20 7H4'/><path d='m8 21-4-4 4-4'/><path d='M4 17h16'/>",
  ),
  target: svgDataUri(
    "<circle cx='12' cy='12' r='10'/><circle cx='12' cy='12' r='6'/><circle cx='12' cy='12' r='2'/>",
  ),
  wrench: svgDataUri(
    "<path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'/>",
  ),
  shield: svgDataUri(
    "<path d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/>",
  ),
  shieldCheck: svgDataUri(
    "<path d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/><path d='m9 12 2 2 4-4'/>",
  ),
  lock: svgDataUri(
    "<rect width='18' height='11' x='3' y='11' rx='2' ry='2'/><path d='M7 11V7a5 5 0 0 1 10 0v4'/>",
  ),
  keyRound: svgDataUri(
    "<path d='M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z'/><circle cx='16.5' cy='7.5' r='.5' fill='black'/>",
  ),
  minus: svgDataUri("<path d='M5 12h14'/>"),
  clock: svgDataUri("<circle cx='12' cy='12' r='10'/><polyline points='12 6 12 12 16 14'/>"),
  calendar: svgDataUri(
    "<path d='M8 2v4'/><path d='M16 2v4'/><rect width='18' height='18' x='3' y='4' rx='2'/><path d='M3 10h18'/>",
  ),
  pause: svgDataUri("<rect x='14' y='4' width='4' height='16' rx='1'/><rect x='6' y='4' width='4' height='16' rx='1'/>"),
  play: svgDataUri("<polygon points='6 3 20 12 6 21 6 3'/>"),
  rotateCcw: svgDataUri("<path d='M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'/><path d='M3 3v5h5'/>"),
  listPlus: svgDataUri("<path d='M11 12H3'/><path d='M16 6H3'/><path d='M16 18H3'/><path d='M18 9v6'/><path d='M21 12h-6'/>"),
  cornerUpRight: svgDataUri("<polyline points='15 14 20 9 15 4'/><path d='M4 20v-7a4 4 0 0 1 4-4h12'/>"),
  bookmark: svgDataUri("<path d='m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z'/>"),
  bell: svgDataUri("<path d='M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9'/><path d='M10.3 21a1.94 1.94 0 0 0 3.4 0'/>"),
  chevronUp: svgDataUri("<path d='m18 15-6-6-6 6'/>"),
  arrowDown: svgDataUri("<path d='M12 5v14'/><path d='m19 12-7 7-7-7'/>"),
  download: svgDataUri(
    "<path d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/><polyline points='7 10 12 15 17 10'/><line x1='12' x2='12' y1='15' y2='3'/>",
  ),
  squarePen: svgDataUri(
    "<path d='M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7'/><path d='M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z'/>",
  ),
  ellipsis: svgDataUri("<circle cx='12' cy='12' r='1'/><circle cx='19' cy='12' r='1'/><circle cx='5' cy='12' r='1'/>"),
  star: svgDataUri(
    "<polygon points='12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'/>",
  ),
  bot: svgDataUri(
    "<path d='M12 8V4H8'/><rect width='16' height='12' x='4' y='8' rx='2'/><path d='M2 14h2'/><path d='M20 14h2'/><path d='M15 13v2'/><path d='M9 13v2'/>",
  ),
  externalLink: svgDataUri(
    "<path d='M15 3h6v6'/><path d='M10 14 21 3'/><path d='M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'/>",
  ),
  columns: svgDataUri("<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M12 3v18'/>"),
  rows3: svgDataUri("<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M21 9H3'/><path d='M21 15H3'/>"),
  pilcrow: svgDataUri("<path d='M13 4v16'/><path d='M17 4v16'/><path d='M19 4H9.5a4.5 4.5 0 0 0 0 9H13'/>"),
  flaskConicalOff: svgDataUri(
    "<path d='M10 2v2.343'/><path d='M14 2v6.343'/><path d='m2 2 20 20'/><path d='M20 20a2 2 0 0 1-2 2H6a2 2 0 0 1-1.755-2.96l5.227-9.563'/><path d='M6.453 15H15'/><path d='M8.5 2h7'/>",
  ),
  wrapText: svgDataUri(
    "<line x1='3' x2='21' y1='6' y2='6'/><path d='M3 12h15a3 3 0 1 1 0 6h-4'/><polyline points='16 16 14 18 16 20'/><line x1='3' x2='10' y1='18' y2='18'/>",
  ),
  folderOpen: svgDataUri(
    "<path d='m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'/>",
  ),
  folderTree: svgDataUri(
    "<path d='M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z'/><path d='M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z'/><path d='M3 5a2 2 0 0 0 2 2h3'/><path d='M3 3v13a2 2 0 0 0 2 2h3'/>",
  ),
  chevronsDownUp: svgDataUri(
    "<path d='m7 20 5-5 5 5'/><path d='m7 4 5 5 5-5'/>",
  ),
  chevronsUpDown: svgDataUri(
    "<path d='m7 15 5 5 5-5'/><path d='m7 9 5-5 5 5'/>",
  ),
  file: svgDataUri("<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/>"),
  fileText: svgDataUri(
    "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/><path d='M10 9H8'/><path d='M16 13H8'/><path d='M16 17H8'/>",
  ),
  image: svgDataUri(
    "<rect width='18' height='18' x='3' y='3' rx='2' ry='2'/><circle cx='9' cy='9' r='2'/><path d='m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21'/>",
  ),
  film: svgDataUri(
    "<rect width='18' height='18' x='3' y='3' rx='2'/><path d='M7 3v18'/><path d='M3 7.5h4'/><path d='M3 12h18'/><path d='M3 16.5h4'/><path d='M17 3v18'/><path d='M17 7.5h4'/><path d='M17 16.5h4'/>",
  ),
  music: svgDataUri(
    "<path d='M9 18V5l12-2v13'/><circle cx='6' cy='18' r='3'/><circle cx='18' cy='16' r='3'/>",
  ),
  table: svgDataUri(
    "<path d='M12 3v18'/><rect width='18' height='18' x='3' y='3' rx='2'/><path d='M3 9h18'/><path d='M3 15h18'/>",
  ),
  slidersHorizontal: svgDataUri(
    "<line x1='21' x2='14' y1='4' y2='4'/><line x1='10' x2='3' y1='4' y2='4'/><line x1='21' x2='12' y1='12' y2='12'/><line x1='8' x2='3' y1='12' y2='12'/><line x1='21' x2='16' y1='20' y2='20'/><line x1='12' x2='3' y1='20' y2='20'/><line x1='14' x2='14' y1='2' y2='6'/><line x1='8' x2='8' y1='10' y2='14'/><line x1='16' x2='16' y1='18' y2='22'/>",
  ),
  alertCircle: svgDataUri("<circle cx='12' cy='12' r='10'/><line x1='12' x2='12' y1='8' y2='12'/><line x1='12' x2='12.01' y1='16' y2='16'/>"),
  alertTriangle: svgDataUri("<path d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z'/><path d='M12 9v4'/><path d='M12 17h.01'/>"),
  activity: svgDataUri("<path d='M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2'/>"),
  cpu: svgDataUri("<rect width='16' height='16' x='4' y='4' rx='2'/><rect width='6' height='6' x='9' y='9' rx='1'/><path d='M15 2v2'/><path d='M15 20v2'/><path d='M2 15h2'/><path d='M2 9h2'/><path d='M20 15h2'/><path d='M20 9h2'/><path d='M9 2v2'/><path d='M9 20v2'/>"),
  hardDrive: svgDataUri("<line x1='22' x2='2' y1='12' y2='12'/><path d='M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'/><line x1='6' x2='6.01' y1='16' y2='16'/><line x1='10' x2='10.01' y1='16' y2='16'/>"),
  circleDot: svgDataUri("<circle cx='12' cy='12' r='10'/><circle cx='12' cy='12' r='1'/>"),
  unlink: svgDataUri("<path d='m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71'/><path d='m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71'/><line x1='8' x2='8' y1='2' y2='5'/><line x1='2' x2='5' y1='8' y2='8'/><line x1='16' x2='16' y1='19' y2='22'/><line x1='19' x2='22' y1='16' y2='16'/>"),
  maximize2: svgDataUri("<polyline points='15 3 21 3 21 9'/><polyline points='9 21 3 21 3 15'/><line x1='21' x2='14' y1='3' y2='10'/><line x1='3' x2='10' y1='21' y2='14'/>"),
  minimize2: svgDataUri("<polyline points='4 14 10 14 10 20'/><polyline points='20 10 14 10 14 4'/><line x1='14' x2='21' y1='10' y2='3'/><line x1='3' x2='21' y1='21' y2='14'/>"),
  code: svgDataUri("<polyline points='16 18 22 12 16 6'/><polyline points='8 6 2 12 8 18'/>"),
  workflow: svgDataUri("<rect width='8' height='8' x='3' y='3' rx='2'/><path d='M7 11v4a2 2 0 0 0 2 2h4'/><rect width='8' height='8' x='13' y='13' rx='2'/>"),
  globe: svgDataUri(
    "<circle cx='12' cy='12' r='10'/><path d='M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'/><path d='M2 12h20'/>",
  ),
  plug: svgDataUri(
    "<path d='M12 22v-5'/><path d='M9 8V2'/><path d='M15 8V2'/><path d='M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z'/>",
  ),
  python: rawSvgDataUri(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='black' fill-rule='evenodd'>" +
      "<path d='M11.9 2C6.8 2 7.1 4.2 7.1 4.2V6.5H12V7.2H5.2C5.2 7.2 2 6.8 2 11.9C2 17 4.8 16.8 4.8 16.8H6.5V14.4C6.5 14.4 6.4 11.6 9.3 11.6H14C14 11.6 16.6 11.7 16.6 9V4.8C16.6 4.8 17 2 11.9 2ZM9.2 3.55A0.95 0.95 0 1 1 9.2 5.45A0.95 0.95 0 1 1 9.2 3.55Z'/>" +
      "<path d='M12.1 22C17.2 22 16.9 19.8 16.9 19.8V17.5H12V16.8H18.8C18.8 16.8 22 17.2 22 12.1C22 7 19.2 7.2 19.2 7.2H17.5V9.6C17.5 9.6 17.6 12.4 14.7 12.4H10C10 12.4 7.4 12.3 7.4 15V19.2C7.4 19.2 7 22 12.1 22ZM14.8 20.45A0.95 0.95 0 1 1 14.8 18.55A0.95 0.95 0 1 1 14.8 20.45Z'/>" +
    "</svg>",
  ),
  cargo: rawSvgDataUri(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.1' stroke-linecap='round' stroke-linejoin='round'>" +
      "<path d='M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z'/>" +
      "<path d='m3.3 7 8.7 5 8.7-5'/>" +
      "<path d='M12 22V12'/>" +
    "</svg>",
  ),
  node: rawSvgDataUri(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.0' stroke-linecap='round' stroke-linejoin='round'>" +
      "<path d='M12 2.5 20.2 7.25v9.5L12 21.5l-8.2-4.75v-9.5Z'/>" +
      "<path d='M9 15.2V8.8l6 6.4V8.8'/>" +
    "</svg>",
  ),
} as const;

export type IconName = keyof typeof ICONS;

export interface UiIconProps {
  name: IconName;
  class?: string;
  motion?: IconMotionPreset;
  rotateDeg?: number | Accessor<number>;
  recycleKey?: string | Accessor<string>;
}

const DEFAULT_ICON_CLASS = "size-3.5 shrink-0 tint-muted-foreground";

function resolveRotateDeg(value: number | Accessor<number> | undefined): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === "function" ? value() : value;
}

function resolveRecycleKey(value: string | Accessor<string> | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "function" ? value() : value;
}

function seedSpringStart(motion: ReturnType<typeof createMotion>, spec: MotionSpec): void {
  const startScale = firstNumericKeyframeValue(spec, "scale");
  if (startScale !== undefined) motion.scale.set(startScale);
  const startOpacity = firstNumericKeyframeValue(spec, "opacity");
  if (startOpacity !== undefined) motion.opacity.set(startOpacity);
  const startRotate = firstNumericKeyframeValue(spec, "rotate");
  if (startRotate !== undefined) motion.rotate.set(startRotate);
}

export function UiIcon(props: UiIconProps) {
  const hasMotion = "motion" in props;
  const hasRotate = "rotateDeg" in props;
  const hasRecycleKey = "recycleKey" in props;
  if (!hasMotion && !hasRotate) {
    return (
      <Image
        src={ICONS[props.name]}
        class={props.class ?? DEFAULT_ICON_CLASS}
      />
    );
  }

  const initialRotate = hasRotate ? resolveRotateDeg(props.rotateDeg) : undefined;
  const motion = createMotion(
    initialRotate !== undefined ? { initial: { rotate: initialRotate } } : undefined,
  );
  cleanup(() => motion.stop());

  if (hasMotion) {
    let activePreset: IconMotionPreset | undefined;
    effect(() => {
      const preset = props.motion;
      if (preset === undefined) {
        if (activePreset !== undefined) {
          activePreset = undefined;
          motion.reset();
          const deg = hasRotate ? resolveRotateDeg(props.rotateDeg) : undefined;
          if (deg !== undefined) motion.rotate.set(deg);
        }
        return;
      }
      if (activePreset !== undefined && activePreset !== preset) {
        motion.reset();
      }
      activePreset = preset;
      const spec = resolveIconMotionSpec(preset);
      if (spec.spring !== undefined) {
        if (reduceMotion()) {
          motion.reset();
          return;
        }
        seedSpringStart(motion, spec);
      }
      void motion.play(spec);
    });
  }

  if (hasRotate) {
    let initialized = false;
    let lastRecycleKey = hasRecycleKey ? resolveRecycleKey(props.recycleKey) : undefined;
    effect(() => {
      const nextDeg = resolveRotateDeg(props.rotateDeg);
      const nextKey = hasRecycleKey ? resolveRecycleKey(props.recycleKey) : undefined;
      if (!initialized) {
        initialized = true;
        return;
      }
      if (hasRecycleKey && nextKey !== lastRecycleKey) {
        lastRecycleKey = nextKey;
        if (nextDeg !== undefined) {
          motion.stop();
          motion.rotate.set(nextDeg);
        }
        return;
      }
      if (nextDeg === undefined || (hasMotion && props.motion !== undefined)) return;
      void motion.play(buildRotateSpringSpec(nextDeg));
    });
  }

  return (
    <Image
      src={ICONS[props.name]}
      class={props.class ?? DEFAULT_ICON_CLASS}
      style={motion.style}
    />
  );
}

export interface UiIconButtonProps {
  icon: IconName;
  iconMotion?: IconMotionPreset;
  accessibilityLabel: string;
  onPress?: () => void;
  disabled?: boolean;
  active?: boolean;
  /** True when rendered inside a segmented track (`COMPACT_SEGMENT_TRACK_CLASS`) so active uses a raised thumb. */
  segment?: boolean;
  size?: "xs" | "sm" | "md";
  tone?: "default" | "primary" | "danger";
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function UiIconButton(props: UiIconButtonProps) {
  const hasIconMotion = "iconMotion" in props;
  const iconToneClass = () => {
    if (props.tone === "primary") return "tint-primary-foreground";
    if (props.tone === "danger") return "tint-red-600 dark:tint-red-400";
    if (props.active) return "tint-foreground";
    return "tint-muted-foreground";
  };

  return (
    <Button
      variant={props.tone === "primary" ? "default" : "ghost"}
      size={props.size === "xs" ? "icon-xs" : "icon-sm"}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{
        selected: props.active,
        disabled: props.disabled,
      }}
      onPress={props.onPress}
      style={props.style}
      testID={props.testID}
      class="items-center justify-center rounded-md transition active:opacity-80 disabled:opacity-35"
      classList={{
        "size-6": props.size === "xs" && props.segment !== true,
        "h-5 w-6 rounded-[5px]": props.size === "xs" && props.segment === true,
        "size-7": (props.size === "sm" || props.size === undefined) && props.segment !== true,
        "h-6 w-7 rounded-[5px]": (props.size === "sm" || props.size === undefined) && props.segment === true,
        "size-8": props.size === "md",
        "hover:bg-red-500/10": props.tone === "danger",
        "bg-background text-foreground shadow-xs hover:bg-background dark:bg-accent dark:hover:bg-accent":
          props.tone !== "primary" && props.active === true && props.segment === true,
        "bg-accent text-foreground hover:bg-accent":
          props.tone !== "primary" && props.active === true && props.segment !== true,
        "bg-transparent hover:bg-accent/70":
          props.tone !== "primary" && props.active !== true && props.segment !== true,
        "bg-transparent hover:bg-transparent hover:text-foreground":
          props.tone !== "primary" && props.active !== true && props.segment === true,
      }}
    >
      {hasIconMotion ? (
        <UiIcon
          name={props.icon}
          motion={props.iconMotion}
          class={`shrink-0 ${props.size === "xs" ? "size-3" : "size-3.5"} ${iconToneClass()}`}
        />
      ) : (
        <Image
          src={ICONS[props.icon]}
          class={`shrink-0 ${props.size === "xs" ? "size-3" : "size-3.5"} ${iconToneClass()}`}
        />
      )}
    </Button>
  );
}
