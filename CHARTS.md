# Charts to play with

Open this page [in the web REPL](https://raisinlang.github.io/raisin/CHARTS.md),
where each program below is in a text box: **Run** (or Ctrl+Enter) draws its
chart. Change anything and run it again. Hover over a mark to see its values.

What a chart may have is in
[EXTENSIONS.md](EXTENSIONS.md#charts-in-the-web-repl). In short: `data` is a
list of structs, `mark` is how each is drawn, and `x`, `y`, `color` and the like
say which field each channel shows. A misspelled field is an error before
anything runs: try `"prise"` in the first one.

## Bars

```raisin
sales = [
    struct(region = "north", fruit = "apples", price = 30),
    struct(region = "north", fruit = "pears", price = 18),
    struct(region = "south", fruit = "apples", price = 22),
    struct(region = "south", fruit = "pears", price = 41),
    struct(region = "west", fruit = "apples", price = 12),
    struct(region = "west", fruit = "pears", price = 9),
    struct(region = "west", fruit = "plums", price = 27),
]

give a chart:
    title: "Sales by region"
    data: sales
    mark: "bar"
    x: "sum(price)"
    y: "region"
    color: "fruit"
```

Try `mark: "arc"` with `theta: "sum(price)"` in place of `x` and `y`, for a pie.

## Lines

```raisin
waves = [
    struct(x = i, y = math.sin((i * speed) / 10), speed = "speed %d" % speed)
    for speed in [1, 2, 3]
    for i in range(127)
]

give a chart:
    title: "Three waves"
    data: waves
    mark: "line"
    x: "x"
    y: "y"
    color: "speed"
    width: 500
```

Try `mark: "area"`, or `row: "speed"` for a chart each.

## A heat map

```raisin
cells = [
    struct(x = x, y = y, heat = math.sin(x / 4) + math.cos(y / 3))
    for x in range(30)
    for y in range(20)
]

give a chart:
    title: "Hills and valleys"
    data: cells
    mark: "rect"
    x: "x:O"
    y: "y:O"
    color: "heat:Q"
    width: 500
    height: 320
```

Try `math.sin((x * y) / 20)` as the heat.

## A histogram

Each value is the sum of several dice, so most are near the middle.

```raisin
def rolls(count, dice):
    seed = 7
    totals = []
    for _ in range(count):
        total = 0
        for _ in range(dice):
            seed = (seed * 48271) % 2147483647
            total += seed % 6 + 1
        totals.append(struct(total = total))
    return totals

give a chart:
    title: "Dice, rolled 2,000 times"
    data: rolls(2000, 5)
    mark: "bar"
    x:
        field: "total"
        bin: True
        title: "Total"
    y: "count()"
    width: 400
```

Try 1 die, then 2. With `x: "total:O"` each total has a bar of its own.

## Points

```raisin
def flowers(count):
    seed = 11
    found = []
    for i in range(count):
        size = i % 3
        seed = (seed * 48271) % 2147483647
        length = 20 + size * 15 + seed % 20
        seed = (seed * 48271) % 2147483647
        width = 10 + size * 6 + length // 4 + seed % 9
        found.append(struct(
            kind = "daisy" if size == 0 else "poppy" if size == 1 else "tulip",
            length = length,
            width = width,
            petals = 5 + seed % 12,
        ))
    return found

give a chart:
    title: "Flowers"
    data: flowers(150)
    mark: "circle"
    x: "length"
    y: "width"
    color: "kind"
    size: "petals"
    width: 400
    height: 280
```

Try `column: "kind"` with a `width` of 180, or `mark: "boxplot"` with `x: "kind"`
and no `size`.

## Several charts

`for` gives one for each value:

```raisin
days = [
    struct(day = "2026-06-%d" % (d + 10), sun = 9 + (d * 5) % 7, rain = (d * d) % 11)
    for d in range(14)
]

give a chart for what in ["sun", "rain"]:
    title: "Hours of " + what
    data: [struct(day = d.day, hours = getattr(d, what)) for d in days]
    mark: "area"
    x: "day:T"
    y: "hours"
    width: 400
    height: 120
```

## A chart that follows events

Each `vote` adds a row, and the chart is drawn again. The lines after
`#>>>` are entered for you; enter more at the prompt below the chart, such as
`vote: struct(pet = "fish", votes = 6)`.

```raisin
take a vote

a ballot:
    pet: vote.pet
    votes: vote.votes

give chart:
    title: "Best pet"
    data: [struct(pet = b.pet, votes = b.votes) for b in ballot]
    mark: "bar"
    x: "pet"
    y: "sum(votes)"
    color: "pet"
    width: 300

#>>> vote: struct(pet = "cat", votes = 3)
#>>> vote: struct(pet = "dog", votes = 4)
#>>> vote: struct(pet = "cat", votes = 2)
```

## A chart of your clicks

Click in the box. Each click leaves a dot, and the chart counts them by
where they are, from left to right.

```raisin
take a click

a dot:
    x: click.x

give a rect:
    x: 0
    y: 0
    width: 400
    height: 300
    fill: "#eef3f8"

give a circle:
    cx: click.x
    cy: click.y
    r: 6
    fill: "tomato"

give chart:
    title: "Clicks, from left to right"
    data: [struct(part = (int(d.x) // 50) * 50) for d in dot]
    mark: "bar"
    x: "part:O"
    y:
        aggregate: "count"
        title: "Clicks"
    width: 400
    height: 120
```
