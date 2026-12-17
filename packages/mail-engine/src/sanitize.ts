import sanitizeHtml from "sanitize-html";

export type SanitizeEmailOptions = {
  allowRemoteImages?: boolean;
};

function isSafeRemoteImageUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//") || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function countRemoteImages(html: string): number {
  let count = 0;
  sanitizeHtml(html, {
    allowedTags: ["img"],
    allowedAttributes: { img: ["src"] },
    allowedSchemesByTag: { img: ["http", "https"] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "iframe", "object", "embed", "svg", "math"],
    transformTags: {
      img: (_tagName, attrs) => {
        if (isSafeRemoteImageUrl(attrs.src)) count += 1;
        return { tagName: "span", attribs: {} };
      },
    },
  });
  return count;
}

export function sanitizeEmailHtml(
  html: string,
  resolveCid?: (cid: string) => string | undefined,
  options: SanitizeEmailOptions = {},
): string {
  const allowRemoteImages = Boolean(options.allowRemoteImages);
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "hr", "del", "ins", "sub", "sup"],
    allowedAttributes: {
      a: ["href", "title", "rel", "target"],
      img: ["src", "alt", "width", "height", "referrerpolicy", "loading"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: { img: allowRemoteImages ? ["http", "https"] : [] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "iframe", "object", "embed", "svg", "math", "form", "input", "button", "select", "meta", "link", "base"],
    transformTags: {
      a: (tagName, attrs) => ({
        tagName,
        attribs: { ...attrs, target: "_blank", rel: "noreferrer noopener nofollow" },
      }),
      img: (tagName, attrs) => {
        let localSrc: string | undefined;
        if (resolveCid && attrs.src?.toLowerCase().startsWith("cid:")) {
          try {
            localSrc = resolveCid(decodeURIComponent(attrs.src.slice(4)).replace(/^<|>$/g, ""));
          } catch {
            // Ignore malformed CID encoding.
          }
        }
        if (localSrc && /^\/(?![\/\\])[^\s\\]*$/.test(localSrc)) {
          return {
            tagName,
            attribs: {
              ...(attrs.alt ? { alt: attrs.alt } : {}),
              ...(attrs.width ? { width: attrs.width } : {}),
              ...(attrs.height ? { height: attrs.height } : {}),
              src: localSrc,
              loading: "lazy",
            },
          };
        }
        if (allowRemoteImages) {
          const safeRemote = isSafeRemoteImageUrl(attrs.src);
          if (safeRemote) {
            return {
              tagName,
              attribs: {
                ...(attrs.alt ? { alt: attrs.alt } : {}),
                ...(attrs.width ? { width: attrs.width } : {}),
                ...(attrs.height ? { height: attrs.height } : {}),
                src: safeRemote,
                referrerpolicy: "no-referrer",
                loading: "lazy",
              },
            };
          }
        }
        return { tagName: "span", attribs: {} };
      },
    },
  });
}

export function emailHtmlText(html: string) {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {}, textFilter: text => text + " " })
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
}
