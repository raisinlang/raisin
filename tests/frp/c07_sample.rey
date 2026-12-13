# frp: 7.1 direct
# The sample primitive (7.1): read a cell's current value directly, e.g.
# in an animation's paint(), which paints whatever the scene is now
# (possibly skipping frames). An observer is that: it runs after each
# update with the values the update left, and only then. (Sampling
# inside a definition, the book's other use, is a snapshot: see
# c02_translate. Every read in a definition is a dependency.)
x : 0
y : 0
scene : "ball at (%d, %d)" % (x, y)
print("paint:", scene)        # paint(): reads scene after the update
