// page.c: what the Rust side of a compiled page (runtime/crates/jsc/src/tsn_backend.rs) needs of tsn's C runtime, as
// plain functions. A value crosses as the runtime's own 64 bits (a double, or a tagged pointer).
//
// The collector moves young objects, and it pins what it finds on the stack. A value a native function was given or
// made is therefore kept in `held` until that function returns: Rust may put it in a Vec, where the scan cannot see it.
#ifndef TSN2_MULTI
#define TSN2_MULTI 1
#endif
#include "tsn2.h"
#include "tsn2_node.h"
#include <pthread.h>

#ifndef THREERT_TSN_ABI
#error "build.ts sets THREERT_TSN_ABI"
#endif

// The Rust side.
extern int threert_tsn_native(void *closure, TsnV self, size_t argc, const TsnV *argv, TsnV *out);
extern void threert_tsn_drop_native(void *closure);
extern void threert_tsn_drop_bytes(void *bytes, size_t len);
extern void threert_tsn_text(void *into, const char *utf8, size_t len);
extern void threert_tsn_uncaught(const char *utf8, size_t len);

// The program (build.ts renames its main).
extern int threert_tsn_program(int argc, char **argv, void *stack);

// ---- values held for native code ----
enum { OUTER = 4096 };   // outside of any native function: the last 4096
static TsnV *held;
static size_t held_len, held_cap, outer_at;
static unsigned depth;   // native functions on the stack
static TsnTmpRoots2 held_roots;

static TsnV keep(TsnV v) {
  if (TSN2_TOP(v) < TSN2_BIG) return v;   // numbers, undefined, null, booleans
  if (!depth) { held[outer_at++ % OUTER] = v; return v; }
  if (held_len == held_cap) {
    held_cap *= 2;
    held = (TsnV *)realloc(held, held_cap * sizeof *held);
    if (!held) tsn2_oom();
    held_roots.a = held;
  }
  held[held_len++] = v;
  held_roots.n = held_len;
  return v;
}
// The engines this stands in for ignore what a getter or a conversion throws when native code asks.
static TsnV quiet(TsnV v) { if (__builtin_expect(tsn2_pend, 0)) { tsn2_catch(); return TSN2_UNDEF; } return v; }

// ---- roots that outlive a call ----
typedef struct { TsnV v; uint32_t next; } Root;
static Root *roots;
static uint32_t roots_len, roots_cap, roots_free = UINT32_MAX;
static void roots_trace(void *d) { (void)d; for (uint32_t i = 0; i < roots_len; i++) tsn2_visit_v(&roots[i].v); }
uint32_t trt_root(TsnV v) {
  uint32_t i = roots_free;
  if (i != UINT32_MAX) roots_free = roots[i].next;
  else {
    if (roots_len == roots_cap) {
      roots_cap = roots_cap ? roots_cap * 2 : 256;
      roots = (Root *)realloc(roots, roots_cap * sizeof *roots);
      if (!roots) tsn2_oom();
    }
    i = roots_len++;
  }
  roots[i].v = v;
  return i;
}
TsnV trt_root_get(uint32_t i) { return keep(roots[i].v); }
void trt_unroot(uint32_t i) { roots[i].v = TSN2_UNDEF; roots[i].next = roots_free; roots_free = i; }

// ---- memory of the host's that goes with an object: a closure, the bytes of a buffer ----
typedef struct { void *object, *memory; size_t len; } Owned;   // len: SIZE_MAX for a closure
static Owned *owned;
static size_t owned_len, owned_cap, external, external_major;
static void owned_sweep(void) {
  size_t to = 0;
  for (size_t i = 0; i < owned_len; i++) {
    Owned o = owned[i];
    if (tsn2_gc_alive_p(o.object)) { o.object = tsn2_gc_fwd_of(o.object); owned[to++] = o; }
    else if (o.len == SIZE_MAX) threert_tsn_drop_native(o.memory);
    else { external -= o.len; threert_tsn_drop_bytes(o.memory, o.len); }
  }
  owned_len = to;
}
static void own(TsnV object, void *memory, size_t len) {
  if (owned_len == owned_cap) {
    owned_cap = owned_cap ? owned_cap * 2 : 1024;
    owned = (Owned *)realloc(owned, owned_cap * sizeof *owned);
    if (!owned) tsn2_oom();
  }
  owned[owned_len++] = (Owned){ tsn2_o(object), memory, len };
}

