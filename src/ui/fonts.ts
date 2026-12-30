import chakraPetch500 from "../../assets/fonts/chakra-petch-500.woff2";
import chakraPetch600 from "../../assets/fonts/chakra-petch-600.woff2";
import chakraPetch700 from "../../assets/fonts/chakra-petch-700.woff2";
import ibmPlexSansVariable from "../../assets/fonts/ibm-plex-sans-variable.woff2";
import mapleMono400 from "../../assets/fonts/maple-mono-400.woff2";
import mapleMono500 from "../../assets/fonts/maple-mono-500.woff2";
import mapleMono600 from "../../assets/fonts/maple-mono-600.woff2";

// Retain every weight import so NSH registers all faces before the first frame.
export const BUNDLED_FONT_FAMILIES = {
  chakraPetch500,
  chakraPetch600,
  chakraPetch700,
  ibmPlexSansVariable,
  mapleMono400,
  mapleMono500,
  mapleMono600,
} as const;

export const UI_FONT_FAMILY =
  `"${ibmPlexSansVariable}", "IBM Plex Sans SC", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif`;

export const CODE_FONT_FAMILY =
  `"${mapleMono400}", ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace`;

export const HUD_FONT_FAMILY =
  `"${chakraPetch700}", "${ibmPlexSansVariable}", sans-serif`;

export const HUD_MEDIUM_FONT_FAMILY =
  `"${chakraPetch500}", "${chakraPetch700}", "${ibmPlexSansVariable}", sans-serif`;
