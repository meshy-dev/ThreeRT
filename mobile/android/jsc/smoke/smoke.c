// Smoke test for libjsc.so on Android: runs on a device or emulator through `adb shell` (see run.sh).
//
//   jsc-smoke <dir>    with <dir>/smoke.js (feature checks, benchmarks) and <dir>/three.webgpu.iife.js
//
// Uses only the 52 C API functions that pocket-guest-jsc (ThreeRT's threert-jsc) declares, so it links against
// either export set of libjsc.so. Prints one "key value" line per result, then "ok" or "FAIL".
#include <JavaScriptCore/JavaScript.h>

#include <malloc.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static char* read_file(const char* path, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char* buf = malloc(n + 1);
    if (fread(buf, 1, n, f) != (size_t)n) { fclose(f); free(buf); return NULL; }
    fclose(f);
    buf[n] = 0;
    if (len) *len = n;
    return buf;
}

// UTF-16 JSString -> malloc'd UTF-8 (JSStringGetUTF8CString is not among the functions the bindings use).
static char* to_utf8(JSStringRef s) {
    size_t n = JSStringGetLength(s);
    const JSChar* c = JSStringGetCharactersPtr(s);
    char* out = malloc(n * 3 + 1);
    size_t o = 0;
    for (size_t i = 0; i < n; i++) {
        uint32_t cp = c[i];
        if (cp >= 0xD800 && cp < 0xDC00 && i + 1 < n && c[i + 1] >= 0xDC00 && c[i + 1] < 0xE000)
            cp = 0x10000 + ((cp - 0xD800) << 10) + (c[++i] - 0xDC00);
        if (cp < 0x80) out[o++] = cp;
        else if (cp < 0x800) { out[o++] = 0xC0 | cp >> 6; out[o++] = 0x80 | (cp & 63); }
        else if (cp < 0x10000) { out[o++] = 0xE0 | cp >> 12; out[o++] = 0x80 | (cp >> 6 & 63); out[o++] = 0x80 | (cp & 63); }
        else { out[o++] = 0xF0 | cp >> 18; out[o++] = 0x80 | (cp >> 12 & 63); out[o++] = 0x80 | (cp >> 6 & 63); out[o++] = 0x80 | (cp & 63); }
    }
    out[o] = 0;
    return out;
}

static char* value_to_utf8(JSContextRef ctx, JSValueRef v) {
    JSStringRef s = JSValueToStringCopy(ctx, v, NULL);
    if (!s) return strdup("<unprintable>");
    char* out = to_utf8(s);
    JSStringRelease(s);
    return out;
}

static int failures;

// A native function, made the way pocket-guest-jsc makes them: a class with callAsFunction.
// print(...args): writes its arguments to stdout, space-separated.
static JSValueRef native_print(JSContextRef ctx, JSObjectRef fn, JSObjectRef self, size_t argc, const JSValueRef argv[], JSValueRef* exc) {
    (void)fn; (void)self; (void)exc;
    for (size_t i = 0; i < argc; i++) {
        char* s = value_to_utf8(ctx, argv[i]);
        fputs(s, stdout);
        fputc(i + 1 < argc ? ' ' : '\n', stdout);
        free(s);
    }
    if (!argc) fputc('\n', stdout);
    fflush(stdout);
    return JSValueMakeUndefined(ctx);
}

// fail(message): records a failed check.
static JSValueRef native_fail(JSContextRef ctx, JSObjectRef fn, JSObjectRef self, size_t argc, const JSValueRef argv[], JSValueRef* exc) {
    failures++;
    printf("FAIL ");
    return native_print(ctx, fn, self, argc, argv, exc);
}

// now(): monotonic milliseconds, from native code.
static JSValueRef native_now(JSContextRef ctx, JSObjectRef fn, JSObjectRef self, size_t argc, const JSValueRef argv[], JSValueRef* exc) {
    (void)fn; (void)self; (void)argc; (void)argv; (void)exc;
    return JSValueMakeNumber(ctx, now_ms());
}

static void define_function(JSGlobalContextRef ctx, const char* name, JSObjectCallAsFunctionCallback cb) {
    JSClassDefinition def;
    memset(&def, 0, sizeof def);
    def.className = name;
    def.callAsFunction = cb;
    JSClassRef cls = JSClassCreate(&def);
    JSObjectRef fn = JSObjectMake(ctx, cls, NULL);
    JSStringRef n = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, JSContextGetGlobalObject(ctx), n, fn, kJSPropertyAttributeDontEnum, NULL);
    JSStringRelease(n);
}

