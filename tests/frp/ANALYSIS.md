# raisin and the book's FRP

How the scenarios of *Functional Reactive Programming* (Stephen
Blackheath and Anthony Jones, Manning 2016) come out as raisin reactive
programs. Each scenario is a test in this directory (run
`tests/frp.sh`; it isn't part of `test.sh`). Each test's header names
the section of the book it follows, gives a verdict, and explains what
differs. The verdicts:

- **direct**: raisin says it as the book does, or as simply.
- **workaround**: it can be said, but differently or with more work.
- **gap**: raisin can't say it.
- **n/a**: the scenario doesn't apply to raisin (the test shows why).

The comparison is mostly with Sodium, the book's library, and in chapter
6 with RxJS, Kefir.js and Flapjax.

## Where it stands

61 scenarios: **57 direct, 2 workaround, 0 gap, 2 not applicable.**

The workarounds:

- **c11_map_viewer** (11.2.1): a fetch can't be cancelled (the book
  disposes of the promises for tiles no longer needed), and a program
  can't make a call on startup, so it asks to be woken at once
  (an alarm) and makes its first calls then.
- **c12_fridgets** (12.7): the widgets are components, but the layout
  and the focus are wiring at top level, not composed through a widget
  tree as Fridgets does.

Not applicable:

- **c02_never_constant** (2.12): never exists to fill a stream argument
  that a use has nothing for; in raisin that input is left out, and a
  constant is a plain global.
- **c08_multi_send** (8.1.2): an input line gives a lone variable at
  most one value, so sends to one input can't coincide, and there is
  nothing to combine.

## The two models

The book's FRP has two types. A **stream** is a series of discrete
events; a **cell** is a value that changes over time and always has a
current value. Ten primitives build programs from them (`map`, `merge`,
`hold`, `snapshot`, `filter`, `lift`, `never`, `constant`, `sample`,
`switch`), and operational ones connect them to the world (`send`,
`listen`, `updates`, `value`, `split`, `defer`). Every input happens in
a transaction, in which all effects are simultaneous; a cell's new value
is seen from the next transaction.

raisin builds the model into the language. A **reactive variable**
(`x : expr`) is a cell: it always has a value, and is recomputed, once
per update and in source order (a topological order), when something it
reads changes. A **definition with triggers** (`x on t1, t2: expr`) is
a stream: it is computed only when a trigger fires, its other reads are
snapshots, a trigger that didn't fire reads as None, and it counts as
changed each time it fires. A **relation** (`a x on cond:`) is a
reactive keyed collection of structs: its `on` says which members an
update is for, and whether it makes one (without `on`, an event makes a
member or recomputes the one that has its key), each member has fields of
its own, and a field `del` deletes a member when it is
True, so members are created and removed as the program runs. **Components** (a
`def` of reactive definitions, instantiated as `s1 : spinner(...)`)
package logic; in a **relation of instances** (`a d on new(d, press):
dragging(...)`) each member is an instance of a component, with state of
its own, made by an event and ending itself by returning `del = True`.
`on` says what drives a definition, and `del` when a member goes. **Splits** (`n :
*list`) make each element an event in an update of its own. A program
with a `time` source and an `alarm` variable has its alarms fired at
their exact time. An input line (or a form, or a gRPC message, through
bin/raisinserve) is a transaction; the change feed (`run.mjs
--changes`, what the tests print) tells the host what it changed, after
it.

How the primitives map:

