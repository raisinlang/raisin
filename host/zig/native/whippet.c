// Starts Whippet, and has the variables that all units share (common.zig).
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>
#include "gc-api.h"
#include "gc-null-event-listener.h"

const struct raisin_type *raisin_types;
struct gc_mutator *raisin_mut;
uintptr_t raisin_handler, raisin_guarded, raisin_thrown;
char *raisin_mem;
size_t raisin_mem_len;

void *gc_allocate_slow(struct gc_mutator *, size_t, enum gc_allocation_kind);
static void *failed(struct gc_heap *heap, size_t size) { return 0; }

// Whippet gives up on a large object when the heap grew by no more than what describes the
// new part of it. The next time it collects first, and grows by enough.
void *raisin_allocate(struct gc_mutator *mut, size_t size, int kind) {
  for (int i = 0; i < 4; i++) {
    void *p = gc_allocate_slow(mut, size, kind);
    if (p) return p;
  }
  return 0;
}

// With RAISIN_GC_LOG=FILE (engine_native.zig), a line for each collection, added to FILE by each
// process of the program (snapshots are made by another): the process, when the collection began
// (ms since the collector started), its kind, then in ms the whole pause and its parts (until the
// program stopped, the roots, the rest of what is kept, the end), the heap's size and what was
// kept of it at the last collection in MB, and whether it was made while the program waited for
// work (collector.c).
static FILE *logged;
static struct { double at[6]; int kind; size_t heap, live; } now;
int raisin_gc_idling;
static const char *KINDS[] = {"any", "minor", "major", "compacting"};
static double began;
static double ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static void requesting_stop(void *d) { now.at[0] = ms(); }
static void mutators_stopped(void *d) { now.at[1] = ms(); }
static void prepare_gc(void *d, enum gc_collection_kind kind, uint64_t n) { now.kind = kind; }
static void roots_traced(void *d) { now.at[2] = ms(); }
static void heap_traced(void *d) { now.at[3] = ms(); }
static void heap_resized(void *d, size_t size) { now.heap = size; }
static void live_data_size(void *d, size_t size) { now.live = size; }
static void restarting_mutators(void *d) {
  double *at = now.at, end = ms();
  fprintf(logged, "%d %.1f %s %.3f %.3f %.3f %.3f %.3f %.1f %.1f %d\n", (int)getpid(), at[0] - began, KINDS[now.kind & 3], end - at[0], at[1] - at[0], at[2] - at[1],
    at[3] - at[2], end - at[3], now.heap / 1048576.0, now.live / 1048576.0, raisin_gc_idling);
}
static void init(void *d, size_t size) { now.heap = size; began = ms(); }

void raisin_gc_init(uintptr_t stack, const char *options, const struct raisin_type *types, const char *log) {
  raisin_types = types;
  struct gc_options *o = gc_allocate_options();
  if (options && !gc_options_parse_and_set_many(o, options)) abort();
  struct gc_event_listener listener = GC_NULL_EVENT_LISTENER;
  if (log && (logged = fopen(log, "a"))) {
    setvbuf(logged, 0, _IOLBF, 0);
    listener.init = init;
    listener.requesting_stop = requesting_stop;
    listener.mutators_stopped = mutators_stopped;
    listener.prepare_gc = prepare_gc;
    listener.roots_traced = roots_traced;
    listener.heap_traced = heap_traced;
    listener.restarting_mutators = restarting_mutators;
    listener.heap_resized = heap_resized;
    listener.live_data_size = live_data_size;
  }
  struct gc_heap *heap;
  if (!gc_init(o, gc_stack_addr(stack), &heap, &raisin_mut, listener, 0)) abort();
  gc_heap_set_allocation_failure_handler(heap, failed);
}
