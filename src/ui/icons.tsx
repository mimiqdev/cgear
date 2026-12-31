import type { Accessor, JSX, MotionSpec, StyleProp, ViewProps, ViewRef, ViewStyle } from "nsh";
import { cleanup, context, createMotion, effect, Image, reduceMotion, signal, View } from "nsh";
import {
  Activity,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  Bookmark,
  Bot,
  Calendar,
  ChartPie,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleX,
  Clock,
  Cloud,
  Code,
  Command,
  Copy,
  CornerLeftUp,
  CornerUpRight,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode,
  FileDiff,
  FileTerminal,
  FileText,
  FileWarning,
  Film,
  Filter,
  FlaskOff,
  Folder,
  FolderOpen,
  Frame,
  GalleryVerticalEnd,
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  GitPullRequest,
  Globe,
  HardDrive,
  History,
  Home,
  Image as KubaiImageIcon,
  Inbox,
  Info,
  KeyRound,
  Keyboard,
  Laptop,
  LineIcon,
  Link2,
  ListPlus,
  ListTree,
  ListView,
  Lock,
  LogOut,
  Maximize,
  MessageSquare,
  Minimize,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  Music,
  OctagonX,
  Package,
  PanelRight,
  Paperclip,
  Pause,
  Pencil,
  Pilcrow,
  Pin,
  Play,
  Plug,
  Plus,
  Quote,
  RotateCcw,
  Search,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Sidebar,
  Sliders,
  Smartphone,
  Sparkles,
  Square,
  SquarePen,
  SquareSplitHorizontal,
  SquareSplitVertical,
  Star,
  Sun,
  Sync,
  Table,
  Tablet,
  Target,
  Terminal,
  Trash,
  TriangleAlert,
  Unlink,
  Workflow,
  WrapText,
  Wrench,
  X,
} from "kubai-icons-nsh/line";
import { Button as BaseButton } from "nsh/base";
import { CollapsibleTrigger, DropdownMenuTrigger, TabsTrigger } from "nsh-shadcn";
import {
  buildRotateSpringSpec,
  firstNumericKeyframeValue,
  resolveIconMotionSpec,
  type IconMotionPreset,
} from "./iconMotion";
import {
  ANTIGRAVITY_ICON_DATA_URL,
  CLAUDE_LOGO_COLOR,
  CLAUDE_LOGO_PATH,
  OPENAI_LOGO_PATH,
  PI_LOGO_SVG,
} from "./providerLogos";

export type { IconMotionPreset };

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

export type IconEntry =
  | { readonly kind: "kubai"; readonly icon: string }
  | { readonly kind: "svg"; readonly src: string; readonly preserveColor?: boolean };

const kubai = (icon: string): IconEntry => ({ kind: "kubai", icon });
const svgFallback = (src: string, preserveColor?: boolean): IconEntry =>
  preserveColor ? { kind: "svg", src, preserveColor: true } : { kind: "svg", src };