// ---- FinalizationRegistry ----
// tsn's own never calls back, as the language allows. A page's WebGPU objects hold memory of the GPU until it does
// (webgpu/js/webgpu.ts), so these methods take the place of its own. What is let go of is told after the page's microtasks.
typedef struct { void *target, *token; TsnV cleanup, value; } Watched;   // the first two are not kept alive by this
static Watched *watched, *lost;
static size_t watched_len, watched_cap, watched_whole, lost_len, lost_cap;
static void watch(Watched **list, size_t *len, size_t *cap, Watched w) {
  if (*len == *cap) {
    *cap = *cap ? *cap * 2 : 1024;
    *list = (Watched *)realloc(*list, *cap * sizeof w);
    if (!*list) tsn2_oom();
  }
  (*list)[(*len)++] = w;
}
static void watched_trace(void *d) {
  (void)d;
  for (size_t i = 0; i < watched_len; i++) { tsn2_visit_v(&watched[i].cleanup); tsn2_visit_v(&watched[i].value); }
  for (size_t i = 0; i < lost_len; i++) { tsn2_visit_v(&lost[i].cleanup); tsn2_visit_v(&lost[i].value); }
}
static void watched_sweep(void) {
  size_t to = 0;
  for (size_t i = 0; i < watched_len; i++) {
    Watched w = watched[i];
    if (!tsn2_gc_alive_p(w.target)) { watch(&lost, &lost_len, &lost_cap, w); continue; }
    w.target = tsn2_gc_fwd_of(w.target);
    w.token = w.token && tsn2_gc_alive_p(w.token) ? tsn2_gc_fwd_of(w.token) : NULL;
    watched[to++] = w;
  }
  watched_len = to;
}
static TsnV registry_register(struct TsnFn2 *self, TsnV t, int argc, const TsnV *argv) {
  TsnV done = tsn2_finregp_register(self, t, argc < 2 ? argc : 2, argv);   // (its checks)
  if (tsn2_pend || !tsn2_isobj(argv[0])) return done;
  void *token = argc > 2 && tsn2_isobj(argv[2]) ? tsn2_o(argv[2]) : NULL;
  watch(&watched, &watched_len, &watched_cap, (Watched){ tsn2_o(argv[0]), token, tsn2_this_finreg(t, "register")->cleanup, argc > 1 ? argv[1] : TSN2_UNDEF });
  return done;
}
static TsnV registry_unregister(struct TsnFn2 *self, TsnV t, int argc, const TsnV *argv) {
  tsn2_finregp_unregister(self, t, argc, argv);
  if (tsn2_pend || !tsn2_isobj(argv[0])) return tsn2_bool(false);
  void *token = tsn2_o(argv[0]);
  TsnV cleanup = tsn2_this_finreg(t, "unregister")->cleanup;
  size_t before = watched_len;
  for (size_t i = watched_len; i-- > 0;) if (watched[i].token == token && watched[i].cleanup == cleanup) watched[i] = watched[--watched_len];
  return tsn2_bool(watched_len < before);
}

// ---- compiled scripts and modules ----
typedef struct { char key[65]; char *name; TsnV run; } Unit;
static Unit *units;
static size_t units_len;
static TsnV json_parse = TSN2_UNDEF, json_stringify = TSN2_UNDEF;
static TsnHC2 *views[TSN2_EK_DV];

TsnV __tsn2_host_unit(TsnV key, TsnV name, TsnV run) {
  units = (Unit *)realloc(units, (units_len + 1) * sizeof *units);
  if (!units) tsn2_oom();
  Unit *u = &units[units_len];
  char *k = tsn2_str_cstr(tsn2_s(key));
  snprintf(u->key, sizeof u->key, "%s", k);
  free(k);
  u->name = tsn2_str_cstr(tsn2_s(name));
  u->run = run;
  units_len++;
  return TSN2_UNDEF;
}
TsnV __tsn2_host_global(void) { return tsn2_ov(tsn2_global); }
TsnV __tsn2_host_builtins(TsnV parse, TsnV stringify, TsnV constructors) {
  json_parse = parse;
  json_stringify = stringify;
  for (uint32_t i = 0; i < TSN2_EK_DV; i++) views[i] = tsn2_bytes_proto_h(tsn2_get_elem(constructors, tsn2_num(i)));
  return TSN2_UNDEF;
}
static void units_trace(void *d) {
  (void)d;
  for (size_t i = 0; i < units_len; i++) tsn2_visit_v(&units[i].run);
  tsn2_visit_v(&json_parse); tsn2_visit_v(&json_stringify);
}

