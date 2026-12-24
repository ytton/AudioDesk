export interface Searchable {
  label: string;
  keywords?: string;
  hint?: string;
}

/** 0 表示不匹配；名称开头 > 名称内 > 关键词 > 说明。多个词需全部命中。 */
export function matchScore(item: Searchable, query: string): number {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const label = item.label.toLowerCase();
  const keywords = (item.keywords ?? "").toLowerCase();
  const hint = (item.hint ?? "").toLowerCase();
  let total = 0;
  for (const word of words) {
    if (label.startsWith(word)) total += 100;
    else if (label.includes(word)) total += 60;
    else if (keywords.includes(word)) total += 30;
    else if (hint.includes(word)) total += 10;
    else return 0;
  }
  return total;
}

export function searchCommands<T extends Searchable>(items: T[], query: string, limit = 40): T[] {
  return items
    .map((item, index) => ({ item, index, score: matchScore(item, query) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((row) => row.item);
}
