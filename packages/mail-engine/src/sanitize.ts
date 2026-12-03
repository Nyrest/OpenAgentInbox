import sanitizeHtml from "sanitize-html";

export function sanitizeEmailHtml(html: string, resolveCid?: (cid: string) => string | undefined): string {
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "hr", "del", "ins", "sub", "sup"],
    allowedAttributes: {
      a: ["href", "title", "rel"],
      img: ["src", "alt", "width", "height"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: { img: [] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "iframe", "object", "embed", "svg", "math"],
    transformTags: {
      a: (tagName, attrs) => ({ tagName, attribs: { ...attrs, rel: "noreferrer noopener" } }),
      img: (tagName, attrs) => {
        let src: string | undefined;
        if (resolveCid && attrs.src?.toLowerCase().startsWith("cid:")) {
          try {
            src = resolveCid(decodeURIComponent(attrs.src.slice(4)).replace(/^<|>$/g, ""));
          } catch {
            // Ignore malformed CID encoding.
          }
        }
        if (!src || !/^\/(?![\/\\])[^\s\\]*$/.test(src)) {
          return { tagName: "span", attribs: {} };
        }
        return { tagName, attribs: { ...attrs, src } };
      },
    },
  });
}
