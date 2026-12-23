// Complete device exchanges are meaningful only on the live stream. Keep
// offsets in the original stream so removing a query cannot shift the next delta.
function isCsiExchange(params: string, final: string): boolean {
  switch (final) {
    case "n": return true;
    case "R": return /^[?;0-9]*$/.test(params);
    case "c": return /^[?>=;0-9]*$/.test(params);
    case "p":
    case "y": return /^[?;0-9]*\$$/.test(params);
    case "q": return /^>[;0-9]*$/.test(params);
    case "u": return params.startsWith("?");
    default: return false;
  }
}

function isColorExchange(body: string): boolean {
  if (/^(10|11|12);\?/.test(body)) return true;
  if (/^(10|11|12);rgb:/i.test(body)) {
    // A short RGB setter changes the display. A full-width report is a reply.
    return !/^\d+;rgb:[a-f0-9]{1,4}\/[a-f0-9]{1,4}\/[a-f0-9]{1,4}$/i.test(body) ||
      /^\d+;rgb:[a-f0-9]{4}\/[a-f0-9]{4}\/[a-f0-9]{4}$/i.test(body);
  }
  if (!body.startsWith("4;") || !body.includes("?")) return false;
  const values = body.split(";").filter(Boolean);
  return values.length >= 3 && values.every((value, i) => i === 0 || i % 2 === 1 || value === "?");
}

export function terminalReplayText(text: string): string {
  const spans: string[] = [];
  let keep = 0;
  let at = 0;
  while (at < text.length) {
    const start = text.indexOf("\x1b", at);
    if (start < 0) break;
    const kind = text[start + 1];
    at = start + 1;
    if (kind !== "[" && kind !== "]" && kind !== "P") continue;
    const body = ++at;
    if (kind === "[") {
      while (at < text.length) {
        const byte = text.charCodeAt(at);
        if (byte === 27) break;
        at++;
        if (byte === 24 || byte === 26 || byte > 127) break;
        if (byte < 64 || byte > 126) continue;
        const params = text.slice(body, at - 1);
        if (isCsiExchange(params.replace(/[\x00-\x1f\x7f]/g, ""), text[at - 1]!)) {
          spans.push(text.slice(keep, start), params.replace(/[^\x00-\x0f]/g, ""));
          keep = at;
        }
        break;
      }
    } else {
      while (at < text.length) {
        const char = text[at]!;
        if (char === "\x1b" && text[at + 1] !== "\\") break;
        if (char !== "\x1b" && char !== "\x9c" && char !== "\x18" && char !== "\x1a" &&
            !(kind === "]" && char === "\x07")) {
          at++;
          continue;
        }
        const content = text.slice(body, at);
        at += char === "\x1b" ? 2 : 1;
        if (kind === "]" ? isColorExchange(content) : /^[01]?[$+][qr]/.test(content)) {
          spans.push(text.slice(keep, start));
          keep = at;
        }
        break;
      }
    }
  }
  // An unfinished query stays in the emulator parser until the live tail arrives.
  return keep ? spans.join("") + text.slice(keep) : text;
}
