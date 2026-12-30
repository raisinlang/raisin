// Starts Whippet, and has the variables that all units share (common.zig).
#include <stdlib.h>
#include "gc-api.h"
#include "gc-null-event-listener.h"

const struct raisin_type *raisin_types;
struct gc_mutator *raisin_mut;
uintptr_t raisin_handler, raisin_guarded, raisin_thrown;

void raisin_gc_init(uintptr_t stack, const char *options, const struct raisin_type *types) {
  raisin_types = types;
  struct gc_options *o = gc_allocate_options();
  if (options && !gc_options_parse_and_set_many(o, options)) abort();
  struct gc_heap *heap;
  if (!gc_init(o, gc_stack_addr(stack), &heap, &raisin_mut, GC_NULL_EVENT_LISTENER, 0)) abort();
}
