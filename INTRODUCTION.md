# Introduction

This is my vibe coded attempt to make a better high-level programming language, irony acknowledged.
Compared to many languages, [python](https://www.python.org/about/) is pretty durn good,
so raisin starts with a simplified version of python called [starlark](https://starlark-lang.org/).
The major feature which starlark lacks is support for working with state over time.
This is fortuitous, because that's the biggest opportunity for improvement to mainstream programming languages.
The raisin language is [reactive](https://www.google.com/search?q=reactive+programming).

## Reactivity

For any state that lives across function calls, use a reactive variable, at the global level, assigned with : instead of =.

The following is the same in raisin, starlark, and python:

    myConstant = 123

    def f():
      myLocal = 123
      myLocal++
      return myLocal

    def g():
      myConstant++    # not allowed in starlark, and raisin will stop you

This is raisin:

    c: math.sqrt(a*a + b*b)

Then in the REPL, you can run:

    a: 3
    b: 4

And you'll see:

    c: 5

    
