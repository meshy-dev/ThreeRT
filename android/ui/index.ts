import { Library, type Boot, type ShellEvent } from "./library.ts";
import { view, type Pocket } from "./view.ts";
import { cover, decodeCovers } from "./art.ts";

// The shell and games have separate realms. Data crosses the Android bridge
// as JSON; the library never evaluates any code from the catalog.
const host = globalThis as typeof globalThis & {
  ui: Pocket;
  __boot: Boot;
  __shellEvent: (event: ShellEvent) => void;
  __androidPost: (request: string) => void;
  frame: () => void;
};

const library = new Library(host.__boot, request => host.__androidPost(JSON.stringify(request)));
let boot = host.__boot;
let tree: ReturnType<typeof view> | undefined;
// The layout follows the surface size, the second screen and the shown sources.
function rebuild(next: Partial<Boot>) {
  boot = { ...boot, ...next };
  tree?.dispose();
  tree = view(host.ui, boot, library);
  library.dirty = true;
}
// Tiles paint the titles' cover images, so the first layout waits for them to decode;
// a catalog that brings new ones lays out again once they are ready.
const decoded = decodeCovers(boot.catalog.coverImages);
decoded.then(() => rebuild({}));
host.addEventListener?.("resize", () => {
  if (boot.width === host.innerWidth && boot.height === host.innerHeight) return;
  rebuild({ width: host.innerWidth, height: host.innerHeight });
});
// The second screen, when present, follows the focused title and settings.
let reported = "";
// The native menu draws the same prints as the tiles. The boot lists the covers
// it lacks; it asks for them one at a time, from just after the first draw, so
// start-up never waits and the library still only renders when something changes.
let covers = [...(host.__boot.covers ?? [])];
function nextCover() {
  const slug = covers.shift();
  if (!slug) return;
  // An event can lay the library out before the images decode; the menu keeps a
  // cover for the session, so it is painted only once they have.
  decoded.then(() => cover(slug)).then(
    image => host.__androidPost(JSON.stringify({ type: "cover", slug, image })),
    error => { console.warn(`Cover ${slug}: ${error}`); nextCover(); },
  );
}
host.__shellEvent = event => {
  if (event.type === "cover") return nextCover();
  library.event(event);
  if (event.type === "layout" && event.dual !== !!boot.dual) rebuild({ dual: event.dual });
  else if (event.type === "catalog") {
    rebuild({ catalog: event.catalog });
    decodeCovers(event.catalog.coverImages).then(fresh => {
      if (fresh) rebuild({});
      // Posters that came or changed: the menu dropped its old prints of them.
      if (event.covers?.length) { covers = [...event.covers]; nextCover(); }
    });
  }
  // Touch mode drops the controller glyphs from the buttons: lay them out again.
  else if (event.type === "input") rebuild({ input: { capabilities: event.capabilities, mode: event.mode } });
};
host.frame = () => {
  if (!tree || !library.dirty) return;
  tree.draw();
  library.dirty = false;
  const focus = JSON.stringify(library.focus());
  if (focus !== reported) {
    reported = focus;
    host.__androidPost(focus);
  }
};
