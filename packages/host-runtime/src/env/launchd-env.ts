function unescapeXml(value: string): string {
  return value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

// https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html
export function parseLaunchdPlistEnvironment(
  plistText: string,
): Readonly<Record<string, string>> {
  const sectionMatch = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/u.exec(
    plistText,
  );
  const body = sectionMatch?.[1];
  if (body === undefined) return {};
  const out: Record<string, string> = {};
  const pairRe = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/gu;
  for (const match of body.matchAll(pairRe)) {
    const rawKey = match[1];
    const rawVal = match[2];
    if (rawKey !== undefined && rawVal !== undefined) {
      out[unescapeXml(rawKey)] = unescapeXml(rawVal);
    }
  }
  return out;
}
