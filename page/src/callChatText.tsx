import type { ReactNode } from "react";

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?'"\]}]+$/;

/** A URL as it ends in prose: trailing punctuation, and a `)` that closes no `(` in it, are not part of it. */
function trimUrl(raw: string): string {
  let url = raw.replace(TRAILING_PUNCTUATION, "");
  while (url.endsWith(")") && url.split("(").length < url.split(")").length) {
    url = url.slice(0, -1).replace(TRAILING_PUNCTUATION, "");
  }
  return url;
}

/**
 * A call chat message's text, with each http(s) URL a link that opens in a new tab of the caller's
 * own browser, never with the call page as its opener. Everything else, `javascript:` included,
 * stays text: React escapes it, and nothing is set as HTML.
 */
export function chatText(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const at = match.index;
    const url = trimUrl(match[0]);
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <a key={at} href={url} target="_blank" rel="noopener noreferrer">
        {url}
      </a>,
    );
    from = at + url.length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}