export const ICONS = {
  plus: kubai(Plus),
  search: kubai(Search),
  settings: kubai(Settings),
  squareMenu: kubai(ListView),
  panelRight: kubai(PanelRight),
  panelLeft: kubai(Sidebar),
  gitBranch: kubai(GitBranch),
  gitFork: kubai(GitFork),
  gitPullRequest: kubai(GitPullRequest),
  gitMerge: kubai(GitMerge),
  gitCommit: kubai(GitCommit),
  listFilter: kubai(Filter),
  arrowUpDown: kubai(ArrowUpDown),
  eye: kubai(Eye),
  eyeOff: kubai(EyeOff),
  messageSquare: kubai(MessageSquare),
  pin: kubai(Pin),
  archive: kubai(Archive),
  paperclip: kubai(Paperclip),
  arrowUp: kubai(ArrowUp),
  arrowUpRight: kubai(ArrowUpRight),
  arrowLeft: kubai(ArrowLeft),
  arrowRight: kubai(ArrowRight),
  fileDiff: kubai(FileDiff),
  checkCircle: kubai(CircleCheck),
  xCircle: kubai(CircleX),
  octagonX: kubai(OctagonX),
  square: kubai(Square),
  chevronDown: kubai(ChevronDown),
  chevronLeft: kubai(ChevronLeft),
  chevronRight: kubai(ChevronRight),
  check: kubai(Check),
  copy: kubai(Copy),
  quote: kubai(Quote),
  terminal: kubai(Terminal),
  fileTerminal: kubai(FileTerminal),
  fileCode: kubai(FileCode),
  folder: kubai(Folder),
  sparkles: kubai(Sparkles),
  server: kubai(Server),
  sun: kubai(Sun),
  moon: kubai(Moon),
  monitor: kubai(Monitor),
  laptop: kubai(Laptop),
  smartphone: kubai(Smartphone),
  tablet: kubai(Tablet),
  history: kubai(History),
  logOut: kubai(LogOut),
  link: kubai(Link2),
  x: kubai(X),
  refresh: kubai(Sync),
  trash: kubai(Trash),
  pencil: kubai(Pencil),
  command: kubai(Command),
  arrowRightLeft: kubai(ArrowLeftRight),
  target: kubai(Target),
  wrench: kubai(Wrench),
  shield: kubai(Shield),
  shieldCheck: kubai(ShieldCheck),
  lock: kubai(Lock),
  keyRound: kubai(KeyRound),
  minus: kubai(Minus),
  clock: kubai(Clock),
  calendar: kubai(Calendar),
  pause: kubai(Pause),
  play: kubai(Play),
  rotateCcw: kubai(RotateCcw),
  listPlus: kubai(ListPlus),
  cornerLeftUp: kubai(CornerLeftUp),
  cornerUpRight: kubai(CornerUpRight),
  home: kubai(Home),
  bookmark: kubai(Bookmark),
  bell: kubai(Bell),
  chevronUp: kubai(ChevronUp),
  arrowDown: kubai(ArrowDown),
  download: kubai(Download),
  squarePen: kubai(SquarePen),
  ellipsis: kubai(MoreHorizontal),
  star: kubai(Star),
  bot: kubai(Bot),
  externalLink: kubai(ExternalLink),
  columns: kubai(SquareSplitHorizontal),
  rows3: kubai(SquareSplitVertical),
  pilcrow: kubai(Pilcrow),
  flaskConicalOff: kubai(FlaskOff),
  wrapText: kubai(WrapText),
  folderOpen: kubai(FolderOpen),
  folderTree: kubai(ListTree),
  chevronsDownUp: kubai(ChevronsDownUp),
  chevronsUpDown: kubai(ChevronsUpDown),
  file: kubai(File),
  fileText: kubai(FileText),
  fileWarning: kubai(FileWarning),
  frame: kubai(Frame),
  galleryVerticalEnd: kubai(GalleryVerticalEnd),
  image: kubai(KubaiImageIcon),
  inbox: kubai(Inbox),
  info: kubai(Info),
  keyboard: kubai(Keyboard),
  film: kubai(Film),
  music: kubai(Music),
  table: kubai(Table),
  chartPie: kubai(ChartPie),
  cloud: kubai(Cloud),
  slidersHorizontal: kubai(Sliders),
  alertCircle: kubai(CircleAlert),
  alertTriangle: kubai(TriangleAlert),
  activity: kubai(Activity),
  cpu: kubai(Cpu),
  hardDrive: kubai(HardDrive),
  circleDot: kubai(CircleDot),
  unlink: kubai(Unlink),
  maximize2: kubai(Maximize),
  minimize2: kubai(Minimize),
  code: kubai(Code),
  workflow: kubai(Workflow),
  globe: kubai(Globe),
  plug: kubai(Plug),
  // Provider brand marks ported from /tmp/t3code@ac5b1a90 (plus geometric Pi mark).
  providerCodex: svgFallback(
    rawSvgDataUri(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='100 100 411 411' fill='black'><path fill-rule='evenodd' clip-rule='evenodd' d='${OPENAI_LOGO_PATH}'/></svg>`,
    ),
  ),
  providerClaude: svgFallback(
    rawSvgDataUri(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 257' fill='${CLAUDE_LOGO_COLOR}'><path d='${CLAUDE_LOGO_PATH}'/></svg>`,
    ),
    true,
  ),
  providerAntigravity: svgFallback(ANTIGRAVITY_ICON_DATA_URL, true),
  providerPi: svgFallback(rawSvgDataUri(PI_LOGO_SVG)),
  // Language / runtime brand marks without exact semantic matches in Kubai's catalog.
  python: svgFallback(
    rawSvgDataUri(
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='black' fill-rule='evenodd'>" +
        "<path d='M11.9 2C6.8 2 7.1 4.2 7.1 4.2V6.5H12V7.2H5.2C5.2 7.2 2 6.8 2 11.9C2 17 4.8 16.8 4.8 16.8H6.5V14.4C6.5 14.4 6.4 11.6 9.3 11.6H14C14 11.6 16.6 11.7 16.6 9V4.8C16.6 4.8 17 2 11.9 2ZM9.2 3.55A0.95 0.95 0 1 1 9.2 5.45A0.95 0.95 0 1 1 9.2 3.55Z'/>" +
        "<path d='M12.1 22C17.2 22 16.9 19.8 16.9 19.8V17.5H12V16.8H18.8C18.8 16.8 22 17.2 22 12.1C22 7 19.2 7.2 19.2 7.2H17.5V9.6C17.5 9.6 17.6 12.4 14.7 12.4H10C10 12.4 7.4 12.3 7.4 15V19.2C7.4 19.2 7 22 12.1 22ZM14.8 20.45A0.95 0.95 0 1 1 14.8 18.55A0.95 0.95 0 1 1 14.8 20.45Z'/>" +
      "</svg>",
    ),
  ),
  cargo: kubai(Package),
  node: svgFallback(
    rawSvgDataUri(
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.0' stroke-linecap='round' stroke-linejoin='round'>" +
        "<path d='M12 2.5 20.2 7.25v9.5L12 21.5l-8.2-4.75v-9.5Z'/>" +
        "<path d='M9 15.2V8.8l6 6.4V8.8'/>" +
      "</svg>",
    ),
  ),
} as const satisfies Record<string, IconEntry>;