static bool uncaught(TsnV v, TsnV promise, int origin) {
  (void)promise;
  if (origin == 2) return true;   // (the program is not ending)
  TsnBuf2 b = {0};
  TsnV text = tsn2_tostr(v);
  if (tsn2_pend) tsn2_catch(); else tsn2_str_utf8out(&b, tsn2_s(text));
  threert_tsn_uncaught(b.p, b.n);
  free(b.p);
  return true;
}
static void drain(void) {
  if (tsn2_pend) uncaught(tsn2_catch(), TSN2_UNDEF, 0);
  tsn2_ticks_and_rejections();
  if (tsn2_pend) uncaught(tsn2_catch(), TSN2_UNDEF, 0);
  // An object that outlived its first collections goes with a whole one, and a page that makes little garbage hardly has any.
  if (watched_len > watched_whole + 8192) { tsn2_gc_collect(true); watched_whole = watched_len; }
  while (lost_len) {
    Watched w = lost[--lost_len];
    tsn2_call(w.cleanup, TSN2_UNDEF, 1, &w.value);
    if (tsn2_pend) uncaught(tsn2_catch(), TSN2_UNDEF, 0);
  }
}

// Starts the program: its built-in modules, then the table of units. The stack is scanned to its very top: the host may
// call in from any frame of this thread.
int trt_start(void) {
  static bool started;
  if (started) return 0;
  started = true;
  held_cap = 2 * OUTER;
  held_len = OUTER;
  held = (TsnV *)calloc(held_cap, sizeof *held);
  if (!held) tsn2_oom();
  held_roots = (TsnTmpRoots2){ NULL, held, held_len };
  tsn2_gc.tmps = &held_roots;
  tsn2_gc_tracer(roots_trace, NULL);
  tsn2_gc_tracer(units_trace, NULL);
  tsn2_gc_tracer(watched_trace, NULL);
  static char *argv[] = { "threert", NULL };
  // JSON.stringify and Error.stack read an uncaught error's own report from the hook, not from an exit.
  tsn2_uncaught_hook = uncaught;
  int rc = threert_tsn_program(1, argv, pthread_get_stackaddr_np(pthread_self()));
  tsn2_uncaught_hook = uncaught;   // (process.on would take it)
  tsn2_gc_after_mark(owned_sweep);
  tsn2_gc_after_mark(watched_sweep);
  (tsn2_defn_over)(tsn2_finreg_proto, "register", registry_register);
  (tsn2_defn_over)(tsn2_finreg_proto, "unregister", registry_unregister);
  drain();
  tsn2_flush();
  // Young garbage is collected between two calls of the host, when the stack is nearly empty, unless it grows a lot.
  tsn2_turn_on = true;
  tsn2_turn_slack = 16u << 20;
  return rc == 0 && units_len;
}

// ---- making values ----
TsnV trt_global(void) { return tsn2_ov(tsn2_global); }
TsnV trt_str(const char *p, size_t n) { return keep(tsn2_sv(tsn2_str_utf8(p, n))); }
TsnV trt_str16(const uint16_t *p, size_t n) { return keep(tsn2_sv(tsn2_str16(p, n))); }
TsnV trt_object(void) { return keep(tsn2_ov(tsn2_obj_alloc(tsn2_hc_root(8)))); }
TsnV trt_array(const TsnV *v, size_t n) { return keep(tsn2_new_arr((uint32_t)n, v)); }
TsnV trt_error(const char *p, size_t n) {
  TsnV text = tsn2_sv(tsn2_str_utf8(p, n));
  return keep(tsn2_mk_error(TSN2_E_ERROR, text, TSN2_UNDEF, NULL));
}
TsnV trt_json(const char *p, size_t n) {
  TsnV text = tsn2_sv(tsn2_str_utf8(p, n));
  return keep(quiet(tsn2_call(json_parse, TSN2_UNDEF, 1, &text)));
}

