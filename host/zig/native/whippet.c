// Starts Whippet, for rt.zig.
#include <stdlib.h>
#include "gc-api.h"
#include "gc-null-event-listener.h"

struct gc_mutator *raisin_gc_init(uintptr_t stack, const char *options) {
  struct gc_options *o = gc_allocate_options();
  if (options && !gc_options_parse_and_set_many(o, options)) abort();
  struct gc_heap *heap;
  struct gc_mutator *mutator;
  if (!gc_init(o, gc_stack_addr(stack), &heap, &mutator, GC_NULL_EVENT_LISTENER, 0)) abort();
  return mutator;
}
