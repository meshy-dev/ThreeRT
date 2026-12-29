//! A page compiled ahead of time, behind the same handle/context API as `pocket_guest_jsc::jsc`.
//!
//! `tools/tsn/build.ts` turns the scripts a host evaluates and the modules a package loads into one static library of
//! machine code (`THREERT_TSN_PAGE`, see build.rs), with tsn's runtime for the values and the collector, and
//! `tools/tsn/page.c` for the functions below. Nothing is compiled at run time: `eval` finds the unit made from exactly the
//! source it is given, by SHA-256, and a source that is not part of the build is an error.
//!
//! The program is the process's: it has one global object, runs on the thread that made its context, and cannot be started
//! again. A second [`Context`] is inert: `eval` in it says why.
use std::cell::Cell;
use std::ffi::{CStr, c_char, c_int, c_void};
use std::fmt::Write;
use std::sync::atomic::{AtomicBool, Ordering};

use sha2::{Digest, Sha256};

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JSType {
    Undefined = 0,
    Null,
    Boolean,
    Number,
    String,
    Object,
    Symbol,
    BigInt,
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypedArrayType {
    Int8 = 0,
    Int16,
    Int32,
    Uint8,
    Uint8Clamped,
    Uint16,
    Uint32,
    Float32,
    Float64,
    ArrayBuffer,
    None,
    BigInt64,
    BigUint64,
}

/// What the collector has done and holds. Times are measured when `TSN2_GC_STATS` is in the environment.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Stats {
    pub minor: u64,
    pub major: u64,
    pub minor_ns: u64,
    pub major_ns: u64,
    pub max_minor_ns: u64,
    pub max_major_ns: u64,
    pub live: u64,
    pub allocated: u64,
    pub external: u64,
}

// tools/tsn/page.c
unsafe extern "C" {
    fn trt_start() -> c_int;
    fn trt_global() -> u64;
    fn trt_str(p: *const u8, n: usize) -> u64;
    fn trt_str16(p: *const u16, n: usize) -> u64;
    fn trt_object() -> u64;
    fn trt_array(v: *const Value, n: usize) -> u64;
    fn trt_error(p: *const u8, n: usize) -> u64;
    fn trt_json(p: *const u8, n: usize) -> u64;
    fn trt_function(closure: *mut c_void) -> u64;
    fn trt_typed(kind: u32, len: usize, bytes: *const u8, n: usize) -> u64;
    fn trt_buffer(bytes: *mut u8, len: usize) -> u64;
    fn trt_root(v: u64) -> u32;
    fn trt_root_get(root: u32) -> u64;
    fn trt_unroot(root: u32);
    fn trt_kind(v: u64) -> u32;
    fn trt_is_array(v: u64) -> bool;
    fn trt_is_function(v: u64) -> bool;
    fn trt_truthy(v: u64) -> bool;
    fn trt_num(v: u64) -> f64;
    fn trt_text(v: u64, into: *mut c_void);
    fn trt_text16(v: u64, out: *mut u16, room: usize) -> usize;
    fn trt_to_json(v: u64, into: *mut c_void) -> bool;
    fn trt_get(o: u64, k: *const u8, n: usize) -> u64;
    fn trt_set(o: u64, k: *const u8, n: usize, v: u64);
    fn trt_at(o: u64, i: u32) -> u64;
    fn trt_set_at(o: u64, i: u32, v: u64);
    fn trt_bytes(v: u64, bytes: *mut *mut u8, len: *mut usize) -> u32;
    fn trt_typed_kind(v: u64) -> u32;
    fn trt_call(f: u64, this: u64, argc: usize, argv: *const Value, out: *mut u64) -> c_int;
    fn trt_run(key: *const c_char, out: *mut u64) -> c_int;
    fn trt_unit(key: *const c_char) -> u64;
    fn trt_units() -> usize;
    fn trt_unit_name(i: usize, key: *mut *const c_char) -> *const c_char;
    fn trt_gc(major: bool);
    fn trt_stats(s: *mut Stats);
}

// tsn's values (rt/tsn2.h): a double is itself; anything else has one of these in its upper 16 bits.
const SPECIAL: u64 = 0xfff9;
const BIG: u64 = 0xfffa;
const UNDEFINED: u64 = SPECIAL << 48 | 1;
const NULL: u64 = SPECIAL << 48 | 2;
const FALSE: u64 = SPECIAL << 48 | 3;
const TRUE: u64 = SPECIAL << 48 | 4;

type NativeFn = Box<dyn Fn(Ctx, Value, &[Value]) -> NativeResult>;

