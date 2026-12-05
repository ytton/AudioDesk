export function parsePrompt(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("|");
    if (i === -1) continue;
    map.set(t.slice(0, i).trim(), t.slice(i + 1));
  }
  return map;
}

export function renderPrompt(map: Map<string, string>): string {
  const lines = [...map.entries()].map(([k, v]) => `${k}|${v}`).sort();
  return lines.length ? `${lines.join("\n")}\n` : "";
}