static int eval(JSGlobalContextRef ctx, const char* source, const char* url, double* ms) {
    JSStringRef src = JSStringCreateWithUTF8CString(source);
    JSStringRef u = JSStringCreateWithUTF8CString(url);
    JSValueRef exc = NULL;
    double t0 = now_ms();
    JSEvaluateScript(ctx, src, NULL, u, 1, &exc);
    if (ms) *ms = now_ms() - t0;
    JSStringRelease(src);
    JSStringRelease(u);
    if (exc) {
        char* s = value_to_utf8(ctx, exc);
        JSStringRef stackName = JSStringCreateWithUTF8CString("stack");
        JSValueRef stack = JSValueIsObject(ctx, exc) ? JSObjectGetProperty(ctx, (JSObjectRef)exc, stackName, NULL) : NULL;
        JSStringRelease(stackName);
        char* st = stack && !JSValueIsUndefined(ctx, stack) ? value_to_utf8(ctx, stack) : strdup("");
        printf("FAIL exception in %s: %s\n%s\n", url, s, st);
        free(s);
        free(st);
        failures++;
        return 0;
    }
    return 1;
}

int main(int argc, char** argv) {
    const char* dir = argc > 1 ? argv[1] : ".";
    char path[1024];
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (getenv("SMOKE_NO_HEAP_TAGGING")) // experiment: turn off scudo's pointer tags (TBI) before JSC starts
        printf("heap_tagging_off %d\n", mallopt(M_BIONIC_SET_HEAP_TAGGING_LEVEL, M_HEAP_TAGGING_LEVEL_NONE));
    if (getenv("SMOKE_BLOCK_SIGUSR1")) { // what an app thread inherits from ART: SIGQUIT, SIGUSR1 (and SIGPIPE) blocked
        sigset_t set;
        sigemptyset(&set);
        sigaddset(&set, SIGQUIT);
        sigaddset(&set, SIGUSR1);
        sigaddset(&set, SIGPIPE);
        pthread_sigmask(SIG_BLOCK, &set, NULL);
        printf("blocked SIGQUIT SIGUSR1 SIGPIPE; JSC_SIGNAL_FOR_GC=%s (SIGRTMIN=%d)\n", getenv("JSC_SIGNAL_FOR_GC") ? getenv("JSC_SIGNAL_FOR_GC") : "unset", SIGRTMIN);
    }

    double t0 = now_ms();
    JSGlobalContextRef ctx = JSGlobalContextCreate(NULL);
    printf("context_create_ms %.2f\n", now_ms() - t0);
    JSStringRef name = JSStringCreateWithUTF8CString("jsc-smoke");
    JSGlobalContextSetName(ctx, name);
    JSStringRelease(name);

    t0 = now_ms();
    define_function(ctx, "print", native_print);
    define_function(ctx, "fail", native_fail);
    define_function(ctx, "now", native_now);
    double ms;
    eval(ctx, "print('native_function', typeof print, print === globalThis.print)", "register.js", NULL);
    printf("register_ms %.2f\n", now_ms() - t0);

    // 1. three.js r187 (three/webgpu, an esbuild IIFE that sets globalThis.THREE)
    snprintf(path, sizeof path, "%s/three.webgpu.iife.js", dir);
    size_t len = 0;
    char* three = read_file(path, &len);
    if (!three) { printf("FAIL cannot read %s\n", path); return 1; }
    t0 = now_ms();
    JSStringRef threeSrc = JSStringCreateWithUTF8CString(three);
    double createMs = now_ms() - t0;
    JSStringRef threeUrl = JSStringCreateWithUTF8CString("three.webgpu.iife.js");
    JSValueRef exc = NULL;
    t0 = now_ms();
    JSEvaluateScript(ctx, threeSrc, NULL, threeUrl, 1, &exc);
    double evalMs = now_ms() - t0;
    JSStringRelease(threeSrc);
    JSStringRelease(threeUrl);
    free(three);
    if (exc) {
        char* s = value_to_utf8(ctx, exc);
        printf("FAIL three eval: %s\n", s);
        free(s);
        failures++;
    }
    printf("three_bytes %zu\nthree_string_ms %.2f\nthree_eval_ms %.2f\n", len, createMs, evalMs);

    // 2. Feature checks, three.js objects and the benchmarks, in JS.
    snprintf(path, sizeof path, "%s/smoke.js", dir);
    char* smoke = read_file(path, NULL);
    if (!smoke) { printf("FAIL cannot read %s\n", path); return 1; }
    eval(ctx, smoke, "smoke.js", &ms);
    free(smoke);
    printf("smoke_js_ms %.2f\n", ms);

    // async functions settle when the outermost API call returns (microtasks drain then).
    eval(ctx, "if (globalThis.asyncResult !== 42) fail('async/await result', globalThis.asyncResult); else print('async_await ok')", "after.js", NULL);

    if (getenv("SMOKE_MAPS")) { // the executable mappings JSC made (JIT pool)
        FILE* maps = fopen("/proc/self/maps", "r");
        char line[512];
        while (maps && fgets(line, sizeof line, maps))
            if (strstr(line, "rwx") || (strstr(line, "r-x") && !strchr(line, '/')))
                printf("map %s", line);
        if (maps) fclose(maps);
    }

    JSGarbageCollect(ctx);
    JSGlobalContextRelease(ctx);
    printf(failures ? "FAIL %d\n" : "ok\n", failures);
    return failures ? 1 : 0;
}
