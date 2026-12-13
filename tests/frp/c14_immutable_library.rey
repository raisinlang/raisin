# frp: 14.2 direct
# Changing to immutable data structures (14.2): a media library keyed by
# title, first mutable (tracks.put), then immutable (addTrack returns a
# new library), so it can live in a cell: sAddTrack.accum(initial,
# (track, library) -> library.addTrack(track)). The book asks why the
# mutable version is forbidden in FRP.
#
# A self-reference is the accum, and the library a new dict each time
# (add_track copies it). The mutable version is caught twice: after
# startup the module is frozen (mutating a global in an update fails),
# and the type checker rejects a definition that mutates a value it
# didn't make.
add : ""                      # sAddTrack: a title added

def add_track(lib, title):
    out = dict(lib)
    if title:
        out[title] = struct(title = title, plays = 0)
    return out

library : add_track(library if library else {}, add)
print("library:", sorted(library.keys()))