export type IconName = keyof typeof ICONS;

export const DEFAULT_ICON_CLASS = "size-3.5 shrink-0 tint-muted-foreground";
export const DEFAULT_ICON_SIZE_PX = 14;
export const DEFAULT_STROKE_WIDTH = 1.8;

/** Convert `tint-*` utilities (including state/dark variants) to `text-*` for `currentColor` canvas icons. */
export function normalizeIconClass(className: string): string {
  return className.replace(/(^|\s)((?:[a-z0-9-]+:)*)tint-/g, "$1$2text-");
}

/** Remove `tint-*` utilities (including state/dark variants) so multi-color/brand SVG or PNG marks keep their own colors. */
export function stripTintClasses(className: string): string {
  return className
    .split(/\s+/)
    .filter((token) => token !== "" && !/^(?:[a-z0-9-]+:)*tint-/.test(token))
    .join(" ");
}

/** Resolve pixel side length from `size-*` utility tokens for Kubai's numeric `size` prop. */
export function resolveIconSizePx(className: string): number {
  const tokens = className.trim().split(/\s+/);
  let size = DEFAULT_ICON_SIZE_PX;
  for (const token of tokens) {
    if (token.includes(":")) continue;
    const arbitrary = /^size-\[(\d+(?:\.\d+)?)px\]$/.exec(token);
    if (arbitrary) {
      size = Number(arbitrary[1]);
      continue;
    }
    const scale = /^size-(\d+(?:\.\d+)?)$/.exec(token);
    if (scale) {
      size = Number(scale[1]) * 4;
    }
  }
  return size > 0 ? size : DEFAULT_ICON_SIZE_PX;
}

export interface UiIconProps {
  name: IconName;
  class?: string;
  motion?: IconMotionPreset;
  rotateDeg?: number | Accessor<number>;
  recycleKey?: string | Accessor<string>;
  /** Override inherited interactive hover motion. Defaults to the nearest `IconHoverScope`, or calm/static outside one. */
  hover?: boolean;
}