#[unsafe(no_mangle)]
unsafe extern "C" fn threert_tsn_native(closure: *mut c_void, this: u64, argc: usize, argv: *const Value, out: *mut u64) -> c_int {
    // SAFETY: `closure` is the box `Ctx::function` leaked, which lives as long as its function object; the program keeps
    // `argv` for the length of the call.
    unsafe {
        let f = &*closure.cast::<NativeFn>();
        let args = if argc == 0 { &[] } else { std::slice::from_raw_parts(argv, argc) };
        let (v, failed) = match f(Ctx(true), Value(this), args) {
            Ok(v) => (v, 0),
            Err(message) => (Ctx(true).error(&message), 1),
        };
        *out = v.0;
        failed
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn threert_tsn_drop_native(closure: *mut c_void) {
    // SAFETY: from `Ctx::function`, once, when the function object is gone.
    drop(unsafe { Box::from_raw(closure.cast::<NativeFn>()) });
}
#[unsafe(no_mangle)]
unsafe extern "C" fn threert_tsn_drop_bytes(bytes: *mut u8, len: usize) {
    // SAFETY: from `Ctx::array_buffer`, once, when the ArrayBuffer is gone.
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes, len)) });
}
#[unsafe(no_mangle)]
unsafe extern "C" fn threert_tsn_text(into: *mut c_void, utf8: *const u8, len: usize) {
    if len > 0 {
        // SAFETY: `into` is the String its caller passed; the bytes are valid for the length of the call.
        let (into, text) = unsafe { (&mut *into.cast::<String>(), std::slice::from_raw_parts(utf8, len)) };
        into.push_str(&String::from_utf8_lossy(text));
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn threert_tsn_uncaught(utf8: *const u8, len: usize) {
    let mut text = String::new();
    // SAFETY: as above.
    unsafe { threert_tsn_text((&raw mut text).cast(), utf8, len) };
    eprintln!("[page] uncaught {text}");
}

/// ECMAScript ToInt32: NaN and infinities are 0, other numbers truncate and wrap modulo 2^32.
pub fn to_int32(n: f64) -> i32 {
    if !n.is_finite() {
        return 0;
    }
    let t = n.trunc();
    if t >= i32::MIN as f64 && t <= i32::MAX as f64 {
        return t as i32;
    }
    t.rem_euclid(4294967296.0) as u64 as u32 as i32
}

/// A JS string owned by native code.
pub struct JsString(Vec<u16>);
impl JsString {
    pub fn new(s: &str) -> Self {
        JsString(s.encode_utf16().collect())
    }
    pub fn from_utf16(u: &[u16]) -> Self {
        JsString(u.to_vec())
    }
    pub fn utf16(&self) -> &[u16] {
        &self.0
    }
    #[allow(clippy::inherent_to_string)]
    pub fn to_string(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }
    /// UTF-8 with each unpaired surrogate as three U+FFFD (as `pocket_guest_jsc` has it).
    pub fn to_string_wtf8_lossy(&self) -> String {
        let mut out = String::with_capacity(self.0.len());
        for unit in char::decode_utf16(self.0.iter().copied()) {
            match unit {
                Ok(ch) => out.push(ch),
                Err(_) => out.push_str("\u{fffd}\u{fffd}\u{fffd}"),
            }
        }
        out
    }
}

/// A borrowed context handle: the program's (true), or an inert one.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Ctx(bool);

/// A value handle. It stays valid until the native function it was given to or made in returns; outside of any, until 4096
/// more have been made. A value kept across calls is wrapped in [`Persistent`].
#[repr(transparent)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Value(u64);

pub type NativeResult = Result<Value, String>;

/// Why a context is inert.
fn inert() -> &'static str {
    if BROKEN.load(Ordering::SeqCst) {
        "the compiled page threw as it started (the log has it, after \"[page] uncaught\")"
    } else {
        "a page compiled ahead of time runs once in a process, on one thread: this is another one"
    }
}

fn key(source: &str) -> [u8; 65] {
    let mut hex = [0; 65];
    for (i, byte) in Sha256::digest(source.as_bytes()).iter().enumerate() {
        for (j, digit) in [byte >> 4, byte & 15].into_iter().enumerate() {
            hex[2 * i + j] = b"0123456789abcdef"[digit as usize];
        }
    }
    hex
}

/// The table's names and digests.
fn units() -> String {
    let mut text = String::new();
    for i in 0..unsafe { trt_units() } {
        let mut key = std::ptr::null();
        // SAFETY: both strings are the table's and stay.
        let (name, key) = unsafe { let name = trt_unit_name(i, &mut key); (CStr::from_ptr(name), CStr::from_ptr(key)) };
        let _ = write!(text, "{}{} ({})", if i > 0 { ", " } else { "" }, name.to_string_lossy(), &key.to_string_lossy()[..12]);
    }
    text
}

impl Ctx {
    pub fn global(self) -> Value {
        // SAFETY (here and below): `self.0` is only true for the program that is running, on its thread.
        Value(if self.0 { unsafe { trt_global() } } else { UNDEFINED })
    }
    #[inline(always)]
    pub fn undefined(self) -> Value {
        Value(UNDEFINED)
    }
    #[inline(always)]
    pub fn null(self) -> Value {
        Value(NULL)
    }
    #[inline(always)]
    pub fn bool(self, b: bool) -> Value {
        Value(if b { TRUE } else { FALSE })
    }
    #[inline(always)]
    pub fn num(self, n: f64) -> Value {
        // (A NaN with other bits could read as a tag.)
        Value(if n.is_nan() { 0x7ff8 << 48 } else { n.to_bits() })
    }
    #[inline(always)]
    pub fn int32(self, n: i32) -> Value {
        Value((n as f64).to_bits())
    }
    pub fn str(self, s: &str) -> Value {
        Value(if self.0 { unsafe { trt_str(s.as_ptr(), s.len()) } } else { UNDEFINED })
    }
    pub fn str_utf16(self, s: &[u16]) -> Value {
        Value(if self.0 { unsafe { trt_str16(s.as_ptr(), s.len()) } } else { UNDEFINED })
    }
    /// Parse JSON into a JS value (undefined if it is not JSON).
    pub fn json(self, s: &str) -> Value {
        Value(if self.0 { unsafe { trt_json(s.as_ptr(), s.len()) } } else { UNDEFINED })
    }
    pub fn error(self, msg: &str) -> Value {
        Value(if self.0 { unsafe { trt_error(msg.as_ptr(), msg.len()) } } else { UNDEFINED })
    }
    pub fn object(self) -> Value {
        Value(if self.0 { unsafe { trt_object() } } else { UNDEFINED })
    }
    pub fn array(self, items: &[Value]) -> Value {
        Value(if self.0 { unsafe { trt_array(items.as_ptr(), items.len()) } } else { UNDEFINED })
    }
    pub fn function(self, f: impl Fn(Ctx, Value, &[Value]) -> NativeResult + 'static) -> Value {
        if !self.0 {
            return self.undefined();
        }
        let f: Box<NativeFn> = Box::new(Box::new(f));
        Value(unsafe { trt_function(Box::into_raw(f).cast()) })
    }
    /// A fresh typed array of `len` elements, filled from `bytes` (which must be exactly the byte size).
    pub fn typed_array(self, t: TypedArrayType, len: usize, bytes: &[u8]) -> Value {
        Value(if self.0 { unsafe { trt_typed(t as u32, len, bytes.as_ptr(), bytes.len()) } } else { UNDEFINED })
    }
    /// A new ArrayBuffer that takes ownership of `bytes` without copying them.
    pub fn array_buffer(self, bytes: Vec<u8>) -> Value {
        if !self.0 {
            return self.undefined();
        }
        let bytes = bytes.into_boxed_slice();
        let len = bytes.len();
        Value(unsafe { trt_buffer(Box::into_raw(bytes).cast(), len) })
    }

    /// Runs the unit compiled from exactly this source.
    pub fn eval(self, src: &str, url: &str) -> NativeResult {
        if !self.0 {
            return Err(format!("{url}: {}", inert()));
        }
        let key = key(src);
        let mut out = UNDEFINED;
        match unsafe { trt_run(key.as_ptr().cast(), &mut out) } {
            0 => Ok(Value(out)),
            1 => Err(self.describe(Value(out))),
            _ => Err(Self::unknown(url, &key)),
        }
    }
    /// The function a module of this source was compiled to, or why there is none.
    pub fn compiled(self, src: &str, url: &str) -> NativeResult {
        if !self.0 {
            return Err(format!("{url}: {}", inert()));
        }
        let key = key(src);
        match Value(unsafe { trt_unit(key.as_ptr().cast()) }) {
            Value(UNDEFINED) => Err(Self::unknown(url, &key)),
            f => Ok(f),
        }
    }
    fn unknown(url: &str, key: &[u8; 65]) -> String {
        let key = std::str::from_utf8(&key[..64]).unwrap_or_default();
        let text = format!("{url} (SHA-256 {key}) is not part of this build, which has {}", units());
        eprintln!("[page] {text}");
        text
    }

    /// `message\nstack` for an exception value.
    pub fn describe(self, e: Value) -> String {
        let msg = e.to_string(self);
        if e.is_object(self) {
            let stack = e.get(self, "stack");
            if !stack.is_undefined(self) {
                let st = stack.to_string(self);
                if !st.is_empty() {
                    // (the stack starts with the message, as V8's does)
                    return if st.starts_with(&msg) { st } else { format!("{msg}\n{st}") };
                }
            }
        }
        msg
    }

    pub fn call(self, f: Value, this: Option<Value>, args: &[Value]) -> NativeResult {
        if !self.0 {
            return Err(inert().into());
        }
        let mut out = UNDEFINED;
        let threw = unsafe { trt_call(f.0, this.map_or(UNDEFINED, |t| t.0), args.len(), args.as_ptr(), &mut out) };
        if threw != 0 { Err(self.describe(Value(out))) } else { Ok(Value(out)) }
    }

    pub fn gc(self) {
        if self.0 {
            unsafe { trt_gc(true) }
        }
    }

    pub fn stats(self) -> Stats {
        let mut s = Stats::default();
        if self.0 {
            unsafe { trt_stats(&mut s) };
        }
        s
    }
}

// A value that is not a number, undefined, null or a boolean only comes from the program that is running, on its thread:
// no method here needs to ask its context.
impl Value {
    #[inline(always)]
    pub const fn none() -> Self {
        Value(UNDEFINED)
    }
    /// Not a number, undefined, null or a boolean.
    #[inline(always)]
    fn heap(self) -> bool {
        self.0 >> 48 >= BIG
    }
    #[inline(always)]
    pub fn is_undefined(self, _c: Ctx) -> bool {
        self.0 == UNDEFINED
    }
    #[inline(always)]
    pub fn is_null(self, _c: Ctx) -> bool {
        self.0 == NULL
    }
    #[inline(always)]
    pub fn is_nullish(self, _c: Ctx) -> bool {
        self.0 == UNDEFINED || self.0 == NULL
    }
    pub fn is_object(self, c: Ctx) -> bool {
        self.kind(c) == JSType::Object
    }
    pub fn is_array(self, _c: Ctx) -> bool {
        self.heap() && unsafe { trt_is_array(self.0) }
    }
    pub fn kind(self, _c: Ctx) -> JSType {
        match unsafe { trt_kind(self.0) } {
            0 => JSType::Undefined,
            1 => JSType::Null,
            2 => JSType::Boolean,
            3 => JSType::Number,
            4 => JSType::String,
            6 => JSType::Symbol,
            7 => JSType::BigInt,
            _ => JSType::Object,
        }
    }
    pub fn is_function(self, _c: Ctx) -> bool {
        self.heap() && unsafe { trt_is_function(self.0) }
    }
    #[inline(always)]
    pub fn to_bool(self, _c: Ctx) -> bool {
        match self.0 {
            TRUE => true,
            FALSE | UNDEFINED | NULL => false,
            v => unsafe { trt_truthy(v) },
        }
    }
    #[inline(always)]
    pub fn to_num(self, _c: Ctx) -> f64 {
        if self.0 >> 48 < SPECIAL { f64::from_bits(self.0) } else { unsafe { trt_num(self.0) } }
    }
    /// ECMAScript ToInt32 (wraps modulo 2^32).
    pub fn to_i32(self, c: Ctx) -> i32 {
        to_int32(self.to_num(c))
    }
    /// ECMAScript ToUint32 (wraps modulo 2^32).
    pub fn to_u32(self, c: Ctx) -> u32 {
        to_int32(self.to_num(c)) as u32
    }
    pub fn to_js_string(self, _c: Ctx) -> JsString {
        // SAFETY: the second call writes at most the units the first one counted.
        unsafe {
            let n = trt_text16(self.0, std::ptr::null_mut(), 0);
            let mut units = vec![0; n];
            if n > 0 {
                trt_text16(self.0, units.as_mut_ptr(), n);
            }
            JsString(units)
        }
    }
    pub fn to_string(self, _c: Ctx) -> String {
        let mut text = String::new();
        unsafe { trt_text(self.0, (&raw mut text).cast()) };
        text
    }
    /// JSON text of the value (`None` for undefined / functions).
    pub fn to_json(self, _c: Ctx) -> Option<String> {
        let mut text = String::new();
        unsafe { trt_to_json(self.0, (&raw mut text).cast()) }.then_some(text)
    }
    pub fn get(self, _c: Ctx, name: &str) -> Value {
        Value(if self.heap() { unsafe { trt_get(self.0, name.as_ptr(), name.len()) } } else { UNDEFINED })
    }
    pub fn set(self, _c: Ctx, name: &str, v: Value) {
        if self.heap() {
            unsafe { trt_set(self.0, name.as_ptr(), name.len(), v.0) }
        }
    }
    pub fn at(self, _c: Ctx, i: u32) -> Value {
        Value(if self.heap() { unsafe { trt_at(self.0, i) } } else { UNDEFINED })
    }
    pub fn set_at(self, _c: Ctx, i: u32, v: Value) {
        if self.heap() {
            unsafe { trt_set_at(self.0, i, v.0) }
        }
    }
    pub fn len(self, c: Ctx) -> u32 {
        self.get(c, "length").to_u32(c)
    }
    pub fn typed_kind(self, _c: Ctx) -> TypedArrayType {
        use TypedArrayType::*;
        if !self.heap() {
            return None;
        }
        [Int8, Int16, Int32, Uint8, Uint8Clamped, Uint16, Uint32, Float32, Float64, ArrayBuffer, None, BigInt64, BigUint64]
            [unsafe { trt_typed_kind(self.0) } as usize]
    }

    /// (1 for a view, 2 for an ArrayBuffer; its bytes, or none when detached)
    #[inline(always)]
    fn contents<'a>(self) -> (u32, Option<&'a mut [u8]>) {
        if !self.heap() {
            return (0, None);
        }
        let (mut bytes, mut len) = (std::ptr::null_mut(), 0);
        // SAFETY: the program's own bytes, which stay where they are while the value is held.
        unsafe {
            let kind = trt_bytes(self.0, &mut bytes, &mut len);
            (kind, (!bytes.is_null()).then(|| std::slice::from_raw_parts_mut(bytes, len)))
        }
    }
    /// The bytes viewed by a typed array, DataView or ArrayBuffer; `None` for other values and for detached buffers.
    #[inline]
    pub fn bytes<'a>(self, _c: Ctx) -> Option<&'a mut [u8]> {
        self.contents().1
    }
    /// The bytes viewed by a typed array or DataView; `None` for an ArrayBuffer.
    #[inline]
    pub fn view_bytes<'a>(self, _c: Ctx) -> Option<&'a mut [u8]> {
        let (kind, bytes) = self.contents();
        if kind == 1 { bytes } else { None }
    }
    #[inline]
    pub fn with_view_bytes<R>(self, c: Ctx, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        self.view_bytes(c).map(|b| f(b))
    }
    #[inline]
    pub fn with_buffer_or_view_bytes<R>(self, c: Ctx, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        self.bytes(c).map(|b| f(b))
    }
}

