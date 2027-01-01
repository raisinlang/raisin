// Whippet's mmc collector (its src/mmc.c, unchanged), with what a server does while it has
// nothing to do (raisin_gc_idle), which needs the collector's own state.
#include "mmc.c"

extern int raisin_gc_idling; // (whippet.c)

// At least so much is allocated since the last collection before one is worth it.
#define IDLE_AT_LEAST (1 << 20)

// What the next collection would be, as determine_collection_kind decides it, without changing
// anything: GC_COLLECTION_ANY if none is due yet.
static enum gc_collection_kind next_kind(struct gc_heap *heap, uint64_t allocated) {
  struct nofl_space *nofl = heap_nofl_space(heap);
  enum gc_collection_kind previous = gc_atomic_load(&heap->gc_kind);
  double yield = heap_last_gc_yield(heap);
  double fragmentation = heap_fragmentation(heap);
  if (heap->count == 0) return GC_COLLECTION_ANY; // (it is starting)
  if (!nofl_space_heap_has_ambiguous_edges(nofl)) {
    if (gc_atomic_load(&nofl->pending_unavailable_bytes) > 0) return GC_COLLECTION_COMPACTING;
    if (previous == GC_COLLECTION_COMPACTING && fragmentation >= heap->fragmentation_low_threshold) return GC_COLLECTION_COMPACTING;
    if (fragmentation > heap->fragmentation_high_threshold) return GC_COLLECTION_COMPACTING;
  }
  if (previous == GC_COLLECTION_MINOR && yield < heap->major_gc_yield_threshold) return GC_COLLECTION_MAJOR;
  // A collection of new objects only, once half of what the last one left free is taken.
  if (allocated > heap->size_at_last_gc * yield / 2) return GC_COLLECTION_MINOR;
  return GC_COLLECTION_ANY;
}

// Collects now, as the program waits for work, if the collection that comes next would take
// long (the whole heap, or moving objects together), or half the room for new objects is taken:
// so that it doesn't come while the program is busy. 0: it didn't.
int raisin_gc_idle(struct gc_mutator *mut) {
  struct gc_heap *heap = mutator_heap(mut);
  pthread_mutex_lock(&heap->lock);
  uint64_t allocated = allocation_counter(heap) - heap->total_allocated_bytes_at_last_gc;
  enum gc_collection_kind kind = allocated < IDLE_AT_LEAST ? GC_COLLECTION_ANY : next_kind(heap, allocated);
  pthread_mutex_unlock(&heap->lock);
  if (kind == GC_COLLECTION_ANY) return 0;
  raisin_gc_idling = 1;
  gc_collect(mut, GC_COLLECTION_ANY); // (it decides again, the same way)
  raisin_gc_idling = 0;
  return 1;
}
