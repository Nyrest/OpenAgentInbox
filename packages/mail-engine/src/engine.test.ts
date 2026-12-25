import { expect, test } from "bun:test";
import { once } from "node:events";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { composeMimeBytes, countRemoteImages, extractAttachmentText, mimeContentIdentity, nodeReadable, normalizeSubject, parseMime, sanitizeEmailHtml } from "./index";

test("MIME identity detects binary changes across split header boundaries", async () => {
  const header = Buffer.from("Message-ID: <same@example.org>\r\nFrom: a@example.org\r\n\r");
  const input = (byte: number) => [header, Buffer.from([10, 0]), Buffer.from([byte])];
  const first = await mimeContentIdentity(Readable.from(input(0xff)));
  expect(first.messageId).toBe("<same@example.org>");
  expect(first).toEqual(await mimeContentIdentity(Buffer.concat(input(0xff))));
  expect(first).not.toEqual(await mimeContentIdentity(Readable.from(input(0xfe))));
  expect(await mimeContentIdentity(Buffer.from("incomplete"))).not.toEqual(await mimeContentIdentity(Buffer.from("different")));
});

test("ID-less messages with identical bytes in the body retain their MIME interpretation", async () => {
  const raw = (encoding: string, type = "text/plain") => Buffer.from(
    `From: sender@example.org\r\nSubject: Hello\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\nSGVsbG8=`);
  expect((await parseMime(raw("base64"))).text).toBe("Hello");
  expect((await parseMime(raw("7bit"))).text).toBe("SGVsbG8=");
  const plain = await mimeContentIdentity(raw("7bit"));
  expect(plain).not.toEqual(await mimeContentIdentity(raw("base64")));
  expect(plain).not.toEqual(await mimeContentIdentity(raw("7bit", "text/html")));
});

test("destroying a Node adapter cancels a pending web read and releases its lock", async () => {
  const pulling = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const web = new ReadableStream<Uint8Array>({
    pull() {
      pulling.resolve();
      return new Promise<void>(() => {});
    },
    cancel() { cancelled.resolve(); },
  });
  const node = nodeReadable(web);
  node.resume();
  await pulling.promise;
  expect(web.locked).toBe(true);
  const closed = once(node, "close");
  node.destroy();
  await cancelled.promise;
  await closed;
  expect(web.locked).toBe(false);
});

test("streams attachments and preserves addresses, thread references, headers, and bodies", async () => {
  const bytes = await composeMimeBytes({
    from: { address: "writer@example.com", name: "Åsa" },
    to: [{ address: "reader@example.com" }],
    cc: [{ address: "copy@example.com" }],
    bcc: [{ address: "blind@example.com" }],
    keepBcc: true,
    replyTo: [{ address: "replies@example.com" }],
    messageId: "third@example.com",
    inReplyTo: "<second@example.com>",
    references: ["<first@example.com>", "<second@example.com>"],
    subject: "Re: FWD: Subject",
    text: "Message text",
    html: '<p>Message HTML</p><img src="cid:embedded">',
    headers: { "X-Trace": "trace-id" },
    attachments: [{ filename: "image.png", contentType: "image/png", cid: "embedded",
      content: Readable.from([Buffer.from([1, 2]), Buffer.from([3])]) }],
  });
  const attachments: [unknown, unknown, unknown][] = [];
  const result = await parseMime(bytes, async ({ filename, contentId, content }) => {
    const parts: Buffer[] = [];
    for await (const chunk of content) parts.push(Buffer.from(chunk));
    attachments.push([filename, contentId, [...Buffer.concat(parts)]]);
  });
  expect(result).toMatchObject({
    messageId: "<third@example.com>", inReplyTo: "<second@example.com>",
    references: ["<first@example.com>", "<second@example.com>"],
    from: [{ address: "writer@example.com", name: "Åsa" }], to: [{ address: "reader@example.com" }],
    cc: [{ address: "copy@example.com" }], bcc: [{ address: "blind@example.com" }], replyTo: [{ address: "replies@example.com" }],
    text: expect.stringContaining("Message text"), html: expect.stringContaining("cid:embedded"),
  });
  expect(result.headers).toContainEqual({ name: "X-Trace", value: "trace-id" });
  expect(result.date).toBeInstanceOf(Date);
  expect(attachments).toEqual([["image.png", "embedded", [1, 2, 3]]]);
  expect(normalizeSubject(result.subject)).toBe("subject");
});