static TsnV native(TsnFn2 *f, TsnV self, int argc, const TsnV *argv) {
  size_t at = held_len;
  TsnV out = TSN2_UNDEF;
  depth++;
  int failed = threert_tsn_native((void *)(uintptr_t)tsn2_d(f->env[0]), self, (size_t)argc, argv, &out);
  depth--;
  held_len = at;
  held_roots.n = at;
  if (__builtin_expect(failed, 0)) { tsn2_throw(out, NULL); return TSN2_UNDEF; }
  return out;
}
TsnV trt_function(void *closure) {
  TsnV env = tsn2_num((double)(uintptr_t)closure);
  TsnV f = tsn2_closure_cv(native, NULL, "", 1, &env);
  own(f, closure, SIZE_MAX);
  return keep(f);
}

// kinds: TypedArrayType of JavaScriptCore's C API
static const uint8_t ek_of[] = { TSN2_EK_I8, TSN2_EK_I16, TSN2_EK_I32, TSN2_EK_U8, TSN2_EK_U8C, TSN2_EK_U16, TSN2_EK_U32, TSN2_EK_F32, TSN2_EK_F64, 0xff, 0xff, TSN2_EK_BI64, TSN2_EK_BU64 };
static const uint8_t kind_of[] = { 0, 3, 4, 1, 5, 2, 6, 7, 8, 11, 12 };
TsnV trt_typed(uint32_t kind, size_t len, const uint8_t *bytes, size_t n) {
  uint32_t ek = kind < sizeof ek_of ? ek_of[kind] : 0xff;
  if (ek == 0xff) return TSN2_UNDEF;
  TsnV v = tsn2_ta_alloc(views[ek], ek, len);
  if (tsn2_pend) { tsn2_catch(); return TSN2_UNDEF; }
  size_t room = tsn2_ta_bytes(tsn2_ta(v));
  if (n) memcpy(tsn2_ta_ptr(tsn2_ta(v)), bytes, n < room ? n : room);
  return keep(v);
}
// An ArrayBuffer over the host's own bytes, given back when the page has let go of it.
TsnV trt_buffer(uint8_t *bytes, size_t len) {
  TsnAB2 *a = (TsnAB2 *)tsn2_bytes_obj(sizeof(TsnAB2));
  a->hc = tsn2_abuf_hc; a->s0 = TSN2_UNDEF; a->p = bytes; a->len = len;
  TsnV v = keep(tsn2_ov((TsnObj2 *)a));
  own(v, bytes, len);
  external += len;
  // The collector does not count these: have it look again once they have doubled.
  if (external > external_major + (64u << 20) && external > 2 * external_major) { tsn2_gc_collect(true); external_major = external; }
  return v;
}

// ---- reading values ----
// 0 undefined, 1 null, 2 boolean, 3 number, 4 string, 5 object, 6 symbol, 7 BigInt (JSType of JavaScriptCore's C API)
uint32_t trt_kind(TsnV v) {
  if (tsn2_isnum(v)) return 3;
  switch (TSN2_TOP(v)) {
    case TSN2_STR: return 4;
    case TSN2_SYM: return 6;
    case TSN2_BIG: return 7;
    case TSN2_SPECIAL: return v == TSN2_NULL ? 1 : v == TSN2_TRUE || v == TSN2_FALSE ? 2 : 0;
    default: return 5;
  }
}
bool trt_is_array(TsnV v) { bool is = tsn2_isarray_spec(v); quiet(v); return is; }
bool trt_is_function(TsnV v) { return tsn2_iscallable(v); }
bool trt_truthy(TsnV v) { return tsn2_truthy(v); }
double trt_num(TsnV v) { double d = tsn2_tonum(v); if (tsn2_pend) { tsn2_catch(); return NAN; } return d; }
static bool text_of(TsnV v, TsnV *out) {
  *out = keep(tsn2_tostr(v));
  if (tsn2_pend) { tsn2_catch(); return false; }
  return tsn2_isstr(*out);
}
void trt_text(TsnV v, void *into) {
  TsnV s;
  if (!text_of(v, &s)) return;
  uint32_t off;
  TsnStr2 *f = tsn2_flat_at(tsn2_s(s), &off);
  size_t n = tsn2_s(s)->len;
  if (f->kind == TSN2_S1 && tsn2_ascii_run(tsn2_s1p(f) + off, 0, n) == n) { threert_tsn_text(into, (const char *)tsn2_s1p(f) + off, n); return; }
  TsnBuf2 b = {0};
  tsn2_str_utf8out(&b, tsn2_s(s));
  threert_tsn_text(into, b.p, b.n);
  free(b.p);
}
// UTF-16 units: how many, and (with room for them) what they are
size_t trt_text16(TsnV v, uint16_t *out, size_t room) {
  TsnV s;
  if (!text_of(v, &s)) return 0;
  uint32_t off;
  TsnStr2 *f = tsn2_flat_at(tsn2_s(s), &off);
  size_t n = tsn2_s(s)->len;
  if (out) for (size_t i = 0; i < n && i < room; i++) out[i] = tsn2_cu(f, off + (uint32_t)i);
  return n;
}
bool trt_to_json(TsnV v, void *into) {
  TsnV text = tsn2_call(json_stringify, TSN2_UNDEF, 1, &v);
  if (tsn2_pend) { tsn2_catch(); return false; }
  if (!tsn2_isstr(text)) return false;
  trt_text(text, into);
  return true;
}
TsnV trt_get(TsnV o, const char *k, size_t n) {
  if (!tsn2_isobj(o) && !tsn2_isstr(o)) return TSN2_UNDEF;
  return keep(quiet(tsn2_get_elem(o, tsn2_sv(tsn2_intern(k, n)))));
}
void trt_set(TsnV o, const char *k, size_t n, TsnV v) {
  if (!tsn2_isobj(o)) return;
  tsn2_set_elem(o, tsn2_sv(tsn2_intern(k, n)), v);
  quiet(v);
}
TsnV trt_at(TsnV o, uint32_t i) { return tsn2_isobj(o) || tsn2_isstr(o) ? keep(quiet(tsn2_get_elem(o, tsn2_num(i)))) : TSN2_UNDEF; }
void trt_set_at(TsnV o, uint32_t i, TsnV v) { if (tsn2_isobj(o)) { tsn2_set_elem(o, tsn2_num(i), v); quiet(v); } }

