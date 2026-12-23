// Copyright (c) 2026 Meshy LLC
// SPDX-License-Identifier: MIT
//
// Android WebKit e2d48d224 only. JavaScriptCore calls FinalizationRegistry
// callbacks, frees what a collection has found dead and collects idle pages
// from timers of its thread's run loop. An embedder without a WebKit run loop
// has to turn it. This runs what is due and returns without waiting.
extern unsigned cycle(unsigned mode) __asm__("_ZN3WTF7RunLoop5cycleEj");

void ThreeRTCycleRunLoop(void);
void ThreeRTCycleRunLoop(void)
{
    cycle(0);
}