test("excludes Bcc from submitted MIME and rejects header injection", async () => {
  const from = { address: "writer@example.com" };
  const raw = await composeMimeBytes({ from, subject: "Private", bcc: [{ address: "private@example.com" }] });
  expect((await parseMime(raw)).bcc).toEqual([]);
  await expect(composeMimeBytes({ from, subject: "", headers: { "X-Trace": "x\r\nBcc: private@example.com" } })).rejects.toThrow();
});

test("sanitizes executable markup, tracks no images, and resolves only same-origin CID paths", () => {
  const html = sanitizeEmailHtml(
    '<p onclick="send()">Hi</p><script>send()</script><object>bad</object><embed src=x><iframe>bad2</iframe>'
    + '<form action="https://phish.example"><input name="pw"><button>Go</button></form><base href="https://phish.example">'
    + '<a href="jav&#x61;script:evil()">js</a><a href="vbscript:a">vbs</a><a href="data:text/html,evil">data</a>'
    + '<a href="https://safe.example/doc">docs</a>'
    + '<img src="https://track.example.com/open"><img src="cid:good%40mail" onerror="bad()">'
    + '<img src="cid:outside"><img src="cid:bad%ZZ">',
    (cid) => cid === "good@mail" ? "/api/attachments/one?inline=1" : "//evil.example.com/image",
  );
  expect(html).toContain('<img src="/api/attachments/one?inline=1"');
  expect(html).toContain('target="_blank"');
  expect(html).toContain('rel="noreferrer noopener nofollow"');
  expect(html).not.toMatch(/script|object|embed|iframe|form|input|button|base|onclick|onerror|track\.example|evil\.example|phish\.example|send\(\)|bad2/i);
});

test("counts remote images and permits HTTPS images only when explicitly enabled", () => {
  const source = '<p>Preview</p><img src="https://cdn.example.com/banner.png" alt="Banner"><img src="http://cdn.example.com/pixel.gif"><img src="cid:inline1">';
  expect(countRemoteImages(source)).toBe(2);
  const blocked = sanitizeEmailHtml(source);
  expect(blocked).not.toContain("cdn.example.com");
  const allowed = sanitizeEmailHtml(source, undefined, { allowRemoteImages: true });
  expect(allowed).toContain('src="https://cdn.example.com/banner.png"');
  expect(allowed).toContain('referrerpolicy="no-referrer"');
  expect(allowed).toContain('loading="lazy"');
});

function examplePdf(): Buffer {
  const body = "BT /F1 18 Tf 38 100 Td (PDF fixture text) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 6\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(file + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

test("extracts real PDF and DOCX documents and handles malformed or excessive input", async () => {
  const zip = new JSZip();
  zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body><w:p><w:r><w:t>DOCX fixture text</w:t></w:r></w:p></w:body></w:document>`);
  zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>');
  const doc = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  expect(await extractAttachmentText(examplePdf(), { mimeType: "application/pdf" }))
    .toEqual({ status: "completed", text: "PDF fixture text" });
  expect(await extractAttachmentText(doc, { mimeType: "application/octet-stream", filename: "text.docx" }))
    .toEqual({ status: "completed", text: "DOCX fixture text" });
  expect(await extractAttachmentText(new TextEncoder().encode("a,b\n1,2"), { mimeType: "text/csv" }))
    .toEqual({ status: "completed", text: "a,b\n1,2" });
  expect(await extractAttachmentText(Buffer.from("not a PDF"), { mimeType: "application/pdf" }))
    .toEqual({ status: "failed", text: null });
  expect(await extractAttachmentText(Buffer.alloc(0), { mimeType: "text/plain", size: 50 * 1024 * 1024 }))
    .toEqual({ status: "unsupported", text: null });
});
