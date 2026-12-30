// What Whippet needs to know of a program's objects (rt.zig): the
// first word is the type's number (odd, 32 bits), then 32 bits that are the
// length if it is an array. While a collection moves objects, the first
// word can be 0 (being moved) or where the object now is (even).
#include <stdatomic.h>
#include "gc-atomics.h"
#include "gc-config.h"
#include "gc-embedder-api.h"
#define GC_EMBEDDER_EPHEMERON_HEADER uintptr_t header;
#define GC_EMBEDDER_FINALIZER_HEADER uintptr_t header;

struct raisin_type {
  uint32_t size;  // a struct's; an array's element's
  uint32_t array;
  uint64_t refs;  // which words of a struct are references; an array: 1 if its elements are
};
extern const struct raisin_type *raisin_types; // of all units (common.zig)

static inline size_t gc_finalizer_priority_count(void) { return 1; }
static inline int gc_is_valid_conservative_ref_displacement(uintptr_t d) { return d == 0; }
static inline int gc_extern_space_visit(struct gc_extern_space *s, struct gc_ref r) { GC_CRASH(); }
static inline void gc_extern_space_start_gc(struct gc_extern_space *s, int minor) {}
static inline void gc_extern_space_finish_gc(struct gc_extern_space *s, int minor) {}

static inline size_t raisin_size(uint64_t word) {
  const struct raisin_type *t = &raisin_types[(uint32_t)word >> 1];
  return t->array ? (8 + (word >> 32) * t->size + 15) & ~(size_t)15 : t->size;
}
static inline size_t gc_trace_object(struct gc_ref ref,
                                     void (*trace_edge)(struct gc_edge, struct gc_heap *, void *),
                                     struct gc_heap *heap, void *data) {
  uint64_t *w = gc_ref_heap_object(ref);
  const struct raisin_type *t = &raisin_types[(uint32_t)w[0] >> 1];
  if (trace_edge && t->refs) {
    if (t->array)
      for (uint64_t i = 1, n = w[0] >> 32; i <= n; i++) {
        if (w[i] && !(w[i] & 1)) trace_edge(gc_edge(&w[i]), heap, data);
      }
    else
      for (uint64_t m = t->refs; m; m &= m - 1) {
        uint64_t *p = &w[__builtin_ctzll(m)];
        if (*p && !(*p & 1)) trace_edge(gc_edge(p), heap, data);
      }
  }
  return raisin_size(w[0]);
}
typedef void (*raisin_edge_fn)(struct gc_edge, struct gc_heap *, void *);
typedef void (*raisin_pinned_fn)(struct gc_ref, struct gc_heap *, void *);
typedef void (*raisin_ambiguous_fn)(uintptr_t, uintptr_t, int, struct gc_heap *, void *);
static inline void gc_trace_mutator_roots(struct gc_mutator_roots *r, raisin_edge_fn f, struct gc_heap *h, void *d) {}
static inline void gc_trace_heap_roots(struct gc_heap_roots *r, raisin_edge_fn f, struct gc_heap *h, void *d) {}
static inline void gc_trace_mutator_pinned_roots(struct gc_mutator_roots *r, raisin_pinned_fn f, raisin_ambiguous_fn g, struct gc_heap *h, void *d) {}
static inline void gc_trace_heap_pinned_roots(struct gc_heap_roots *r, raisin_pinned_fn f, raisin_ambiguous_fn g, struct gc_heap *h, void *d) {}

static inline uintptr_t *raisin_word(struct gc_ref ref) { return gc_ref_heap_object(ref); }
static inline uintptr_t gc_object_forwarded_nonatomic(struct gc_ref ref) {
  uintptr_t w = *raisin_word(ref);
  return w & 1 ? 0 : w;
}
static inline void gc_object_forward_nonatomic(struct gc_ref ref, struct gc_ref to) { *raisin_word(ref) = gc_ref_value(to); }
static inline enum gc_forwarding_state raisin_state(uintptr_t w) {
  return w == 0 ? GC_FORWARDING_STATE_BUSY : w & 1 ? GC_FORWARDING_STATE_NOT_FORWARDED : GC_FORWARDING_STATE_FORWARDED;
}
static inline struct gc_atomic_forward gc_atomic_forward_begin(struct gc_ref ref) {
  uintptr_t w = gc_atomic_load(raisin_word(ref));
  return (struct gc_atomic_forward){ref, w, raisin_state(w)};
}
static inline int gc_atomic_forward_retry_busy(struct gc_atomic_forward *f) {
  uintptr_t w = gc_atomic_load(raisin_word(f->ref));
  if (w == 0) return 0;
  f->state = raisin_state(w);
  f->data = w;
  return 1;
}
static inline void gc_atomic_forward_acquire(struct gc_atomic_forward *f) {
  if (gc_atomic_cmpxchg_strong(raisin_word(f->ref), &f->data, (uintptr_t)0)) f->state = GC_FORWARDING_STATE_ACQUIRED;
  else f->state = raisin_state(f->data);
}
static inline void gc_atomic_forward_abort(struct gc_atomic_forward *f) {
  gc_atomic_store(raisin_word(f->ref), f->data);
  f->state = GC_FORWARDING_STATE_NOT_FORWARDED;
}
static inline size_t gc_atomic_forward_object_size(struct gc_atomic_forward *f) { return raisin_size(f->data); }
static inline void gc_atomic_forward_commit(struct gc_atomic_forward *f, struct gc_ref to) {
  *raisin_word(to) = f->data;
  gc_atomic_store(raisin_word(f->ref), gc_ref_value(to));
  f->state = GC_FORWARDING_STATE_FORWARDED;
}
static inline uintptr_t gc_atomic_forward_address(struct gc_atomic_forward *f) { return f->data; }