// 0: neither; 1: a view (typed array or DataView); 2: an ArrayBuffer. `*bytes` is NULL for a detached one.
uint32_t trt_bytes(TsnV v, uint8_t **bytes, size_t *len) {
  static uint8_t none[8];
  bool view = tsn2_is_bytes(v);
  if (!view && !tsn2_is_abuf(v)) return 0;
  TsnAB2 *a = tsn2_abuf(view ? tsn2_ta(v)->ab : v);
  *len = 0;
  *bytes = NULL;
  if (!a->detached) {
    *len = view ? tsn2_ta_bytes(tsn2_ta(v)) : a->len;
    *bytes = *len ? a->p + (view ? tsn2_ta(v)->off : 0) : none;
  }
  return view ? 1 : 2;
}
uint32_t trt_typed_kind(TsnV v) {
  if (tsn2_is_abuf(v)) return 9;
  if (!tsn2_is_bytes(v)) return 10;
  uint32_t ek = tsn2_ta(v)->ek;
  return ek < sizeof kind_of ? kind_of[ek] : 10;
}

// ---- running ----
static unsigned entered;
// 0: `*out` is the result; 1: `*out` is what was thrown
int trt_call(TsnV f, TsnV self, size_t argc, const TsnV *argv, TsnV *out) {
  entered++;
  TsnV r = tsn2_call(f, self, (int)argc, argv);
  int threw = tsn2_pend;
  *out = keep(threw ? tsn2_catch() : r);
  // As the outermost call of the C API does: the page's microtasks run before the host goes on.
  if (--entered == 0 && !depth) drain();
  return threw;
}
// -1: no unit has this digest
int trt_run(const char *key, TsnV *out) {
  for (size_t i = 0; i < units_len; i++)
    if (!strcmp(units[i].key, key)) return trt_call(units[i].run, TSN2_UNDEF, 0, NULL, out);
  return -1;
}
TsnV trt_unit(const char *key) {
  for (size_t i = 0; i < units_len; i++) if (!strcmp(units[i].key, key)) return keep(units[i].run);
  return TSN2_UNDEF;
}
size_t trt_units(void) { return units_len; }
const char *trt_unit_name(size_t i, const char **key) { *key = units[i].key; return units[i].name; }
void trt_gc(bool major) { tsn2_gc_collect(major); }

typedef struct { uint64_t minor, major, minor_ns, major_ns, max_minor_ns, max_major_ns, live, allocated, external; } Stats;
void trt_stats(Stats *s) {
  *s = (Stats){ tsn2_gc.n_minor, tsn2_gc.n_major, tsn2_gc.ns_minor, tsn2_gc.ns_major, tsn2_gc.max_minor, tsn2_gc.max_major, tsn2_gc.used, tsn2_gc.alloc_bytes, external };
}
