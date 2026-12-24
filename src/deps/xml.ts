// A small reader for Maven's XML files (pom.xml, settings.xml): elements and text, without attributes.

export interface XmlNode {
  name: string;
  text: string;
  children: XmlNode[];
}

/** Far deeper than any real file; keeps a hostile one from costing time and memory. */
const MAX_DEPTH = 100;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, e: string) => ENTITIES[e]);

/** The document's root element, or undefined when the text isn't well formed (nothing is guessed from a broken file). */
export function parseXml(text: string): XmlNode | undefined {
  const doc: XmlNode = { name: '', text: '', children: [] };
  const open = [doc];
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/y;
  let at = 0;
  for (;;) {
    const top = open[open.length - 1];
    const lt = text.indexOf('<', at);
    top.text += decode(text.slice(at, lt < 0 ? undefined : lt));
    if (lt < 0) break;
    const skip = (opener: string, closer: string): number | undefined => {
      if (!text.startsWith(opener, lt)) return undefined;
      const end = text.indexOf(closer, lt + opener.length);
      return end < 0 ? -1 : end + closer.length;
    };
    const cdata = skip('<![CDATA[', ']]>');
    const past = cdata ?? skip('<!--', '-->') ?? skip('<?', '?>') ?? skip('<!', '>');
    if (past !== undefined) {
      if (past < 0) return undefined;
      if (cdata !== undefined) top.text += text.slice(lt + 9, past - 3);
      at = past;
      continue;
    }
    tag.lastIndex = lt;
    const m = tag.exec(text);
    if (!m) return undefined;
    at = tag.lastIndex;
    const name = m[2].slice(m[2].indexOf(':') + 1);
    if (m[1]) {
      if (open.length < 2 || top.name !== name) return undefined;
      open.pop();
      continue;
    }
    if (open.length > MAX_DEPTH) return undefined;
    const node: XmlNode = { name, text: '', children: [] };
    top.children.push(node);
    if (!m[3].endsWith('/')) open.push(node);
  }
  return open.length === 1 && doc.children.length === 1 ? doc.children[0] : undefined;
}

export const child = (n: XmlNode | undefined, name: string): XmlNode | undefined => n?.children.find((c) => c.name === name);
export const childText = (n: XmlNode | undefined, name: string): string | undefined => child(n, name)?.text.trim() || undefined;

/** Every element under `n`, with the names of the elements it is in, outermost first. */
export function* descendants(n: XmlNode): Generator<{ node: XmlNode; within: readonly string[] }> {
  const queue: { node: XmlNode; within: readonly string[] }[] = [{ node: n, within: [] }];
  for (let i = 0; i < queue.length; i++) {
    const { node, within } = queue[i];
    yield queue[i];
    const inner = [...within, node.name];
    for (const c of node.children) queue.push({ node: c, within: inner });
  }
}