| Book | raisin |
|---|---|
| cell, `hold` | a lone variable; `x on from(t): ...` holds its last value, `x ?? init` gives hold's initial value |
| stream | a definition with triggers (an event each time it fires) |
| `map` on a cell, `lift` (any arity) | a definition reading them: `total : a + b` |
| `map` on a stream | `y on from(x): f(x)` |
| `merge` / `orElse` | `x : a ?? b` (the leftmost that changed), or `x on from(a) or from(b): ...` (all that fired: merge with a combining function) |
| `snapshot` | a read in a definition with triggers (not a trigger) |
| `filter` | `x on from(t) and ok: v` ("no event" where ok isn't True); `x on ok: v` keeps the value |
| accumulator (`accum`, `CellLoop`) | a self-reference: `count on from(click): count + 1` |
| `CellLoop` / `StreamLoop` between variables | `previous(x)`: a definition with triggers reads any variable, a later one too, as it was before the update |
| `constant` | a plain global |
| `never` | not needed (n/a) |
| `sample` | a definition that reads the cell |
| `switch` (one of a known set) | a relation of zero or one instances of a component |
| `switch` (many, created at run time) | a relation (of instances, or with fields of its own), deleting members with `del` |
| `send` / `listen` | an input line / the change feed (or a definition) |
| `updates` / `value` | `x on from(y)` / a definition that reads y |
| `split` / `defer` | `n : *list` / `n on from(t): *[v]` |
| a module or widget class | a component |
| `TimerSystem`, alarms | `time` and `alarm` |

## Chapter 1: Stop listening! (and appendix B, the six plagues)

| Test | Section | Verdict |
|---|---|---|
| c01_airline | 1.12, flight booking | direct |
| c01_plague1_order | B.1, unpredictable order | direct |
| c01_plague2_first | B.2, missed first event | direct |
| c01_plague3_state | B.3, messy state | direct |
| c01_plague45_threads_leaks | B.4 and B.5, threads and leaks | direct |
| c01_plague6_recursion | B.6, accidental recursion | direct |

- **Lift** (airline): `valid : dep <= ret`, with no wrapper type and no
  lambda: the dependency is the expression.
- **Unpredictable order**: an input line is a transaction; its changes
  are applied together, and the change feed has the result, once. Given
  as two lines, they are two transactions, and the flicker shows, as two
  separate `send()`s would in Sodium.
- **Missed first event**: startup evaluates the whole program
  before any input is read, which is Sodium's initialization in one
  transaction, with no API.
- **Messy state**: a fold triggered by the events,
  `conn on from(connect) or from(net) or from(ack): step(...)`, sees every event that fired in
  the update (the others read as None), so simultaneous events, "the
  connection completed synchronously", need no code of their own.
- **Threads and leaks**: one thread, one update at a time, nothing
  registered, so nothing to leak. A part no longer wanted (a closed
  dialog) is an instance of a component in a relation of instances,
  made when it opens and deleted when it closes: then nothing in it is
  computed.
- **Recursion**: only input changes reactive variables, and a
  definition reads only what is above it (or, with triggers, any
  variable as it was before the update, `previous(x)`), so a cycle doesn't compile and
  nothing can `send()` from inside the graph. Sodium checks the latter
  at run time.

## Chapter 2: Core FRP

| Test | Section | Verdict |
|---|---|---|
| c02_clearfield | 2.1, clearfield (stream, map) | direct |
| c02_label_reverse | 2.5, label and reverse (cell, map on cells) | direct |
| c02_gamechat | 2.6, gamechat (merge, orElse) | direct |
| c02_merge_simultaneous | 2.6.1, simultaneous events | direct |
| c02_merge_many | 2.6.2, collection variants of merge | direct |
| c02_redgreen | 2.7, redgreen (hold) | direct |
| c02_translate | 2.8, translate (snapshot) | direct |
| c02_spinner | 2.9, spinner (accumulator, forward reference) | direct |
| c02_snapshot_old_new | 2.9.4, does snapshot see the old value? | direct |
| c02_nonegative | 2.10, nonegative (filter) | direct |
| c02_add | 2.11, add (lift) | direct |
| c02_never_constant | 2.5.2 and 2.12, constant and never | n/a |
| c02_rt_read_state | 2.13, don't read outside state | direct |
| c02_rt_modify_state | 2.13, don't modify outside state | direct |
| c02_rt_unique_id | 2.13, unique ID per message | direct |
| c02_rt_split | 2.13, tuple and split | direct |

- **Cells and streams are both there.** A plain definition is a cell; a
  definition with triggers is a stream. The difference shows in
  clearfield: a plain definition mapping each click to `""` changes only
  if its value differs, so it never clears; `cleared on from(clear): ""` fires
  on every click.
- **merge** is `a ?? b` (Sodium's `orElse`: the leftmost that changed)
  or, with a combining function, a definition with several triggers:
  every event that fired is present, and the expression combines them
  (c02_merge_simultaneous keeps both the deselect and the select).
- **snapshot** is any non-trigger read in a definition with triggers
  (`latin on from(translate): latin_of(english)`). **Old or new value**
  (2.9.4): a definition sees what is above it already recomputed in
  this update; `previous(x)` is x's value from before the update, as
  Sodium's snapshot gives, wherever x is defined. The program says which.
- **hold, filter, accumulators** are a definition with triggers keeping
  its value between events, a condition in its `on` (a filter,
  `x on from(t) and ok: v`: "no event" where ok doesn't hold), and a self-reference (the previous value; the first time,
  the identity, so `count + 1` counts from 0 with no initial value).
- **Referential transparency** is enforced rather than asked for:
  functions can't refer to reactive variables (a compile error), the
  module is frozen after startup (an update that mutates a global
  fails), and the type checker rejects definitions that mutate what
  they didn't make. Struct blocks give unique IDs for free (each value's
  `id`, a relation member's too, is the previous one's + 1), which Sodium builds from a StreamLoop,
  a hold, a snapshot and a split.

## Chapter 3: Some everyday widget stuff

| Test | Section | Verdict |
|---|---|---|
| c03_spinner_widget | 3.1, SSpinner as a standalone widget | direct |
| c03_form_validation | 3.2, form validation | direct |

- A widget is a **component**: written once, instantiated as often as
  wanted, each instance with its own state, its inputs as parameters and
  its outputs as the return value. The spinner's StreamLoop (the text
  set from a value parsed from the text) is the self-reference of
  `text on typed, plus, minus`.
