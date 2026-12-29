import { useEffect, useRef, useState } from "react";

/**
 * Opens the same-origin popup `name` while the calling component is mounted, with the page's
 * styles and `className` on its body, and returns that body to render into (a portal); null until
 * it opens, or when the browser blocks it. `onClose` hears the user close it. The desktop app lets
 * its popups through by name (desktop.ts).
 */
export function usePopup(name: string, className: string, onClose?: () => void): HTMLElement | null {
  const [body, setBody] = useState<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const popup = window.open("", name, "popup");
    if (!popup) return;
    const doc = popup.document;
    // The page's styles, by absolute address: the popup's own is about:blank.
    for (const style of document.querySelectorAll('link[rel="stylesheet"], style')) {
      const copy = style.cloneNode(true) as Element;
      if (style instanceof HTMLLinkElement) copy.setAttribute("href", style.href);
      doc.head.append(copy);
    }
    doc.body.className = className;
    setBody(doc.body);
    let closing = false;
    const closed = () => {
      if (!closing) closeRef.current?.();
    };
    popup.addEventListener("pagehide", closed);
    return () => {
      closing = true;
      popup.removeEventListener("pagehide", closed);
      popup.close();
      setBody(null);
    };
  }, [name, className]);

  return body;
}
