//! Argument decoding and result encoding for `__native.gpu`.
//!
//! Hot-path calls (writeBuffer, finish, submit) take numbers and typed arrays and nearly every argument is a number. Going
//! through `JSValueToNumber` costs an API lock round-trip per argument, so on 64-bit JavaScriptCore we
//! decode the NaN-boxed `JSValueRef` bits directly (the C API passes encoded `JSValue`s on 64-bit).
//! `calibrate` checks the encoding against the live engine once per page; if anything differs the
//! slow, fully general API path is used instead. The other engines' handles decode numbers themselves.
#[cfg(not(any(feature = "v8", feature = "tsn")))]
mod imp {
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

    use jsc::*;

    // Modern JSC uses a 49-bit offset. Older Android builds use 48 bits.
    // Store zero for a completely unknown representation, which disables the
    // fast path. Integer tags are the two's complement of the double offset.
    static DOUBLE_OFFSET: AtomicU64 = AtomicU64::new(0);

    const V_NULL: u64 = 0x02;
    const V_FALSE: u64 = 0x06;
    const V_TRUE: u64 = 0x07;
    const V_UNDEF: u64 = 0x0a;

    /// Verify the value encoding against the engine once per page. Only feed
    /// constructed values to the C API after its own encoders agree on every tag.
    pub fn calibrate(c: Ctx, allow_legacy: bool) -> bool {
        let enc = |v: JSValueRef| v as u64;
        let offset = unsafe { enc(JSValueMakeNumber(c.0, 1.5)) }.wrapping_sub(1.5f64.to_bits());
        let tag = offset.wrapping_neg();
        let known = offset == 1 << 49 || (allow_legacy && offset == 1 << 48);
        let ok = known && unsafe {
            enc(JSValueMakeNumber(c.0, -2.25)) == (-2.25f64).to_bits().wrapping_add(offset)
                && enc(JSValueMakeNumber(c.0, 42.0)) == tag | 42
                && enc(JSValueMakeNumber(c.0, -7.0)) == tag | (-7i32 as u32 as u64)
                && enc(JSValueMakeBoolean(c.0, true)) == V_TRUE
                && enc(JSValueMakeBoolean(c.0, false)) == V_FALSE
                && enc(JSValueMakeUndefined(c.0)) == V_UNDEF
                && enc(JSValueMakeNull(c.0)) == V_NULL
                && JSValueToNumber(c.0, (1.5f64.to_bits() + offset) as JSValueRef, null_mut()) == 1.5
                && JSValueToNumber(c.0, (tag | 9) as JSValueRef, null_mut()) == 9.0
        };
        DOUBLE_OFFSET.store(if ok { offset } else { 0 }, Relaxed);
        ok
    }

    #[inline(always)]
    fn fast() -> bool {
        DOUBLE_OFFSET.load(Relaxed) != 0
    }

    /// ToNumber.
    #[inline(always)]
    pub fn num(c: Ctx, v: Value) -> f64 {
        let u = v.0 as u64;
        let offset = DOUBLE_OFFSET.load(Relaxed);
        if offset != 0 {
            let tag = offset.wrapping_neg();
            if u >= tag {
                return (u as u32 as i32) as f64;
            }
            if u & tag != 0 {
                return f64::from_bits(u.wrapping_sub(offset));
            }
            match u {
                V_UNDEF => return f64::NAN,
                V_NULL | V_FALSE => return 0.0,
                V_TRUE => return 1.0,
                _ => {}
            }
        }
        unsafe { JSValueToNumber(c.0, v.0, null_mut()) }
    }

    /// ToBoolean.
    #[inline(always)]
    pub fn truthy(c: Ctx, v: Value) -> bool {
        let u = v.0 as u64;
        let offset = DOUBLE_OFFSET.load(Relaxed);
        if offset != 0 {
            let tag = offset.wrapping_neg();
            match u {
                V_TRUE => return true,
                V_FALSE | V_UNDEF | V_NULL => return false,
                _ => {}
            }
            if u >= tag {
                return u as u32 != 0;
            }
            if u & tag != 0 {
                let d = f64::from_bits(u.wrapping_sub(offset));
                return d != 0.0 && !d.is_nan();
            }
        }
        unsafe { JSValueToBoolean(c.0, v.0) }
    }

    #[inline(always)]
    pub fn is_nullish(c: Ctx, v: Value) -> bool {
        let u = v.0 as u64;
        if fast() {
            return u == V_NULL || u == V_UNDEF;
        }
        v.is_nullish(c)
    }

