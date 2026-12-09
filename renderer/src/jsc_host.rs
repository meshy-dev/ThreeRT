//! macOS system `JavaScriptCore.framework` JIT script host (`#[cfg(target_os = "macos")]`).
//!
//! Links Apple's built-in `JavaScriptCore.framework` directly via its C API (`<JavaScriptCore/JavaScript.h>`), adding
//! zero third-party crates and keeping Linux / Windows / WebAssembly builds unaffected.
//!
//! The script's time budgets (script.rs: setup, event, frame) are kept with the framework's execution time limit,
//! `JSContextGroupSetExecutionTimeLimit`. That one is not in the public headers: it is declared in WebKit's
//! `JSContextRefPrivate.h` and exported by the system framework, and the public API has nothing that ends a running
//! script. What this host does not have is QuickJS's cap on the script's memory (`THREERT_SCRIPT_MB`): JavaScriptCore
//! offers none. `THREERT_JS=quickjs` runs a game under both limits.

use crate::script::{
    engine_post_allowed, game_log, read_asset, EventOut, EVENT_MS, FRAME_MS, LEND_US, MAX_POST_BYTES, MAX_STORE_WRITE_BYTES, PRELUDE, SETUP_MS,
};
use crate::world::World;
use anyhow::{anyhow, Result};
use std::cell::{Cell, RefCell};
use std::ffi::{c_char, c_int, c_uint, c_void, CString};
use std::ptr;
use std::rc::Rc;
use std::time::Instant;

type JSContextGroupRef = *const c_void;
type JSGlobalContextRef = *mut c_void;
type JSContextRef = *const c_void;
type JSObjectRef = *mut c_void;
type JSValueRef = *const c_void;
type JSStringRef = *mut c_void;
type JSClassRef = *mut c_void;

type JSObjectFinalizeCallback = unsafe extern "C" fn(object: JSObjectRef);
type JSObjectCallAsFunctionCallback = unsafe extern "C" fn(
    ctx: JSContextRef,
    function: JSObjectRef,
    this_object: JSObjectRef,
    argument_count: usize,
    arguments: *const JSValueRef,
    exception: *mut JSValueRef,
) -> JSValueRef;
type JSTypedArrayBytesDeallocator = unsafe extern "C" fn(bytes: *mut c_void, deallocator_context: *mut c_void);
type JSShouldTerminateCallback = unsafe extern "C" fn(ctx: JSContextRef, context: *mut c_void) -> bool;

#[repr(C)]
#[derive(Clone, Copy)]
struct JSClassDefinition {
    version: c_int,
    attributes: c_uint,
    class_name: *const c_char,
    parent_class: JSClassRef,
    static_values: *const c_void,
    static_functions: *const c_void,
    initialize: *const c_void,
    finalize: Option<JSObjectFinalizeCallback>,
    has_property: *const c_void,
    get_property: *const c_void,
    set_property: *const c_void,
    delete_property: *const c_void,
    get_property_names: *const c_void,
    call_as_function: Option<JSObjectCallAsFunctionCallback>,
    call_as_constructor: *const c_void,
    has_instance: *const c_void,
    convert_to_type: *const c_void,
}

const JS_TYPE_UNDEFINED: u32 = 0;
const JS_TYPE_NULL: u32 = 1;

const TYPED_UINT8: u32 = 3;
const TYPED_UINT8_CLAMPED: u32 = 4;
const TYPED_UINT32: u32 = 6;
const TYPED_FLOAT32: u32 = 7;

