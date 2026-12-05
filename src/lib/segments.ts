export function splitSpeechText(text: string, maxChars = 220): string[] {
  const trimmed = text.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
  const pieces = trimmed.split(/(?<=[。！？!?；;.\n])/);
  const out: string[] = [];
  let buf = "";
  const pushBuf = () => {
    const value = buf.trim();
    if (value) out.push(value);
    buf = "";
  };
  for (const raw of pieces) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!buf) {
      if (piece.length <= maxChars) buf = piece;
      else {
        for (let i = 0; i < piece.length; i += maxChars) out.push(piece.slice(i, i + maxChars));
      }
      continue;
    }
    if ((buf + piece).length <= maxChars) buf += piece;
    else {
      pushBuf();
      if (piece.length <= maxChars) buf = piece;
      else {
        for (let i = 0; i < piece.length; i += maxChars) out.push(piece.slice(i, i + maxChars));
      }
    }
  }
  pushBuf();
  return out.length ? out : [trimmed];
}
