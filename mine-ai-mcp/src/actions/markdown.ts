export function unconfirmedCount(confirmed: boolean): string {
  return confirmed ? "" : " (the server had not confirmed this count within the deadline)";
}

export function markdownCodeBlock(value: string, language = "text"): string {
  const longestFence = Math.max(0, ...[...value.matchAll(/`+/g)].map(([fence]) => fence.length));
  const fence = "`".repeat(Math.max(3, longestFence + 1));
  return `${fence}${language}\n${value}\n${fence}`;
}
