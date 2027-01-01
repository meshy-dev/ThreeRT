// LinkeDOM walks the whole document for every unsuccessful ID lookup. HUDs
// often ask for the same optional controls many times between structural edits.
export function installLookups(doc: Document, Observer: typeof MutationObserver) {
  const get = doc.getElementById, all = doc.querySelectorAll;
  const scoped = doc.createElement("div").querySelectorAll;
  const ids = new Map<string, HTMLElement | null>();
  const anchors = new Map<string, Element | null>();

  function added(node: Element) {
    // LinkeDOM reads the id property for getElementById, but selectors
    // use the attribute. A custom element can give them different values.
    if (ids.size) ids.delete(node.id);
    if (anchors.size) {
      const id = node.getAttribute("id");
      if (id) anchors.delete(id);
    }
  }

  // Only cache ID resolution. The descendants and their classes must be read
  // again on every call, and callers must always receive a new static NodeList.
  function invalidate(records: MutationRecord[]) {
    if (!ids.size && !anchors.size) return;
    let removed = false;
    for (const change of records) {
      if (change.type === "attributes") {
        ids.clear();
        anchors.clear();
        return;
      }
      // Replacing an unlabelled icon or a text node cannot introduce a
      // duplicate ID elsewhere. A moved subtree, however, can change order.
      for (const node of change.addedNodes) {
        if (node.nodeType !== 1 || !doc.contains(node)) continue;
        const el = node as Element;
        added(el);
        if (el.firstElementChild) {
          const walker = doc.createTreeWalker(el, 1);
          for (let child = walker.nextNode(); child; child = walker.nextNode()) added(child as Element);
        }
      }
      for (const node of change.removedNodes) if (node.nodeType === 1) removed = true;
    }
    if (removed) {
      // A detached subtree may itself have been edited since its removal.
      for (const [id, el] of ids) if (el && !doc.contains(el)) ids.delete(id);
      for (const [id, el] of anchors) if (el && !doc.contains(el)) anchors.delete(id);
    }
  }
  let active = true;
  let observer: MutationObserver | undefined;

  // A read can follow a write before the observer's microtask runs.
  function current() {
    if (!observer) {
      observer = new Observer(invalidate);
      observer.observe(doc, { attributes: true, attributeFilter: ["id"], childList: true, subtree: true });
    } else invalidate(observer.takeRecords());
    // Bound negative lookups too, e.g. a different object name each frame.
    if (ids.size + anchors.size >= 512) {
      ids.clear();
      anchors.clear();
    }
  }

  Object.defineProperties(doc, {
    getElementById: { configurable: true, writable: true, value: function getElementById(this: Document, id: string) {
      if (!active || this !== doc || typeof id !== "string" || !id || id.length > 256) return get.call(this, id);
      current();
      const saved = ids.get(id);
      if (saved !== undefined) return saved;
      const element = get.call(doc, id);
      ids.set(id, element);
      return element;
    } },
    querySelectorAll: { configurable: true, writable: true, value: function querySelectorAll(this: Document, selector: string) {
      // Only a single, unescaped ID followed by a descendant class. Validate
      // uniqueness with the selector engine itself (including template rules).
      const match = active && this === doc && typeof selector === "string" && selector.length <= 256 &&
        /^#([a-zA-Z_][\w-]*)[ \t\r\n\f]+(\.[a-zA-Z_][\w-]*)$/.exec(selector);
      if (!match) return all.call(this, selector);
      current();
      const id = match[1]!;
      let root = anchors.get(id);
      if (root === undefined) {
        const nodes = all.call(doc, "#" + id);
        root = nodes.length === 1 && nodes[0]!.localName !== "template" ? nodes[0]! : null;
        anchors.set(id, root);
      }
      // Document queries never invoke an override on the matched element.
      return root ? scoped.call(root, match[2]!) : all.call(doc, selector);
    } },
  });

  // A node moved straight from another LinkeDOM document can retain its
  // original owner. Its ID edits then bypass observers on this document.
  // Keep the original lookup semantics for the rest of that document's life.
  // importNode() reassigns owners and needs no special handling.
  return function beforeInsert(parent: Node, child: Node) {
    if (!active || !child?.ownerDocument || child.ownerDocument === doc) return;
    if (parent !== doc && parent.ownerDocument !== doc) return;
    active = false;
    observer?.disconnect();
    ids.clear();
    anchors.clear();
  };
}
