// Linked into libjsc.so ahead of libc++abi so that the linker does not pull in libc++abi's Itanium demangler
// (cxa_demangle.cpp, ~120 KB of code). Its only callers are WTF's backtrace printer and libc++abi's terminate
// message, which then print mangled names. -2 = "not a valid mangled name", so callers fall back to the raw name.
#include <stddef.h>

__attribute__((visibility("hidden"))) char* __cxa_demangle(const char* mangled, char* buf, size_t* n, int* status) {
    (void)mangled; (void)buf; (void)n;
    if (status)
        *status = -2;
    return NULL;
}
