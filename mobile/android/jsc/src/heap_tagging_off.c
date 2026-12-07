// Linked into libjsc.so only by the system-malloc variants (build.sh lean-sysmalloc).
//
// With USE_SYSTEM_MALLOC, JavaScriptCore allocates its GC blocks with malloc(). On Android 11+ arm64, scudo returns
// heap pointers with a tag in the top byte (Top Byte Ignore), and a JSValue that boxes such a pointer is not a cell:
// the first JSGlobalContextCreate() crashes. Turning tagging off for the process when the library loads, before JSC
// allocates anything, is what android:allowNativeHeapPointerTagging="false" does for the whole app.
#include <malloc.h>

__attribute__((constructor)) static void threert_jsc_heap_tagging_off(void) {
#ifdef M_BIONIC_SET_HEAP_TAGGING_LEVEL
    mallopt(M_BIONIC_SET_HEAP_TAGGING_LEVEL, M_HEAP_TAGGING_LEVEL_NONE);
#endif
}
