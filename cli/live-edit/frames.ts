/** How many frames the game has had. Whoever watches the game's frames counts it up: the live tool or a build's player. */
export const frames = { count: 0 };

/** In some versions of three.js a renderer's renderAsync() draws by itself. This makes it wait for the renderer and then call
 *  render(), as it does in the later ones, so that whoever watches render() sees every picture. */
export function throughRender(renderer: object) {
  const r = renderer as { renderAsync?(...what: unknown[]): Promise<void>; render(...what: unknown[]): unknown; init(): Promise<unknown>; _initialized?: boolean };
  if (!r.renderAsync || /\.render\s*\(/.test(String(r.renderAsync))) return;
  r.renderAsync = async function (this: typeof r, ...what) { if (this._initialized === false) await this.init(); this.render(...what); };
}
