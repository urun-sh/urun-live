import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { chatText } from "../src/callChatText";

const link = (url: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;

describe("call chat text", () => {
  it("links only http(s) URLs, opener-free, ends them where the prose does, and escapes the rest", () => {
    const html = renderToStaticMarkup(
      <p>
        {chatText(
          'See https://en.wikipedia.org/wiki/Mesa_(programming_language)). Or (https://a.example/x?q=1&r=2), not javascript:alert(1) <b>"x"</b>',
        )}
      </p>,
    );
    expect(html).toBe(
      `<p>See ${link("https://en.wikipedia.org/wiki/Mesa_(programming_language)")}). Or (${link("https://a.example/x?q=1&amp;r=2")}), not javascript:alert(1) &lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>`,
    );
  });
});
