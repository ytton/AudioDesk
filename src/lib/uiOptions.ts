export const LANGUAGE_OPTIONS = [
  { value: "zh", label: "中文" },
  { value: "ja", label: "日语" },
  { value: "en-us", label: "English" },
  { value: "ko", label: "韩语" },
  { value: "yue", label: "粤语" },
  { value: "fr", label: "法语" },
  { value: "de", label: "德语" },
  { value: "es", label: "西班牙语" },
];

export function withCurrentOption(items: { value: string; label: string }[], current: string) {
  if (!current || items.some((item) => item.value === current)) return items;
  return [...items, { value: current, label: current }];
}
