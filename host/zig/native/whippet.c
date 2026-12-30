// Starts Whippet, and has the variables that all units share (common.zig).
#include <stdio.h>
#include <stdlib.h>
#include "gc-api.h"
#include "gc-null-event-listener.h"

const struct raisin_type *raisin_types;
struct gc_mutator *raisin_mut;
uintptr_t raisin_handler, raisin_guarded, raisin_thrown;

void *gc_allocate_slow(struct gc_mutator *, size_t, enum gc_allocation_kind);
static void *failed(struct gc_heap *heap, size_t size) { return 0; }

// Whippet gives up on a large object when the heap grew by no more than what describes the
// new part of it. The next time it collects first, and grows by enough.
void *raisin_allocate(struct gc_mutator *mut, size_t size, int kind) {
  for (int i = 0; i < 4; i++) {
    void *p = gc_allocate_slow(mut, size, kind);
    if (p) return p;
    if (getenv("RAISIN_GC_RETRY")) fprintf(stderr, "retry %d of %zu\n", i, size);
  }
  return 0;
}

void raisin_gc_init(uintptr_t stack, const char *options, const struct raisin_type *types) {
  raisin_types = types;
  struct gc_options *o = gc_allocate_options();
  if (options && !gc_options_parse_and_set_many(o, options)) abort();
  struct gc_heap *heap;
  if (!gc_init(o, gc_stack_addr(stack), &heap, &raisin_mut, GC_NULL_EVENT_LISTENER, 0)) abort();
  gc_heap_set_allocation_failure_handler(heap, failed);
}
