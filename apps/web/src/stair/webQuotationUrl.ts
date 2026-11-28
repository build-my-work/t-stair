export function webQuotationUrl(
  source: { url: string; anchor?: { prefix: string; suffix: string } },
  text: string,
): string {
  const parts = text
    .split(/\n+/u)
    .map((part) => part.trim().replace(/\s+/gu, " "))
    .filter(Boolean);
  const first = parts[0];
  const last = parts.at(-1);
  if (!first || !last) return source.url;
  const encode = (value: string) => encodeURIComponent(value).replaceAll("-", "%2D");
  try {
    let selected: string;
    if (parts.length === 1 && first.length <= 512) {
      selected = encode(first);
    } else {
      const words = new Intl.Segmenter(undefined, { granularity: "word" });
      const termLimit = 72;
      const afterStart = words.segment(first).containing(termLimit);
      const beforeEnd = words.segment(last).containing(last.length - termLimit - 1);
      const start = first.slice(0, afterStart?.index).trimEnd();
      const end = last
        .slice(beforeEnd ? beforeEnd.index + beforeEnd.segment.length : 0)
        .trimStart();
      if (!start || !end) return source.url;
      selected = `${encode(start)},${encode(end)}`;
    }
    const prefix = source.anchor?.prefix ? `${encode(source.anchor.prefix)}-,` : "";
    const suffix = source.anchor?.suffix ? `,-${encode(source.anchor.suffix)}` : "";
    const url = new URL(source.url);
    url.hash = `${url.hash.split(":~:")[0] ?? ""}:~:text=${prefix}${selected}${suffix}`;
    return url.href;
  } catch {
    return source.url;
  }
}