const IconHoverContext = context<Accessor<boolean>>(() => false);

function resolveBool(value: boolean | Accessor<boolean> | undefined): boolean {
  if (value === undefined) return false;
  return typeof value === "function" ? value() : value;
}

export interface IconHoverScopeProps {
  hover: boolean | Accessor<boolean>;
  children?: JSX.Element;
}

/** Propagates an interactive control's hover state to descendant `UiIcon`s. */
export function IconHoverScope(props: IconHoverScopeProps) {
  return (
    <IconHoverContext.Provider value={() => resolveBool(props.hover)}>
      {props.children}
    </IconHoverContext.Provider>
  );
}

/** Reads the nearest `IconHoverScope` hover state (`() => false` outside any scope). */
export function useIconHover(): Accessor<boolean> {
  return IconHoverContext();
}

/** Resolves effective Kubai hover: explicit `motion` suppresses hover, explicit `hover` overrides inherited scope. */
export function resolveEffectiveIconHover(
  explicitHover: boolean | undefined,
  motion: IconMotionPreset | undefined,
  inheritedHover: boolean,
): boolean {
  if (motion !== undefined) return false;
  if (explicitHover !== undefined) return explicitHover;
  return inheritedHover;
}

export interface IconHoverState {
  readonly hovered: Accessor<boolean>;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly reset: () => void;
}

/** Creates local hover state and mouse handlers for an interactive icon trigger. */
export function createIconHover(disabled?: () => boolean): IconHoverState {
  const hovered = signal(false);
  return {
    hovered: () => !(disabled?.() ?? false) && hovered(),
    onMouseEnter: () => hovered.set(true),
    onMouseLeave: () => hovered.set(false),
    reset: () => hovered.set(false),
  };
}

export type HoverBaseButtonProps = Parameters<typeof BaseButton>[0];

/** `nsh/base` `Button` that propagates hover state to descendant `UiIcon`s. */
export function HoverBaseButton(props: HoverBaseButtonProps) {
  const iconHover = createIconHover(() => Boolean(props.disabled));
  return (
    <BaseButton
      {...props}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>{props.children}</IconHoverScope>
    </BaseButton>
  );
}

export type HoverDropdownMenuTriggerProps = Parameters<typeof DropdownMenuTrigger>[0];

/** `nsh-shadcn` `DropdownMenuTrigger` that propagates hover state to descendant `UiIcon`s. */
export function HoverDropdownMenuTrigger(props: HoverDropdownMenuTriggerProps) {
  const iconHover = createIconHover();
  return (
    <DropdownMenuTrigger
      {...props}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>{props.children}</IconHoverScope>
    </DropdownMenuTrigger>
  );
}

export type HoverCollapsibleTriggerProps = Parameters<typeof CollapsibleTrigger>[0];

/** `nsh-shadcn` `CollapsibleTrigger` that propagates hover state to descendant `UiIcon`s. */
export function HoverCollapsibleTrigger(props: HoverCollapsibleTriggerProps) {
  const iconHover = createIconHover();
  return (
    <CollapsibleTrigger
      {...props}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>{props.children}</IconHoverScope>
    </CollapsibleTrigger>
  );
}

export type HoverTabsTriggerProps = Parameters<typeof TabsTrigger>[0];

/** `nsh-shadcn` `TabsTrigger` that propagates hover state to descendant `UiIcon`s. */
export function HoverTabsTrigger(props: HoverTabsTriggerProps) {
  const iconHover = createIconHover(() => Boolean(props.disabled));
  return (
    <TabsTrigger
      {...props}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>{props.children}</IconHoverScope>
    </TabsTrigger>
  );
}

export type HoverViewProps = ViewProps & { disabled?: boolean };

/** Interactive `View` trigger that propagates hover state to descendant `UiIcon`s. */
export function HoverView(props: HoverViewProps) {
  const iconHover = createIconHover(() => Boolean(props.disabled));
  return (
    <View
      {...props}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
    >
      <IconHoverScope hover={iconHover.hovered}>{props.children}</IconHoverScope>
    </View>
  );
}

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