- Form validation: each email row is a component, so an edit recomputes
  only its row. Instances are written out one by one: the book's loop
  building rows has no counterpart for components (a relation of instances
  source would be the run-time version).

## Chapter 4: Writing a real application (the petrol pump)

| Test | Section | Verdict |
|---|---|---|
| c04_lifecycle | 4.4, LifeCycle | direct |
| c04_pump | 4.6 to 4.11, the complete pump | direct |

- The book's modules (LifeCycle, Fill, Keypad, Preset) are components,
  their Inputs and Outputs parameters and return values. The loop
  between Keypad and Preset (the keypad's gate reads whether the preset
  is active, which depends on the keypad's value) is closed by
  `previous`: the keypad reads `previous(pr).active`, as it was before the update,
  as Sodium's snapshot of a CellLoop does.
- Each fold is a definition triggered by its events, reading the rest
  as snapshots: the price captured at the start of a fill, the keypad
  ignoring keys while locked, the sale on hang-up.
- The lifecycle is simpler than the book's: the nozzles carry their
  fuel, so a merge and a fold with a phase replace whenLifted,
  whenSetDown, three orElses, a filterOptional over a snapshot and a
  CellLoop.
- **Optional has no counterpart.** With contagious None (the default in
  a reactive program), None means "absent or failed" and propagates
  through operations; `x == None` doesn't compile, and `??` is the only
  test. "No fill" is fuel 0, a sentinel; a value that may be absent
  says `?? None` wherever it flows.

## Chapter 5: New concepts

| Test | Section | Verdict |
|---|---|---|
| c05_compositionality | 5.3, lack of compositionality illustrated | direct |

The chapter's scenario is the drawing program's cursor: one click gives
a deselect and a select in one transaction, and the book keeps both by
deciding at the merge how they combine
(`sSelected.merge(sDeselected, append)`). Here the set of selected items
is a fold triggered by both, which sees both in that transaction and
applies them in the order it chooses: the decision is local, as the
book asks. The rest of the chapter is argument; on immutability (5.5),
struct values are immutable and the frozen module and the type checker
catch mutation.

## Chapter 6: FRP on the web (RxJS, Kefir.js, Flapjax)

| Test | Section | Verdict |
|---|---|---|
| c06_connect_dots | 6.2.3, scan | direct |
| c06_line_stretch | 6.2.4, withLatestFrom | direct |
| c06_select | 6.3, BehaviorSubject (and Kefir, Flapjax) | direct |
| c06_glitch | 6.4.1, glitches in combineLatest | direct |
| c06_autocomplete | 6.6, autocomplete | direct |

- **No glitches**: c06_glitch prints 101, 202, as Sodium does (RxJS
  prints 101, 102, 202). Each definition is recomputed at most once per
  update, after everything it reads, and the change feed has the
  result.
- **scan** is a self-reference; **withLatestFrom** is a snapshot
  (`line on up` reading the last down), including its "nothing until
  there has been a mouse-down": down is None until it fires.
- **BehaviorSubject**, startWith, toProperty: a cell with an initial
  value, which every variable is.
- **Hot and cold observables** don't arise: inputs are input lines, and
  a cold observable is a list.
- **Autocomplete**: debounce is an alarm 100 ms after the last key,
  fired by the runtime at exactly its time; calm is free, as a computed
  variable changes only when its value differs, so the same query is
  never looked up twice; lookups are outgoing gRPC calls (a relation
  `Lookup_call`) and replies incoming (`Lookup_reply`).

## Chapter 7: Switch

| Test | Section | Verdict |
|---|---|---|
| c07_sample | 7.1, sample | direct |
| c07_tv_remote | 7.2, switch: the TV remote | direct |
| c07_zombies | 7.3 to 7.5, zombies: characters, a bite, creation and destruction | direct |
| c07_drag_invalid_states | 7.8, removing invalid states (flatMapLatest) | direct |
| c07_screens | 7.9, switching between screens | direct |

`switch` builds FRP from FRP: the graph changes as the program runs.
raisin compiles a fixed graph but covers the book's uses of switch
with two constructs:

- **One of a known set** (the TV channels, the screens, the drag): a
  relation of zero or one instances of a component, made by an event
  (`a tuned on new(tuned, pick) or ...: channel(...)`, keyed by the
  channel; `a dr on (dr is None) == (mouse.kind == "down" and grab !=
  ""): drag(...)`: a press where there is no drag makes one) and ended by `del` in what the instance returns. Once
  deleted nothing in it is computed (a channel not shown costs nothing);
  a new one begins with fresh state (a new game); while it lives it can
  assume it should (the drag logic needs no "am I dragging?" check, and
  ends itself on mouse-up: flatMapLatest's takeUntil). Where the natural
  description is a condition (the selected channel), it takes an event
  to make the instance and the condition's negation to end it.
- **Many of a kind, created at run time** (the zombies): a relation,
  `a char on new(char, arrival) or (char is not None and tick.n >
  char.at):`, which says that an arrival
  makes a character and a tick (which names none) steps every one,
  each from its own fields as they were, reading all the others as they
  were before the tick (`[c for c in char]`, Sodium's snapshot of the
  scene); a field `del` (a zombie in a hole) removes it when it is True.
  A bite is a change of the kind field, which picks the logic: the
  switch is data, not a replaced graph, but the logic stays per
  character.
- **sample** is a definition that reads the cell, recomputed after each
  update that changes what it reads (a paint), or the change feed, which
  the host reads after each update.

What differs from Sodium: an update of a relation recomputes the members
its `on` is True for (each field only if what it reads
changed), where Sodium's per-character graph recomputes only what a
change reaches; and a member is data in one relation, not a graph of its
own (it can't hold a relation; it can be an instance of a component,
with state of its own). The big merges of 7.6 don't arise.

## Chapter 8: Operational primitives

| Test | Section | Verdict |
|---|---|---|
| c08_stream_send_listen | 8.1.1, send and listen on a stream | direct |
| c08_multi_send | 8.1.2, several sends in one transaction | n/a |
| c08_cell_send_listen | 8.1.3, send and listen on a cell | direct |
| c08_updates_value | 8.4, updates and value | direct |
| c08_split | 8.5, split | direct |
| c08_defer | 8.5.1, defer | direct |
| c08_addressing | 8.6, scalable addressing | direct |

- **send and listen** are input lines and the change feed. Listing 8.5's
  trap (listening outside a transaction misses the current value) can't
  happen: the feed starts with every current value, then
  after each update. The book's rules for listeners (no `send` inside
  one, no blocking) hold by construction.
- **updates** is `x on y` (y's steps, not its current value); **value**
  is a definition that reads it. One difference: a computed variable steps only when
  its value changes (calm, always on), an assigned one on every
  assignment.
- **Several sends in one transaction** don't apply: a line gives a lone
  variable at most one value (a second is refused), so there is nothing
  to combine. What a line is for is several *different* inputs at once
  (an event with its time, a form's fields, several members of a
  relation). A transaction can't span lines (there's no
  `Transaction.run` for the host).
- **split**: `n : *packet` makes each element an event in an update of
  its own, right after the packet's, so downstream logic (a plain
  accumulator, a trigger, a relation on n, a component) deals in single
  events and knows nothing of the batch. As in Sodium, the batch isn't
  atomic: the change feed has each item, and an item that fails doesn't undo
  the earlier ones. It can't loop: an item updates only what is defined
  after the split, and a split reads only what is before it.