    /// The bytes viewed by an `ArrayBufferView` (typed array or DataView). The JS layer only ever
    /// passes views here; anything else yields `None`. Valid until the next call into JavaScriptCore.
    #[inline]
    pub fn view<'a>(c: Ctx, v: Value) -> Option<&'a mut [u8]> {
        let u = v.0 as u64;
        let offset = DOUBLE_OFFSET.load(Relaxed);
        let is_cell = if offset != 0 { u != 0 && u & (offset.wrapping_neg() | 0x2) == 0 } else { v.is_object(c) };
        if !is_cell {
            return None;
        }
        unsafe {
            let o = v.0 as JSObjectRef;
            let len = JSObjectGetTypedArrayByteLength(c.0, o, null_mut());
            let off = JSObjectGetTypedArrayByteOffset(c.0, o, null_mut());
            let p = JSObjectGetTypedArrayBytesPtr(c.0, o, null_mut()) as *mut u8;
            if p.is_null() {
                // JSC also returns null and length 0 for a plain ArrayBuffer.
                // Let the caller try the proper ArrayBuffer (or plain array) API.
                return None;
            }
            Some(std::slice::from_raw_parts_mut(p.add(off), len))
        }
    }

    #[inline]
    pub fn with_view_bytes<R>(c: Ctx, v: Value, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        view(c, v).map(|b| f(b))
    }

    #[inline]
    pub fn with_buffer_or_view_bytes<R>(c: Ctx, v: Value, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        if let Some(b) = view(c, v) {
            return Some(f(b));
        }
        v.bytes(c).map(|b| f(b))
    }

    #[inline(always)]
    pub fn int_val(c: Ctx, n: i32) -> Value {
        let offset = DOUBLE_OFFSET.load(Relaxed);
        if offset != 0 { Value((offset.wrapping_neg() | n as u32 as u64) as JSValueRef) } else { c.num(n as f64) }
    }

    #[inline]
    pub fn num_val(c: Ctx, d: f64) -> Value {
        let offset = DOUBLE_OFFSET.load(Relaxed);
        if offset != 0 {
            if d >= -2147483648.0 && d <= 2147483647.0 && d == (d as i32) as f64 && !(d == 0.0 && d.is_sign_negative()) {
                return int_val(c, d as i32);
            }
            let bits = if d.is_nan() { 0x7ff8_0000_0000_0000u64 } else { d.to_bits() };
            return Value(bits.wrapping_add(offset) as JSValueRef);
        }
        c.num(d)
    }

    #[inline(always)]
    pub fn undef(c: Ctx) -> Value {
        if fast() { Value(V_UNDEF as JSValueRef) } else { c.undefined() }
    }

    #[inline(always)]
    pub fn null(c: Ctx) -> Value {
        if fast() { Value(V_NULL as JSValueRef) } else { c.null() }
    }
}

#[cfg(any(feature = "v8", feature = "tsn"))]
mod imp {
    use jsc::{Ctx, Value};

    pub fn calibrate(_c: Ctx, _allow_legacy: bool) -> bool {
        true
    }

    #[inline(always)]
    pub fn num(c: Ctx, v: Value) -> f64 {
        v.to_num(c)
    }

    #[inline(always)]
    pub fn truthy(c: Ctx, v: Value) -> bool {
        v.to_bool(c)
    }

    #[inline(always)]
    pub fn is_nullish(c: Ctx, v: Value) -> bool {
        v.is_nullish(c)
    }

    #[allow(dead_code)]
    #[inline]
    pub fn view<'a>(c: Ctx, v: Value) -> Option<&'a mut [u8]> {
        v.view_bytes(c)
    }

    #[inline]
    pub fn with_view_bytes<R>(c: Ctx, v: Value, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        v.with_view_bytes(c, f)
    }

    #[inline]
    pub fn with_buffer_or_view_bytes<R>(c: Ctx, v: Value, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        v.with_buffer_or_view_bytes(c, f)
    }

    #[inline(always)]
    pub fn int_val(c: Ctx, n: i32) -> Value {
        c.int32(n)
    }

    #[inline(always)]
    pub fn num_val(c: Ctx, d: f64) -> Value {
        if d >= -2147483648.0 && d <= 2147483647.0 && d == (d as i32) as f64 && !(d == 0.0 && d.is_sign_negative()) {
            return c.int32(d as i32);
        }
        c.num(d)
    }

    #[inline(always)]
    pub fn undef(_c: Ctx) -> Value {
        Value::none()
    }

    #[inline(always)]
    pub fn null(c: Ctx) -> Value {
        c.null()
    }
}

pub use imp::*;