#[link(name = "JavaScriptCore", kind = "framework")]
extern "C" {
    static kJSClassDefinitionEmpty: JSClassDefinition;

    fn JSContextGroupCreate() -> JSContextGroupRef;
    fn JSContextGroupRelease(group: JSContextGroupRef);
    fn JSContextGroupSetExecutionTimeLimit(
        group: JSContextGroupRef,
        limit: f64,
        callback: Option<JSShouldTerminateCallback>,
        context: *mut c_void,
    );
    fn JSContextGroupClearExecutionTimeLimit(group: JSContextGroupRef);
    fn JSGlobalContextCreateInGroup(group: JSContextGroupRef, global_object_class: JSClassRef) -> JSGlobalContextRef;
    fn JSGlobalContextRelease(ctx: JSGlobalContextRef);
    fn JSContextGetGlobalObject(ctx: JSContextRef) -> JSObjectRef;

    fn JSStringCreateWithUTF8CString(string: *const c_char) -> JSStringRef;
    fn JSStringCreateWithCharacters(chars: *const u16, num_chars: usize) -> JSStringRef;
    fn JSStringRelease(string: JSStringRef);
    fn JSStringGetMaximumUTF8CStringSize(string: JSStringRef) -> usize;
    fn JSStringGetUTF8CString(string: JSStringRef, buffer: *mut c_char, buffer_size: usize) -> usize;

    fn JSEvaluateScript(
        ctx: JSContextRef,
        script: JSStringRef,
        this_object: JSObjectRef,
        source_url: JSStringRef,
        starting_line_number: c_int,
        exception: *mut JSValueRef,
    ) -> JSValueRef;

    fn JSClassCreate(definition: *const JSClassDefinition) -> JSClassRef;
    fn JSClassRelease(js_class: JSClassRef);
    fn JSObjectMake(ctx: JSContextRef, js_class: JSClassRef, data: *mut c_void) -> JSObjectRef;
    fn JSObjectGetPrivate(object: JSObjectRef) -> *mut c_void;
    fn JSObjectSetProperty(
        ctx: JSContextRef,
        object: JSObjectRef,
        property_name: JSStringRef,
        value: JSValueRef,
        attributes: c_uint,
        exception: *mut JSValueRef,
    );
    fn JSObjectGetProperty(
        ctx: JSContextRef,
        object: JSObjectRef,
        property_name: JSStringRef,
        exception: *mut JSValueRef,
    ) -> JSValueRef;
    fn JSObjectIsFunction(ctx: JSContextRef, object: JSObjectRef) -> bool;
    fn JSObjectCallAsFunction(
        ctx: JSContextRef,
        object: JSObjectRef,
        this_object: JSObjectRef,
        argument_count: usize,
        arguments: *const JSValueRef,
        exception: *mut JSValueRef,
    ) -> JSValueRef;
    fn JSObjectMakeError(
        ctx: JSContextRef,
        argument_count: usize,
        arguments: *const JSValueRef,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;

    fn JSValueGetType(ctx: JSContextRef, value: JSValueRef) -> u32;
    fn JSValueMakeUndefined(ctx: JSContextRef) -> JSValueRef;
    fn JSValueMakeBoolean(ctx: JSContextRef, boolean: bool) -> JSValueRef;
    fn JSValueMakeNumber(ctx: JSContextRef, number: f64) -> JSValueRef;
    fn JSValueMakeString(ctx: JSContextRef, string: JSStringRef) -> JSValueRef;
    fn JSValueToBoolean(ctx: JSContextRef, value: JSValueRef) -> bool;
    fn JSValueToNumber(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> f64;
    fn JSValueToStringCopy(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> JSStringRef;
    fn JSValueToObject(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSValueCreateJSONString(ctx: JSContextRef, value: JSValueRef, indent: c_uint, exception: *mut JSValueRef) -> JSStringRef;

    fn JSValueGetTypedArrayType(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> u32;
    fn JSObjectMakeTypedArray(ctx: JSContextRef, array_type: u32, length: usize, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSObjectGetTypedArrayBuffer(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSObjectGetTypedArrayByteOffset(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> usize;
    fn JSObjectGetTypedArrayByteLength(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> usize;
    fn JSObjectGetArrayBufferBytesPtr(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> *mut c_void;
    fn JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx: JSContextRef,
        array_type: u32,
        bytes: *mut c_void,
        byte_length: usize,
        bytes_deallocator: Option<JSTypedArrayBytesDeallocator>,
        deallocator_context: *mut c_void,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;
    fn JSObjectMakeArrayBufferWithBytesNoCopy(
        ctx: JSContextRef,
        bytes: *mut c_void,
        byte_length: usize,
        bytes_deallocator: Option<JSTypedArrayBytesDeallocator>,
        deallocator_context: *mut c_void,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;
}

struct JsStr(JSStringRef);

impl JsStr {
    fn new(s: &str) -> Self {
        // Use UTF-16 when interior NUL bytes exist so arbitrary script / JSON payloads never truncate.
        if s.as_bytes().contains(&0) {
            let utf16: Vec<u16> = s.encode_utf16().collect();
            Self(unsafe { JSStringCreateWithCharacters(utf16.as_ptr(), utf16.len()) })
        } else {
            let c = CString::new(s).unwrap();
            Self(unsafe { JSStringCreateWithUTF8CString(c.as_ptr()) })
        }
    }
    fn to_rust(&self) -> String {
        if self.0.is_null() {
            return String::new();
        }
        unsafe {
            let max = JSStringGetMaximumUTF8CStringSize(self.0);
            if max == 0 {
                return String::new();
            }
            let mut buf = vec![0u8; max];
            let written = JSStringGetUTF8CString(self.0, buf.as_mut_ptr().cast(), max);
            let len = written.saturating_sub(1);
            String::from_utf8_lossy(&buf[..len]).into_owned()
        }
    }
}

impl Drop for JsStr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { JSStringRelease(self.0) };
        }
    }
}

enum JsErr {
    Type(String),
    Range(String),
    Message(String),
    Propagated(JSValueRef),
}

impl From<crate::api::Error> for JsErr {
    fn from(e: crate::api::Error) -> Self {
        match e {
            crate::api::Error::Type(m) => JsErr::Type(m),
            crate::api::Error::Other(err) => JsErr::Message(format!("{err:#}")),
        }
    }
}

impl From<anyhow::Error> for JsErr {
    fn from(e: anyhow::Error) -> Self {
        JsErr::Message(format!("{e:#}"))
    }
}

type CallbackFn = Box<dyn Fn(JSContextRef, &[JSValueRef]) -> std::result::Result<JSValueRef, JsErr>>;

unsafe extern "C" fn finalize_callback(object: JSObjectRef) {
    let ptr = JSObjectGetPrivate(object) as *mut CallbackFn;
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

unsafe extern "C" fn invoke_callback(
    ctx: JSContextRef,
    function: JSObjectRef,
    _this_object: JSObjectRef,
    argument_count: usize,
    arguments: *const JSValueRef,
    exception: *mut JSValueRef,
) -> JSValueRef {
    let ptr = JSObjectGetPrivate(function) as *const CallbackFn;
    if ptr.is_null() {
        return JSValueMakeUndefined(ctx);
    }
    let args = if argument_count == 0 || arguments.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(arguments, argument_count)
    };
    match (*ptr)(ctx, args) {
        Ok(v) => v,
        Err(err) => {
            if !exception.is_null() {
                *exception = make_js_exception(ctx, err);
            }
            JSValueMakeUndefined(ctx)
        }
    }
}

unsafe fn make_js_exception(ctx: JSContextRef, err: JsErr) -> JSValueRef {
    match err {
        JsErr::Propagated(v) => v,
        JsErr::Type(msg) => construct_named_error(ctx, "TypeError", &msg),
        JsErr::Range(msg) => construct_named_error(ctx, "RangeError", &msg),
        JsErr::Message(msg) => {
            let s = JsStr::new(&msg);
            let arg = JSValueMakeString(ctx, s.0);
            let mut exc: JSValueRef = ptr::null();
            let e = JSObjectMakeError(ctx, 1, &arg, &mut exc);
            if e.is_null() { arg } else { e.cast() }
        }
    }
}

unsafe fn construct_named_error(ctx: JSContextRef, ctor_name: &str, msg: &str) -> JSValueRef {
    let g = JSContextGetGlobalObject(ctx);
    let k = JsStr::new(ctor_name);
    let mut exc: JSValueRef = ptr::null();
    let ctor_val = JSObjectGetProperty(ctx, g, k.0, &mut exc);
    if exc.is_null() && JSValueGetType(ctx, ctor_val) > JS_TYPE_NULL {
        let ctor_obj = JSValueToObject(ctx, ctor_val, &mut exc);
        if exc.is_null() && !ctor_obj.is_null() && JSObjectIsFunction(ctx, ctor_obj) {
            let ms = JsStr::new(msg);
            let arg = JSValueMakeString(ctx, ms.0);
            let res = JSObjectCallAsFunction(ctx, ctor_obj, ptr::null_mut(), 1, &arg, &mut exc);
            if exc.is_null() && !res.is_null() {
                return res;
            }
        }
    }
    let ms = JsStr::new(msg);
    let arg = JSValueMakeString(ctx, ms.0);
    JSObjectMakeError(ctx, 1, &arg, &mut ptr::null()) as JSValueRef
}

unsafe extern "C" fn free_boxed_u8(_bytes: *mut c_void, ctx: *mut c_void) {
    if !ctx.is_null() {
        drop(Box::from_raw(ctx as *mut Box<[u8]>));
    }
}

unsafe fn make_u8_typed_array(ctx: JSContextRef, data: Vec<u8>) -> std::result::Result<JSValueRef, JsErr> {
    if data.is_empty() {
        let mut exc: JSValueRef = ptr::null();
        let obj = JSObjectMakeTypedArray(ctx, TYPED_UINT8, 0, &mut exc);
        return if !exc.is_null() || obj.is_null() { Err(JsErr::Propagated(exc)) } else { Ok(obj.cast()) };
    }
    let boxed: Box<[u8]> = data.into_boxed_slice();
    let len = boxed.len();
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx,
        TYPED_UINT8,
        raw_ptr,
        len,
        Some(free_boxed_u8),
        holder.cast(),
        &mut exc,
    );
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn make_f32_typed_array(ctx: JSContextRef, data: Vec<f32>) -> std::result::Result<JSValueRef, JsErr> {
    if data.is_empty() {
        let mut exc: JSValueRef = ptr::null();
        let obj = JSObjectMakeTypedArray(ctx, TYPED_FLOAT32, 0, &mut exc);
        return if !exc.is_null() || obj.is_null() { Err(JsErr::Propagated(exc)) } else { Ok(obj.cast()) };
    }
    let byte_len = data.len() * 4;
    let mut bytes = vec![0u8; byte_len];
    bytes.copy_from_slice(bytemuck::cast_slice(&data));
    let boxed: Box<[u8]> = bytes.into_boxed_slice();
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx,
        TYPED_FLOAT32,
        raw_ptr,
        byte_len,
        Some(free_boxed_u8),
        holder.cast(),
        &mut exc,
    );
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn make_array_buffer(ctx: JSContextRef, data: Vec<u8>) -> std::result::Result<JSValueRef, JsErr> {
    let byte_len = data.len();
    let boxed: Box<[u8]> = if data.is_empty() { vec![0u8; 1].into_boxed_slice() } else { data.into_boxed_slice() };
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeArrayBufferWithBytesNoCopy(ctx, raw_ptr, byte_len, Some(free_boxed_u8), holder.cast(), &mut exc);
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn val_is_nullish(ctx: JSContextRef, v: JSValueRef) -> bool {
    v.is_null() || matches!(JSValueGetType(ctx, v), JS_TYPE_UNDEFINED | JS_TYPE_NULL)
}

unsafe fn val_to_string(ctx: JSContextRef, v: JSValueRef) -> std::result::Result<String, JsErr> {
    let mut exc: JSValueRef = ptr::null();
    let s = JSValueToStringCopy(ctx, v, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(JsStr(s).to_rust())
}

unsafe fn val_to_f64(ctx: JSContextRef, v: JSValueRef) -> std::result::Result<f64, JsErr> {
    let mut exc: JSValueRef = ptr::null();
    let n = JSValueToNumber(ctx, v, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(n)
}

unsafe fn val_to_u32(ctx: JSContextRef, v: JSValueRef) -> std::result::Result<u32, JsErr> {
    Ok(val_to_f64(ctx, v)? as u32)
}

unsafe fn val_to_json(ctx: JSContextRef, v: JSValueRef) -> std::result::Result<serde_json::Value, JsErr> {
    if val_is_nullish(ctx, v) {
        return Ok(serde_json::Value::Null);
    }
    let mut exc: JSValueRef = ptr::null();
    let js = JSValueCreateJSONString(ctx, v, 0, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    if js.is_null() {
        return Ok(serde_json::Value::Null);
    }
    let text = JsStr(js).to_rust();
    serde_json::from_str(&text).map_err(|e| JsErr::Type(format!("JSON descriptor: {e}")))
}

unsafe fn typed_bytes(ctx: JSContextRef, v: JSValueRef, expected_ty: &[u32], what: &str) -> std::result::Result<Vec<u8>, JsErr> {
    let mut exc: JSValueRef = ptr::null();
    let ty = JSValueGetTypedArrayType(ctx, v, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    if !expected_ty.contains(&ty) {
        return Err(JsErr::Type(format!("{what}: expected typed array")));
    }
    let obj = JSValueToObject(ctx, v, &mut exc);
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    let len = JSObjectGetTypedArrayByteLength(ctx, obj, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    if len == 0 {
        return Ok(Vec::new());
    }
    let off = JSObjectGetTypedArrayByteOffset(ctx, obj, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    let buf = JSObjectGetTypedArrayBuffer(ctx, obj, &mut exc);
    if !exc.is_null() || buf.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    let base = JSObjectGetArrayBufferBytesPtr(ctx, buf, &mut exc) as *const u8;
    if !exc.is_null() || base.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(std::slice::from_raw_parts(base.add(off), len).to_vec())
}

unsafe fn typed_f32(ctx: JSContextRef, v: JSValueRef, what: &str) -> std::result::Result<Vec<f32>, JsErr> {
    let bytes = typed_bytes(ctx, v, &[TYPED_FLOAT32], what)?;
    let mut out = vec![0.0f32; bytes.len() / 4];
    for (dst, chunk) in out.iter_mut().zip(bytes.chunks_exact(4)) {
        *dst = f32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
    }
    Ok(out)
}

unsafe fn typed_u32(ctx: JSContextRef, v: JSValueRef, what: &str) -> std::result::Result<Vec<u32>, JsErr> {
    let bytes = typed_bytes(ctx, v, &[TYPED_UINT32], what)?;
    let mut out = vec![0u32; bytes.len() / 4];
    for (dst, chunk) in out.iter_mut().zip(bytes.chunks_exact(4)) {
        *dst = u32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
    }
    Ok(out)
}

unsafe fn format_exception(ctx: JSContextRef, exc: JSValueRef) -> anyhow::Error {
    let msg = val_to_string(ctx, exc).unwrap_or_else(|_| "JavaScript exception".into());
    let mut e2: JSValueRef = ptr::null();
    if JSValueGetType(ctx, exc) > JS_TYPE_NULL {
        let obj = JSValueToObject(ctx, exc, &mut e2);
        if e2.is_null() && !obj.is_null() {
            let sk = JsStr::new("stack");
            let sv = JSObjectGetProperty(ctx, obj, sk.0, &mut e2);
            if e2.is_null() && !val_is_nullish(ctx, sv) {
                if let Ok(stack) = val_to_string(ctx, sv) {
                    if !stack.trim().is_empty() {
                        return anyhow!("{msg}\n{stack}");
                    }
                }
            }
        }
    }
    anyhow!("{msg}")
}

pub struct JscHost {
    group: JSContextGroupRef,
    ctx: JSGlobalContextRef,
    fn_class: JSClassRef,
    budget: Rc<Budget>,
    pub info: serde_json::Value,
    pub world: Rc<RefCell<World>>,
    pub voxels: Rc<RefCell<crate::voxel::VoxelWorld>>,
    pub physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>>,
    pub rendering: crate::live::RenderingControl,
    pub posts: Rc<RefCell<Vec<String>>>,
}

/// The script's clock for one entry (script.rs `Budget`, as this engine keeps time: the group's execution time limit,
/// which runs from the entry into the script and through the engine's calls it makes).
struct Budget {
    group: JSContextGroupRef,
    /// The limit ran out and the script was ended.
    up: Cell<bool>,
    /// Engine time of this entry's voxel calls that the script has not been given back yet, and all it was lent, µs.
    owed: Cell<u64>,
    lent: Cell<u64>,
}

/// The engine's time inside a voxel call is not the script's (script.rs `Lent`): noted when the call returns or
/// throws, up to `LEND_US` in all for the entry, and given back when the limit runs out (`time_is_up`).
struct Lent<'a>(&'a Budget, Instant);

impl<'a> Lent<'a> {
    fn new(budget: &'a Budget) -> Self {
        Lent(budget, Instant::now())
    }
}

impl Drop for Lent<'_> {
    fn drop(&mut self) {
        let give = (self.1.elapsed().as_micros() as u64).min(LEND_US.saturating_sub(self.0.lent.get()));
        self.0.owed.set(self.0.owed.get() + give);
        self.0.lent.set(self.0.lent.get() + give);
    }
}

/// The group's limit ran out (called on the script's thread, at its next loop or call). With engine time owed, the
/// script runs on for that long; with none it is ended.
unsafe extern "C" fn time_is_up(_ctx: JSContextRef, context: *mut c_void) -> bool {
    let budget = &*(context as *const Budget);
    let owed = budget.owed.replace(0);
    if owed > 0 {
        JSContextGroupSetExecutionTimeLimit(budget.group, owed as f64 / 1e6, Some(time_is_up), context);
        return false;
    }
    budget.up.set(true);
    true
}

struct TimeLimitGuard {
    group: JSContextGroupRef,
}

impl Drop for TimeLimitGuard {
    fn drop(&mut self) {
        if !self.group.is_null() {
            unsafe { JSContextGroupClearExecutionTimeLimit(self.group) };
        }
    }
}

impl Drop for JscHost {
    fn drop(&mut self) {
        unsafe {
            if !self.ctx.is_null() {
                JSGlobalContextRelease(self.ctx);
            }
            if !self.group.is_null() {
                JSContextGroupRelease(self.group);
            }
            if !self.fn_class.is_null() {
                JSClassRelease(self.fn_class);
            }
        }
    }
}

impl JscHost {
    pub fn new(bundle: &str) -> Result<Self> {
        unsafe {
            let mut def = kJSClassDefinitionEmpty;
            def.finalize = Some(finalize_callback);
            def.call_as_function = Some(invoke_callback);
            let fn_class = JSClassCreate(&def);
            let group = JSContextGroupCreate();
            if group.is_null() {
                JSClassRelease(fn_class);
                return Err(anyhow!("JavaScriptCore: failed to create JSContextGroup"));
            }
            let ctx = JSGlobalContextCreateInGroup(group, ptr::null_mut());
            if ctx.is_null() {
                JSContextGroupRelease(group);
                JSClassRelease(fn_class);
                return Err(anyhow!("JavaScriptCore: failed to create JSGlobalContext"));
            }

            let world = Rc::new(RefCell::new(World::default()));
            let voxels = Rc::new(RefCell::new(crate::voxel::VoxelWorld::default()));
            let physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>> = Default::default();
            let rendering: crate::live::RenderingControl = Default::default();
            let posts: Rc<RefCell<Vec<String>>> = Default::default();

            let mut host = Self {
                group,
                ctx,
                fn_class,
                budget: Rc::new(Budget { group, up: Cell::new(false), owed: Cell::new(0), lent: Cell::new(0) }),
                info: serde_json::Value::Null,
                world,
                voxels,
                physics,
                rendering,
                posts,
            };
            host.install_globals()?;
            host.with_budget(SETUP_MS, || {
                host.eval(PRELUDE, "threert://prelude.js")?;
                host.eval(bundle, "threert://bundle.js")?;
                host.sync_if_present()?;
                Ok(())
            })?;
            let desc = host.with_budget(EVENT_MS, || host.call_threert_str("describe", &[]))?;
            host.info = serde_json::from_str(&desc)?;
            Ok(host)
        }
    }

    /// One entry into the script, under its budget: a script still running when it is spent is ended, and the entry
    /// fails with "interrupted". The host is as usable after as before.
    fn with_budget<T>(&self, limit_ms: u64, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let b = &self.budget;
        (b.up.set(false), b.owed.set(0), b.lent.set(0));
        unsafe { JSContextGroupSetExecutionTimeLimit(self.group, limit_ms.max(1) as f64 / 1000.0, Some(time_is_up), Rc::as_ptr(b) as *mut c_void) };
        let _guard = TimeLimitGuard { group: self.group };
        match f() {
            Err(e) if b.up.get() => Err(anyhow!("interrupted (the script's time is up: {limit_ms} ms): {e}")),
            r => r,
        }
    }

    unsafe fn set_fn(
        &self,
        target: JSObjectRef,
        name: &str,
        f: impl Fn(JSContextRef, &[JSValueRef]) -> std::result::Result<JSValueRef, JsErr> + 'static,
    ) {
        let boxed: CallbackFn = Box::new(f);
        let fn_obj = JSObjectMake(self.ctx, self.fn_class, Box::into_raw(Box::new(boxed)).cast());
        let key = JsStr::new(name);
        let mut exc: JSValueRef = ptr::null();
        JSObjectSetProperty(self.ctx, target, key.0, fn_obj.cast(), 0, &mut exc);
    }

    unsafe fn install_globals(&self) -> Result<()> {
        use crate::api;
        let g = JSContextGetGlobalObject(self.ctx);
        let epoch = Instant::now();

        self.set_fn(g, "__host_log", |ctx, args| {
            let level = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_else(|| "info".into());
            let msg = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            game_log(&level, &msg);
            Ok(JSValueMakeUndefined(ctx))
        });

        self.set_fn(g, "__host_now", move |ctx, _| Ok(JSValueMakeNumber(ctx, epoch.elapsed().as_secs_f64() * 1000.0)));

        let posts = self.posts.clone();
        self.set_fn(g, "__host_post", move |ctx, args| {
            let text = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let room = engine_post_allowed(&posts, text).map_err(|most| {
                JsErr::Range(format!(
                    "host.post: a message of bytes exceeding limit (at most {most}; a store.write {MAX_STORE_WRITE_BYTES}, other {MAX_POST_BYTES})"
                ))
            })?;
            Ok(JSValueMakeBoolean(ctx, room))
        });

        self.set_fn(g, "__host_base64_encode", |ctx, args| {
            use base64::Engine;
            let v = args.first().copied().unwrap_or(ptr::null());
            let bytes = typed_bytes(ctx, v, &[TYPED_UINT8, TYPED_UINT8_CLAMPED], "__host_base64_encode")?;
            let enc = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let js = JsStr::new(&enc);
            Ok(JSValueMakeString(ctx, js.0))
        });

        self.set_fn(g, "__host_base64_decode", |ctx, args| {
            use base64::Engine;
            let text = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(text.as_bytes())
                .map_err(|e| JsErr::Type(format!("__host_base64_decode: {e}")))?;
            make_u8_typed_array(ctx, bytes)
        });

        self.set_fn(g, "__host_canvas2d", |ctx, args| {
            let w = args.first().map(|&v| val_to_u32(ctx, v)).transpose()?.unwrap_or(1);
            let h = args.get(1).map(|&v| val_to_u32(ctx, v)).transpose()?.unwrap_or(1);
            let base = match args.get(2).copied().filter(|&v| !val_is_nullish(ctx, v)) {
                Some(v) => Some(typed_bytes(ctx, v, &[TYPED_UINT8, TYPED_UINT8_CLAMPED], "__host_canvas2d")?),
                None => None,
            };
            let cmds = args.get(3).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let rgba = crate::canvas2d::rasterize(w, h, base.as_deref(), &cmds)?;
            make_u8_typed_array(ctx, rgba)
        });

        self.set_fn(g, "__host_measure_text", |ctx, args| {
            let font = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_else(|| "10px sans-serif".into());
            let text = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            Ok(JSValueMakeNumber(ctx, crate::canvas2d::measure_text(&font, &text)))
        });

        let eng = JSObjectMake(self.ctx, ptr::null_mut(), ptr::null_mut());

        let control = self.rendering.clone();
        self.set_fn(eng, "setRendering", move |ctx, args| {
            let json = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let r = serde_json::from_str(&json)
                .map_err(anyhow::Error::from)
                .and_then(|v| crate::live::RenderingRequest::from_json(&v))
                .map_err(|e| JsErr::Type(format!("{e:#}")))?;
            control.request(r);
            Ok(JSValueMakeUndefined(ctx))
        });

        let control = self.rendering.clone();
        self.set_fn(eng, "renderingStatus", move |ctx, _| {
            let s = JsStr::new(&control.status().to_string());
            Ok(JSValueMakeString(ctx, s.0))
        });

        let (p, w) = (self.physics.clone(), self.world.clone());
        self.set_fn(eng, "physics", move |ctx, args| {
            let op = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let a = args.get(1).map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            let out = api::physics(&mut p.borrow_mut(), &mut w.borrow_mut(), &op, &a)?;
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        let p = self.physics.clone();
        self.set_fn(eng, "physicsPoses", move |ctx, _| make_f32_typed_array(ctx, api::physics_poses(&p.borrow()).to_vec()));

        let v = self.voxels.clone();
        self.set_fn(eng, "voxelLevel", move |ctx, args| {
            let json = args.first().map(|&x| val_to_json(ctx, x)).transpose()?.unwrap_or(serde_json::Value::Null);
            api::voxel_level(&mut v.borrow_mut(), &json)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let (v, w, p, b) = (self.voxels.clone(), self.world.clone(), self.physics.clone(), self.budget.clone());
        self.set_fn(eng, "voxelExplode", move |ctx, args| {
            let x = val_to_f64(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let y = val_to_f64(ctx, *args.get(1).unwrap_or(&ptr::null()))?;
            let z = val_to_f64(ctx, *args.get(2).unwrap_or(&ptr::null()))?;
            let r = val_to_f64(ctx, *args.get(3).unwrap_or(&ptr::null()))?;
            let push = args.get(4).copied().filter(|&pv| !val_is_nullish(ctx, pv)).map(|pv| val_to_f64(ctx, pv)).transpose()?;
            let _lent = Lent::new(&b);
            let out = api::voxel_explode(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), x, y, z, r, push)?;
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        let (v, w, p, b) = (self.voxels.clone(), self.world.clone(), self.physics.clone(), self.budget.clone());
        self.set_fn(eng, "voxelEdit", move |ctx, args| {
            let json = args.first().map(|&x| val_to_json(ctx, x)).transpose()?.unwrap_or(serde_json::Value::Null);
            let _lent = Lent::new(&b);
            let out = api::voxel_edit(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), &json)?;
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        let (v, p) = (self.voxels.clone(), self.physics.clone());
        self.set_fn(eng, "voxelBodies", move |ctx, _| {
            let out = api::voxel_bodies(&v.borrow(), &p.borrow());
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        let (v, w, p, b) = (self.voxels.clone(), self.world.clone(), self.physics.clone(), self.budget.clone());
        self.set_fn(eng, "voxelBodyEdit", move |ctx, args| {
            let body = val_to_f64(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let json = args.get(1).map(|&x| val_to_json(ctx, x)).transpose()?.unwrap_or(serde_json::Value::Null);
            let _lent = Lent::new(&b);
            let out = api::voxel_body_edit(&mut v.borrow_mut(), &mut w.borrow_mut(), &mut p.borrow_mut(), body, &json)?;
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        let (v, p) = (self.voxels.clone(), self.physics.clone());
        self.set_fn(eng, "voxelContacts", move |ctx, args| {
            let body = val_to_f64(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let on = args.get(1).is_some_and(|&x| JSValueToBoolean(ctx, x));
            api::voxel_contacts(&mut v.borrow_mut(), &mut p.borrow_mut(), body, on)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let v = self.voxels.clone();
        self.set_fn(eng, "voxelGone", move |ctx, _| {
            let js = JsStr::new(&api::voxel_gone(&mut v.borrow_mut()));
            Ok(JSValueMakeString(ctx, js.0))
        });

        let v = self.voxels.clone();
        self.set_fn(eng, "voxelLevelBody", move |ctx, _| {
            Ok(JSValueMakeNumber(ctx, v.borrow().level_body().map_or(-1.0, |b| b as f64)))
        });

        let v = self.voxels.clone();
        self.set_fn(eng, "voxelHash", move |ctx, _| {
            let js = JsStr::new(&api::voxel_hash(&v.borrow()));
            Ok(JSValueMakeString(ctx, js.0))
        });

        let v = self.voxels.clone();
        self.set_fn(eng, "voxelDebris", move |ctx, _| make_f32_typed_array(ctx, v.borrow_mut().take_debris()));

        let (v, w, b) = (self.voxels.clone(), self.world.clone(), self.budget.clone());
        self.set_fn(eng, "voxelFrame", move |ctx, args| {
            let dt = val_to_f64(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let _lent = Lent::new(&b);
            let out = api::voxel_frame(&mut v.borrow_mut(), &mut w.borrow_mut(), dt)?;
            let js = JsStr::new(&out);
            Ok(JSValueMakeString(ctx, js.0))
        });

        self.set_fn(eng, "readAsset", |ctx, args| {
            let path = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let off = args.get(1).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| val_to_f64(ctx, v)).transpose()?;
            let len = args.get(2).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| val_to_f64(ctx, v)).transpose()?;
            let range = off.zip(len).map(|(o, l)| (o as u64, l as usize));
            let bytes = read_asset(&path, range)?;
            make_array_buffer(ctx, bytes)
        });

        self.set_fn(eng, "preloadModel", |ctx, args| {
            let uri = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let sets = args.get(1).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| val_to_string(ctx, v)).transpose()?;
            let ok = crate::script::preload_model(&uri, sets.as_deref());
            Ok(JSValueMakeBoolean(ctx, ok))
        });

        let w = self.world.clone();
        self.set_fn(eng, "geometry", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let p = typed_f32(ctx, *args.get(1).unwrap_or(&ptr::null()), "engine.geometry positions")?;
            let n = typed_f32(ctx, *args.get(2).unwrap_or(&ptr::null()), "engine.geometry normals")?;
            let uv = typed_f32(ctx, *args.get(3).unwrap_or(&ptr::null()), "engine.geometry uvs")?;
            let idx = typed_u32(ctx, *args.get(4).unwrap_or(&ptr::null()), "engine.geometry indices")?;
            let groups = args
                .get(5)
                .copied()
                .filter(|&v| !val_is_nullish(ctx, v))
                .map(|v| typed_u32(ctx, v, "engine.geometry groups"))
                .transpose()?;
            let colors = args
                .get(6)
                .copied()
                .filter(|&v| !val_is_nullish(ctx, v))
                .map(|v| typed_f32(ctx, v, "engine.geometry colors"))
                .transpose()?;
            api::geometry(&mut w.borrow_mut(), id, &p, &n, &uv, &idx, groups.as_deref(), colors.as_deref())?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "texture", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let json = args.get(1).map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            let data = args
                .get(2)
                .copied()
                .filter(|&v| !val_is_nullish(ctx, v))
                .map(|v| typed_bytes(ctx, v, &[TYPED_UINT8, TYPED_UINT8_CLAMPED], "engine.texture"))
                .transpose()?;
            api::texture(&mut w.borrow_mut(), id, &json, data.as_deref())?;
            Ok(JSValueMakeUndefined(ctx))
        });

        for (name, kind) in [
            ("shader", 0u8),
            ("particleFunction", 1),
            ("gridProgram", 2),
            ("volumeFunction", 3),
            ("postFunction", 4),
            ("geometryFunction", 5),
        ] {
            let w = self.world.clone();
            self.set_fn(eng, name, move |ctx, args| {
                let n = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
                let c = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
                let h = args.get(2).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
                let mut wb = w.borrow_mut();
                match kind {
                    0 => wb.set_shader(&n, c, h),
                    1 => wb.set_particle_fn(&n, c, h),
                    2 => wb.set_grid_program(&n, c, h),
                    3 => wb.set_volume_fn(&n, c, h),
                    4 => wb.set_post_fn(&n, c, h),
                    _ => wb.set_geometry_fn(&n, c, h),
                }
                Ok(JSValueMakeUndefined(ctx))
            });
        }

        let w = self.world.clone();
        self.set_fn(eng, "particleProgram", move |ctx, args| {
            let n = args.first().map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let em = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let up = args.get(2).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let h = args.get(3).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            w.borrow_mut().set_particle_program(&n, em, up, h);
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "particlesSpawn", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let data = typed_f32(ctx, *args.get(1).unwrap_or(&ptr::null()), "engine.particlesSpawn")?;
            w.borrow_mut().spawn_particles(id, &data)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "densityGrid", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let j = args.get(1).map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            let data = args
                .get(2)
                .copied()
                .filter(|&v| !val_is_nullish(ctx, v))
                .map(|v| typed_f32(ctx, v, "engine.densityGrid"))
                .transpose()?;
            api::density_grid(&mut w.borrow_mut(), id, &j, data.as_deref())?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "gridSources", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let data = typed_f32(ctx, *args.get(1).unwrap_or(&ptr::null()), "engine.gridSources")?;
            w.borrow_mut().add_grid_sources(id, &data)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "procedural", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let func = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let boxes = typed_f32(ctx, *args.get(2).unwrap_or(&ptr::null()), "engine.procedural boxes")?;
            let data = typed_u32(ctx, *args.get(3).unwrap_or(&ptr::null()), "engine.procedural data")?;
            w.borrow_mut().set_proc_geometry(id, func, boxes, data)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "proceduralAsset", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let func = args.get(1).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            let uri = args.get(2).map(|&v| val_to_string(ctx, v)).transpose()?.unwrap_or_default();
            w.borrow_mut().set_proc_asset(id, func, uri)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        for (name, kind) in [("material", 0u8), ("object", 1), ("light", 2), ("camera", 3)] {
            let w = self.world.clone();
            self.set_fn(eng, name, move |ctx, args| {
                let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
                let json = args.get(1).map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
                match kind {
                    0 => api::material(&mut w.borrow_mut(), id, &json)?,
                    1 => api::object(&mut w.borrow_mut(), id, &json)?,
                    2 => api::light(&mut w.borrow_mut(), id, &json)?,
                    _ => api::camera(&mut w.borrow_mut(), id, &json)?,
                }
                Ok(JSValueMakeUndefined(ctx))
            });
        }

        let w = self.world.clone();
        self.set_fn(eng, "transform", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let trs = typed_f32(ctx, *args.get(1).unwrap_or(&ptr::null()), "engine.transform")?;
            api::transform(&mut w.borrow_mut(), id, &trs)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "instances", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let count = val_to_u32(ctx, *args.get(1).unwrap_or(&ptr::null()))?;
            let m = args.get(2).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| typed_f32(ctx, v, "engine.instances matrices")).transpose()?;
            let c = args.get(3).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| typed_f32(ctx, v, "engine.instances colors")).transpose()?;
            let d = args.get(4).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| typed_f32(ctx, v, "engine.instances customData")).transpose()?;
            w.borrow_mut().set_instances(id, count, m, c, d)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "visible", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let vis = args.get(1).is_some_and(|&v| JSValueToBoolean(ctx, v));
            w.borrow_mut().set_visible(id, vis)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "power", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let p = val_to_f64(ctx, *args.get(1).unwrap_or(&ptr::null()))?;
            w.borrow_mut().set_power(id, p as f32)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "customData", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let j = args.get(1).map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            let vec: Vec<f64> = j
                .as_array()
                .ok_or_else(|| JsErr::Type("engine.customData: expected array".into()))?
                .iter()
                .map(|x| x.as_f64().unwrap_or(f64::NAN))
                .collect();
            api::custom_data(&mut w.borrow_mut(), id, &vec)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "sway", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let j = args.get(1).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| val_to_json(ctx, v)).transpose()?;
            api::sway(&mut w.borrow_mut(), id, j.as_ref())?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "animation", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            let j = args.get(1).copied().filter(|&v| !val_is_nullish(ctx, v)).map(|v| val_to_json(ctx, v)).transpose()?;
            api::animation(&mut w.borrow_mut(), id, j.as_ref())?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let (w, p) = (self.world.clone(), self.physics.clone());
        self.set_fn(eng, "remove", move |ctx, args| {
            let id = val_to_u32(ctx, *args.first().unwrap_or(&ptr::null()))?;
            api::remove(&mut w.borrow_mut(), &mut p.borrow_mut(), id);
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "environment", move |ctx, args| {
            let json = args.first().map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            api::environment(&mut w.borrow_mut(), &json)?;
            Ok(JSValueMakeUndefined(ctx))
        });

        let w = self.world.clone();
        self.set_fn(eng, "settings", move |ctx, args| {
            let json = args.first().map(|&v| val_to_json(ctx, v)).transpose()?.unwrap_or(serde_json::Value::Null);
            api::settings(&mut w.borrow_mut(), &json);
            Ok(JSValueMakeUndefined(ctx))
        });

        let key = JsStr::new("__engine");
        let mut exc: JSValueRef = ptr::null();
        JSObjectSetProperty(self.ctx, g, key.0, eng.cast(), 0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        Ok(())
    }

    pub fn eval(&self, code: &str, url: &str) -> Result<JSValueRef> {
        unsafe {
            let s = JsStr::new(code);
            let u = JsStr::new(url);
            let mut exc: JSValueRef = ptr::null();
            let v = JSEvaluateScript(self.ctx, s.0, ptr::null_mut(), u.0, 1, &mut exc);
            if !exc.is_null() {
                return Err(format_exception(self.ctx, exc));
            }
            Ok(v)
        }
    }

    unsafe fn threert_obj(&self) -> Result<JSObjectRef> {
        let g = JSContextGetGlobalObject(self.ctx);
        let k = JsStr::new("__threert");
        let mut exc: JSValueRef = ptr::null();
        let v = JSObjectGetProperty(self.ctx, g, k.0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        if val_is_nullish(self.ctx, v) {
            return Err(anyhow!("globalThis.__threert is not installed"));
        }
        let obj = JSValueToObject(self.ctx, v, &mut exc);
        if !exc.is_null() || obj.is_null() {
            return Err(anyhow!("globalThis.__threert is not an object"));
        }
        Ok(obj)
    }

    unsafe fn call_threert_opt(&self, method: &str, args: &[JSValueRef]) -> Result<Option<JSValueRef>> {
        let host = self.threert_obj()?;
        let k = JsStr::new(method);
        let mut exc: JSValueRef = ptr::null();
        let fn_val = JSObjectGetProperty(self.ctx, host, k.0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        if val_is_nullish(self.ctx, fn_val) {
            return Ok(None);
        }
        let fn_obj = JSValueToObject(self.ctx, fn_val, &mut exc);
        if !exc.is_null() || fn_obj.is_null() || !JSObjectIsFunction(self.ctx, fn_obj) {
            return Ok(None);
        }
        let res = JSObjectCallAsFunction(
            self.ctx,
            fn_obj,
            host,
            args.len(),
            if args.is_empty() { ptr::null() } else { args.as_ptr() },
            &mut exc,
        );
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        Ok(Some(res))
    }

    unsafe fn call_threert_str(&self, method: &str, args: &[JSValueRef]) -> Result<String> {
        let v = self
            .call_threert_opt(method, args)?
            .ok_or_else(|| anyhow!("__threert.{method} is not defined"))?;
        val_to_string(self.ctx, v).map_err(|_| anyhow!("__threert.{method}: result cannot be converted to string"))
    }

    unsafe fn sync_if_present(&self) -> Result<()> {
        let g = JSContextGetGlobalObject(self.ctx);
        let k = JsStr::new("__threert");
        let mut exc: JSValueRef = ptr::null();
        let v = JSObjectGetProperty(self.ctx, g, k.0, &mut exc);
        if exc.is_null() && !val_is_nullish(self.ctx, v) {
            let _ = self.call_threert_opt("sync", &[])?;
        }
        Ok(())
    }

    pub fn setup(&self, room: &str, seed: Option<u32>) -> Result<f64> {
        let t = Instant::now();
        self.with_budget(SETUP_MS, || unsafe {
            let rs = JsStr::new(room);
            let a0 = JSValueMakeString(self.ctx, rs.0);
            let a1 = match seed {
                Some(s) => JSValueMakeNumber(self.ctx, s as f64),
                None => JSValueMakeUndefined(self.ctx),
            };
            let _ = self.call_threert_str("setup", &[a0, a1])?;
            self.sync_if_present()?;
            Ok(())
        })?;
        Ok(t.elapsed().as_secs_f64() * 1000.0)
    }

    pub fn event(&self, kind: &str, payload: &serde_json::Value) -> Result<EventOut> {
        let t = Instant::now();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        let json = self.with_budget(EVENT_MS, || unsafe {
            let ks = JsStr::new(kind);
            let ps = JsStr::new(&payload.to_string());
            let args = [
                JSValueMakeString(self.ctx, ks.0),
                JSValueMakeString(self.ctx, ps.0),
                JSValueMakeNumber(self.ctx, ts),
            ];
            let res = self.call_threert_str("event", &args)?;
            self.sync_if_present()?;
            Ok(res)
        })?;
        let v: serde_json::Value = serde_json::from_str(&json)?;
        let log: Vec<String> = serde_json::from_value(v["log"].clone()).unwrap_or_default();
        Ok(EventOut { log, seq: v["seq"].as_i64().unwrap_or(-1), ms: t.elapsed().as_secs_f64() * 1000.0 })
    }

    pub fn commit(&self, writes: &serde_json::Value, seq: i64) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ws = JsStr::new(&writes.to_string());
            let args = [JSValueMakeString(self.ctx, ws.0), JSValueMakeNumber(self.ctx, seq as f64)];
            let _ = self.call_threert_opt("commit", &args)?;
            Ok(())
        })
    }

    pub fn set_state(&self, state: &serde_json::Value, seq: i64) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ss = JsStr::new(&state.to_string());
            let args = [JSValueMakeString(self.ctx, ss.0), JSValueMakeNumber(self.ctx, seq as f64)];
            let _ = self.call_threert_opt("setState", &args)?;
            Ok(())
        })
    }

    pub fn state(&self) -> Result<(serde_json::Value, i64)> {
        let s = self.with_budget(EVENT_MS, || unsafe { self.call_threert_str("state", &[]) })?;
        let v: serde_json::Value = serde_json::from_str(&s)?;
        Ok((v["state"].clone(), v["seq"].as_i64().unwrap_or(0)))
    }

    pub fn seek(&self, t: f32) -> Result<()> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        self.with_budget(FRAME_MS, || unsafe {
            let args = [JSValueMakeNumber(self.ctx, t as f64), JSValueMakeNumber(self.ctx, now)];
            let _ = self.call_threert_opt("seek", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn frame(&self, dt: f32) -> Result<()> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        self.with_budget(FRAME_MS, || unsafe {
            let args = [JSValueMakeNumber(self.ctx, dt as f64), JSValueMakeNumber(self.ctx, now)];
            let _ = self.call_threert_opt("frame", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn host_messages(&self, messages: &[serde_json::Value]) -> Result<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        let list = serde_json::Value::Array(messages.to_vec()).to_string();
        self.with_budget(EVENT_MS, || unsafe {
            let ls = JsStr::new(&list);
            let args = [JSValueMakeString(self.ctx, ls.0), JSValueMakeNumber(self.ctx, ts)];
            let _ = self.call_threert_opt("hostMessages", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn outline(&self) -> Result<String> {
        self.with_budget(EVENT_MS, || unsafe { self.call_threert_str("outline", &[]) })
    }

    pub fn inspect(&self, name: &str) -> Result<String> {
        self.with_budget(EVENT_MS, || unsafe {
            let ns = JsStr::new(name);
            let args = [JSValueMakeString(self.ctx, ns.0)];
            self.call_threert_str("inspect", &args)
        })
    }

    pub fn edit(&self, name: &str, prop: &str, value: &serde_json::Value) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ns = JsStr::new(name);
            let ps = JsStr::new(prop);
            let vs = JsStr::new(&value.to_string());
            let args = [
                JSValueMakeString(self.ctx, ns.0),
                JSValueMakeString(self.ctx, ps.0),
                JSValueMakeString(self.ctx, vs.0),
            ];
            let _ = self.call_threert_opt("edit", &args)?;
            Ok(())
        })
    }
}
