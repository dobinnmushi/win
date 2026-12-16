// 試験用: gi:// と resource:/// の読み込みを、何もしない偽物に差し替える（node で拡張のモジュールを読めるように）。positional-smoke.mjs が使う。
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('gi://') || spec.startsWith('resource:///')) return {url: 'stub:' + spec, shortCircuit: true};
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url.startsWith('stub:')) {
    const src = `
const mk = () => new Proxy(function(){}, {get:(t,k)=> k==='__esModule'?false : (k in t ? t[k] : mk()), construct:()=>mk(), apply:()=>mk()});
class Actor { constructor(o={}) { Object.assign(this, o); this.visible = o.visible ?? true; this.children=[]; this.handlers={}; this.clutter_text = {set_ellipsize(){}}; }
  connect(n,f){ this.handlers[n]=f; } add_child(c){ this.children.push(c); } destroy(){ this.destroyed=true; }
  get_preferred_width(){ return [0,40]; } get_preferred_height(){ return [0,50]; } set_position(x,y){ this.x=x; this.y=y; }
  set_size(){} set_width(){} show(){} hide(){} set_pivot_point(){} set_scale(){} destroy_all_children(){ this.children=[]; } }
export const Label = Actor, Widget = Actor;
export class Extension {}
export const BUTTON_PRIMARY = 1;
export const Settings = { get_default: () => ({double_click_time: 400}) };
export const EVENT_STOP = true, EVENT_PROPAGATE = false;
const def = new Proxy({Label: Actor, Widget: Actor, BoxLayout: Actor, Bin: Actor, Icon: Actor, BUTTON_PRIMARY: 1, Settings, EVENT_STOP, EVENT_PROPAGATE, get_monotonic_time: () => globalThis.__now ?? 0}, {get:(t,k)=> k in t ? t[k] : mk()});
export default def;
export const BackgroundManager = Actor; export const ensureActorVisibleInScrollView = () => {};
`;
    return {format: 'module', source: src, shortCircuit: true};
  }
  return next(url, ctx);
}