- **defer** is a split of one item, `retry on from(timeout): *[True]`, as
  Sodium's defer is. The protocol's gate reads `idle` as it was before
  the update (`previous(idle)`), Sodium's hold delay, so the retry,
  in its own update, sees idle set by the timeout.
- **Addressing** is better than Sodium's: a relation reading another
  routes by key (a bite with a `human_id` updates that human only),
  where each Sodium character filters every bite (O(N²)). The runtime
  finds a member by an index of the key, in O(1).

## Chapter 9: Continuous time

| Test | Section | Verdict |
|---|---|---|
| c09_fwoomph_cross | 9.2, position as a function of time | direct |
| c09_periodic | 9.4, measuring time: a periodic timer | direct |
| c09_bounce | 9.4.3, the bouncing ball | direct |

- **Rasterizing time**: definitions are functions of `time`, and
  whoever moves time samples them at any rate (bin/raisinserve sends real
  time; a test's input samples it).
- **Alarms**: a program defines `alarm`, the time it next wants to
  wake, and the runtime fires `time : a` at exactly that time, before
  any input that moves time past it. So the periodic timer prints the
  book's 1000, 2000, ... interleaved with the main events, and each
  bounce of the ball is an event of its own at its exact time (the
  signals, their integrals and the solver carry over as plain
  functions).
- One difference of principle: Sodium keeps a cell's steps unobservable
  so that continuous cells make sense; in raisin every step is
  observable (the change feed has each change), so continuity is a
  convention: `time` is an input like any other.

## Chapter 10: Battle of the paradigms

| Test | Section | Verdict |
|---|---|---|
| c10_battle | 10.1 to 10.3, drag-and-drop, axis lock, Shift redraws | direct |

The book writes drag-and-drop three ways (classic state machine, FRP
with switchS, actors) and finds FRP best on invalid states, actors best
on sequence. Here each drag is an instance of a component in a relation
of instances, made by a press on an element and ended by the release,
so there's no "not dragging" state; and the document
shown is a lift of the drag and the Shift state, so 10.3 ("pressing
Shift moves the element at once") needs no code, where Sodium needs
`Operational.updates` of a lift or two snapshots merged. On mouse-up the
document takes what was shown just before (`previous(shown)`), lock
included. On sequence, raisin is where Sodium is: a drag is states
(the instance's life, its fields), not the actor's "wait for the next
message".

## Chapter 11: Programming in the real world

| Test | Section | Verdict |
|---|---|---|
| c11_lookup | 11.1, an I/O action: dictionary lookup, busy, errors | direct |
| c11_promise | 11.2, promises: early, late, lift | direct |
| c11_map_viewer | 11.2.1 and 11.2.2, map viewer, the spark idiom | workaround |
| c11_unit_test | 11.4, unit-testing the keypad | direct |

- **I/O is the host's**, which is the book's own advice made
  structural: a program can't do I/O. The book's I/O action
  (`Stream<A> -> Stream<B>`, the result in a later transaction) is
  bin/raisinserve's gRPC shape: a new member of `M_call` is a request, and
  the answer a member of `M_reply` or `M_failure` (errors as values, the
  variant type the book wishes Java had). The lookup's request is
  `request on look_up`, a snapshot of the word and of busy, so a click
  while busy is dropped for good (Sodium's gate).
- **Promises**: a definition with a trigger is a promise, None until its
  delivery fires. A definition shows it once it is there, early or late
  alike; lift is a plain definition, None until both are delivered
  (written `?? None`, as a definition that may be None must say).
- **The map viewer**: the tiles a scroll newly needs are split, and the
  calls a relation with a member for each tile, one call each (Sodium's spark, an event
  conjured from a constant, isn't needed: the list of tiles is a value).
  The workaround is in two places: a fetch can't be cancelled (a call
  made is made; a tile that arrives after scrolling away is kept), and
  no call can be made on startup (definitions with triggers and
  relations aren't computed then), so the program asks to be woken at
  once and makes its first calls then.
- **Unit testing**: a component is tested alone, inputs in and outputs
  compared, as the book tests a module (every test here works so); its
  pure step function can be tested as plain code too.
- **Distributed processing** (11.3) is discussion; its point, that
  consistency is local and a stream over the network is messages, is
  what bin/raisinserve's gRPC does (tests/grpc.sh runs three programs
  calling one another).

## Chapter 12: Helpers and patterns

| Test | Section | Verdict |
|---|---|---|
| c12_calm | 12.1, calming | direct |
| c12_pause | 12.2, pausing a game clock | direct |
| c12_junction | 12.3, junction / client registry | direct |
| c12_writable_remote | 12.4, writable remote values, lens | direct |
| c12_persistence | 12.5, persistence | direct |
| c12_fridgets | 12.7, an FRP-based GUI system | workaround |

- **calm** is built in for computed variables and never applies to
  assigned ones. Sodium doesn't auto-calm because not every value has
  equality and comparing large values costs; raisin pays that cost on
  every recomputation (functions compare by identity). An event that
  must repeat is a definition with triggers, which fires even with the
  same value. The change feed is calm too: it has a value only when its repr
  differs, so an assigned variable given the value it has shows once
  (c12_calm counts the assignments with a trigger instead).
- **The pausable clock**: the pause state is a fold triggered by pause
  and resume only, reading the clock as a snapshot; the game clock is a
  lift.
- **The junction**: a relation made by registrations
  (`a client on new(client, register) or matching(client, notify) or
  matching(client, leave):`: each carries the client's key, `client_id`,
  which says whose it is; a leave deletes it, `del: matching(client,
  leave)`), a member per
  application, updated by notify events for its id, removed when it
  leaves; the notification area is a definition over all members
  (`for c in client`), as CellJunction's combination is.
- **Writable remote values**: each form field is a component (the
  book's VTextField on a lens), showing its part of the remote value
  (the getter) and writing the whole value with its part replaced (the
  setter) on an edit of its own, reading the remote value as a
  snapshot, so the back end's echo doesn't write again; the fields'
  writes are merged into the calls (StreamJunction).
- **Persistence**: the book's pattern (state0 in, a lift of the state
  out, a snapshot on save) is direct. raisin also has its own answer:
  `--journal=FILE` records every input line and replays them at start,
  so all state, relations included, comes back with no code (event
  sourcing: the journal grows, and a program changed between runs
  replays old inputs into new logic).
- **Unique IDs** (12.6, Supply) aren't needed: struct blocks and
  relations give ids.
- **Fridgets**: each widget is a component (a text field taking the
  keys while focused, a button counting presses), and submitting is a
  snapshot of the fields on the button's press. What stays wiring is
  what Fridgets composes: the layout (positions in a table, not computed
  from desired sizes by a FrFlow) and the focus (kept at top level, not
  passed through a widget tree). raisin's own GUI is HTML instead:
  bin/raisinserve renders templates from the reactive variables and posts
  forms back as inputs.

## Chapter 13: Refactoring

| Test | Section | Verdict |
|---|---|---|
| c13_drag_refactor | 13.2 to 13.5, drag-and-drop: floating element, click vs drag, refactoring | direct |

The book's claim is that FRP refactoring is mechanical: draw circles
around groups of statements in the dependency diagram and make each a
module. That carries over. DragPending, Dragging, DrawFloating and the
document are separate groups of definitions, as in figure 13.8, though
the loop between them (the document depends on the drop, the drop on the
drag, the drag on the pending phase, the pending phase on the document)
is closed by `previous`, as Sodium closes it with a CellLoop.
Each group is triggered only by its events. The features (the element
floats while dragged; a click with a small wobble isn't a drag) work.

## Chapter 14: Adding FRP to existing projects

| Test | Section | Verdict |
|---|---|---|
| c14_immutable_library | 14.2, changing to immutable data structures | direct |
| c14_player | 14.3, streams instead of callbacks: player and controller | direct |

- **Immutability**: an accum over an immutable library is a
  self-reference returning a new dict; the mutable version is caught by
  freezing and by the type checker.
- **Callbacks to streams**: only the book's "radical way" exists, and
  it's natural: the next track is chosen in the same update as the end
  of the last (`player on player_ev`), so there's no observable moment
  between tracks; the book's "conservative way", a thread, can't be
  written.
- Initialization in one transaction (14.4) is startup; the
  junction (14.5) is c12_junction; cells replacing mutable variables
  (14.6) is the whole model.
- Converting "in small chunks", with a bridge between imperative and FRP
  code, has no direct analogue: a raisin program is reactive at its
  top level, and its bridge to other code is the host's I/O (stdin,
  HTTP, gRPC). Embedding it means running it as a process or Wasm module
  and talking to it.

## Chapter 15: Future directions

No scenarios, but several of the book's wishes describe raisin:
auto-lifting (15.4.1: `c <- a + b` is `c : a + b`); implicit forward
references for accumulators (15.4.2: a self-reference); and FRP database
applications (15.6: each cell persistent, a web application as a
function from requests to responses, per-user state created by switch),
which is bin/raisinserve with `--journal`, gRPC's `M_request` and
`M_response`, and a relation with triggers for per-user state. The REPL
echoes each change as it happens and the type checker reports every
reactive variable's type (15.7, visualization and debugging).

## Tradeoffs

### Where raisin matches or beats the book

- **Syntax**: lift, map, accumulators, filters, snapshots and merges are
  ordinary expressions and short definition heads, with no wrapper
  types, lambdas or explicit loops: the syntax the book wishes for in
  chapter 15.
- **The plagues are banished, several statically**: no listener
  registration (no leaks, no missed first event), no `send` from inside
  the graph, cycles rejected at compile time (loops only through
  `previous`), functions can't read reactive state, and mutation is
  caught by freezing and by the type checker. Sodium enforces most of
  this at run time or by convention.
- **Glitch freedom and transactions** hold by construction: one input
  line is one update, recomputed in topological order, the change feed
  after.
- **Keyed collections**: relations route by key (c08_addressing), and a
  relation gives many-of-a-kind logic without the book's
  maps of streams re-merged on every change (7.6).
- **I/O and persistence**: gRPC relations are the book's I/O action
  shape; the journal is persistence with no code; alarms give exact
  time with I/O still in the host.
- **calm** is built in, and a static type checker types every reactive
  variable (a trigger that may not have fired is `T | None`).

### Where it differs, and what that costs

- **The graph is compiled.** Variables are named, top-level and finite;
  there are no cells of cells. Run-time structure is a relation
  (members are data in one relation, visited on every change
  its block reads), its members instances of components or not. Sodium's
  graph built at run time is more general: a member can't hold a
  relation of its own, and logic can't be passed around as a value.
- **Calm by default.** A computed variable changes only when its value
  differs, which removes redundant work but means a plain definition
  can't be an event that repeats: events are definitions with triggers.
  Choosing between `x : ...` and `x on from(t): ...` is the one decision every
  derived value needs.
- **Every step is observable**, so continuous time is a convention
  (chapter 9).
- **None instead of Optional.** With contagious None, None is "absent or
  failed" and propagates; `??` is the only test, a definition that may be
  None says `?? None`, and an update in which a value is None where it
  may not be fails as a whole (reported on stderr). That makes failure
  safe but makes "absent" a sentinel or a `??` everywhere it flows
  (c04_lifecycle).
- **No cancellation of I/O**, and **no I/O on startup** (a
  program asks to be woken: c11_map_viewer).
- **Splits aren't atomic** (as in Sodium): the items are separate
  updates.

### Pitfalls in raisin, found along the way

- **Contagious None and familiar idioms**: `x or default` stays None,
  `x == None` doesn't compile, `type(None)` is None; `??` is the spelling.
- **A plain reader of an event** (a definition with triggers that hasn't
  fired) is None until it fires (an explicit None, so what reads it is
  computed with it); write `x ?? default` for a value till then.
- **Shadowing a builtin** with a reactive variable turns its uses into
  self-references (`reversed : ... reversed(...)`).
- **Partial updates** of struct blocks keep a field whose dependencies
  didn't change, so a field meant to change with an event must read it.
- `%` has no `%.2f` (c04_pump formats money by hand).

### The tradeoff in one sentence

Sodium is a library, whose streams and cells are values you can pass,
store and create at run time, at the price of verbose syntax, explicit
loops and run-time checks; raisin puts FRP in the language, concise,
glitch-free and statically checked, with streams, loops, components and
run-time collections as constructs of the language rather than values,
which covers every scenario in the book but two, cancelling I/O and
composing widgets through a tree.