/// A value kept alive across calls (GC root).
pub struct Persistent(Result<u32, Value>);
impl Persistent {
    pub fn new(_c: Ctx, v: Value) -> Self {
        Persistent(if v.heap() { Ok(unsafe { trt_root(v.0) }) } else { Err(v) })
    }
    pub fn get(&self) -> Value {
        match self.0 {
            Ok(root) => Value(unsafe { trt_root_get(root) }),
            Err(v) => v,
        }
    }
}
impl Drop for Persistent {
    fn drop(&mut self) {
        if let Ok(root) = self.0 {
            unsafe { trt_unroot(root) }
        }
    }
}

static STARTED: AtomicBool = AtomicBool::new(false);
static BROKEN: AtomicBool = AtomicBool::new(false);
thread_local! {
    /// This thread has the program.
    static HERE: Cell<bool> = const { Cell::new(false) };
}

/// "A page". The first one in the process is the program; it stays when this is dropped, and any other is inert.
pub struct Context {
    ctx: Ctx,
}
impl Context {
    pub fn new(_name: &str) -> Self {
        let first = !STARTED.swap(true, Ordering::SeqCst);
        // SAFETY: once in the process. From here on only this thread has a `Ctx` that is not inert.
        let live = first && unsafe { trt_start() } != 0;
        if first && !live {
            BROKEN.store(true, Ordering::SeqCst);
        }
        if live {
            eprintln!("[page] compiled ahead of time: {}", units());
        }
        HERE.set(live);
        Context { ctx: Ctx(live) }
    }
    pub fn ctx(&self) -> Ctx {
        self.ctx
    }
}
/// Whether this thread runs the program.
pub fn here() -> bool {
    HERE.get()
}