function renderIconGlyph(
  props: UiIconProps,
  style?: StyleProp<ViewStyle>,
) {
  const inheritedHover = useIconHover();
  const rawClass = () => props.class ?? DEFAULT_ICON_CLASS;
  const kubaiHover = () =>
    resolveEffectiveIconHover(props.hover, props.motion, inheritedHover());
  const entry = () => ICONS[props.name];
  const isSvg = () => entry().kind === "svg";

  return (
    <If
      when={isSvg()}
      else={
        <View
          class={`${normalizeIconClass(rawClass())} items-center justify-center`}
          style={style}
        >
          <LineIcon
            icon={(() => {
              const current = entry();
              return current.kind === "kubai" ? current.icon : Plus;
            })()}
            size={resolveIconSizePx(rawClass())}
            strokeWidth={DEFAULT_STROKE_WIDTH}
            hover={kubaiHover()}
          />
        </View>
      }
    >
      <Image
        src={(() => {
          const current = entry();
          return current.kind === "svg" ? current.src : "";
        })()}
        importantForAccessibility="no"
        class={(() => {
          const current = entry();
          const base = rawClass();
          return current.kind === "svg" && current.preserveColor ? stripTintClasses(base) : base;
        })()}
        style={style}
      />
    </If>
  );
}

export function UiIcon(props: UiIconProps) {
  const hasMotion = "motion" in props;
  const hasRotate = "rotateDeg" in props;
  const hasRecycleKey = "recycleKey" in props;

  if (!hasMotion && !hasRotate) {
    return renderIconGlyph(props);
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

  return renderIconGlyph(props, motion.style);
}

export interface UiIconButtonProps {
  ref?: (el: ViewRef | null) => void;
  icon: IconName;
  iconMotion?: IconMotionPreset;
  accessibilityLabel: string;
  onPress?: () => void;
  disabled?: boolean;
  active?: boolean;
  expanded?: boolean;
  /** True when rendered inside a segmented track (`COMPACT_SEGMENT_TRACK_CLASS`) so active uses a raised thumb. */
  segment?: boolean;
  size?: "xs" | "sm" | "md";
  tone?: "default" | "primary" | "danger";
  class?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function UiIconButton(props: UiIconButtonProps) {
  const iconHover = createIconHover(() => Boolean(props.disabled));
  const iconToneClass = () => {
    if (props.tone === "primary") return "tint-sky-700 dark:tint-sky-300";
    if (props.tone === "danger") return "tint-red-600 dark:tint-red-400";
    if (props.active) return "tint-foreground";
    return "tint-muted-foreground";
  };

  return (
    <BaseButton
      ref={props.ref}
      disabled={props.disabled}
      selected={props.active}
      expanded={props.expanded}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={
        props.expanded !== undefined
          ? {
              selected: props.active,
              disabled: props.disabled,
              expanded: props.expanded,
            }
          : {
              selected: props.active,
              disabled: props.disabled,
            }
      }
      onPress={props.onPress}
      onMouseEnter={iconHover.onMouseEnter}
      onMouseLeave={iconHover.onMouseLeave}
      style={props.style}
      testID={props.testID}
      class={[
        "shrink-0 flex-row items-center justify-center rounded-md border-0 border-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring/50 transition active:opacity-80 disabled:opacity-35",
        props.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      classList={{
        "size-6": props.size === "xs" && props.segment !== true,
        "h-5 w-6 rounded-[5px]": props.size === "xs" && props.segment === true,
        "size-7": (props.size === "sm" || props.size === undefined) && props.segment !== true,
        "h-6 w-7 rounded-[5px]": (props.size === "sm" || props.size === undefined) && props.segment === true,
        "size-8": props.size === "md",
        "bg-sky-600/12 hover:bg-sky-600/20 dark:bg-sky-400/16 dark:hover:bg-sky-400/24":
          props.tone === "primary",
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
      <IconHoverScope hover={iconHover.hovered}>
        <UiIcon
          name={props.icon}
          motion={props.iconMotion}
          class={`shrink-0 ${props.size === "xs" ? "size-3" : "size-3.5"} ${iconToneClass()}`}
        />
      </IconHoverScope>
    </BaseButton>
  );
}
