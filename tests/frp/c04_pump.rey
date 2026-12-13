# frp: 4.11 direct
# The complete petrol pump (sections 4.6 to 4.11, listing 4.14): liters
# from fuel pulses times calibration (4.6), dollars at the price captured
# when the fill started (4.7), the point-of-sale lock (4.8: after the
# nozzle is hung up, the sale is sent and the pump is locked until the
# point of sale clears it), a keypad for a preset dollar amount (4.9:
# up to three digits, beeping on each key that has an effect), and the
# preset itself (4.11: slow down near it, stop at it, and lock the
# keypad once slow). Sodium spreads this over modules (LifeCycle, Fill,
# NotifyPointOfSale, Keypad, Preset) wired by Inputs and Outputs, two
# StreamLoops and a CellLoop.
#
# Here the modules are components (a def holding reactive definitions,
# instantiated at top level): life_cycle (LifeCycle and the point of
# sale's lock), fill (Fill: liters, the price captured at the start,
# dollars), keypad (Keypad) and preset (Preset), their inputs parameters
# and their outputs the return value. The keypad's gate reads
# keypadActive, which Preset computes from the keypad's value: a loop,
# a CellLoop in Sodium. Here it is a forward reference: the keypad is
# given `pr.active`, the preset instance defined after it, and its
# definition with triggers reads that as its value before the update
# (as Sodium's snapshot of the loop does). The point of sale's
# notification and the outputs are at top level. Each fold is a
# definition with triggers: recomputed only when one of its events
# fires, reading the rest as snapshots, with the events that didn't fire
# reading as None.

# ---- inputs
nozzle1:
    fuel: 1
    up: False
nozzle2:
    fuel: 2
    up: False
nozzle3:
    fuel: 3
    up: False
clear_sale:                   # from the point of sale: unlock the pump
    cleared: True
keypad:
    key: ""                   # "0" to "9", or "C"
pulses:
    n: 0
calibration : 0.1             # liters per pulse
price1 : 2.0
price2 : 2.5
price3 : 3.0

# ---- LifeCycle and the point of sale's lock: IDLE -> FILLING -> POS -> IDLE
def phase_step(p, nozzles, cleared):
    for e in nozzles:
        if e.up and p.phase == "IDLE":
            p = struct(phase = "FILLING", fuel = e.fuel, flowing = e.fuel, starts = p.starts + 1, ends = p.ends)
        elif not e.up and p.phase == "FILLING" and e.fuel == p.fuel:
            p = struct(phase = "POS", fuel = p.fuel, flowing = 0, starts = p.starts, ends = p.ends + 1)
        # (else ignored in this phase: Sodium's gate)
    if cleared and p.phase == "POS":
        p = struct(phase = "IDLE", fuel = 0, flowing = 0, starts = p.starts, ends = p.ends)
    return p

P0 = struct(phase = "IDLE", fuel = 0, flowing = 0, starts = 0, ends = 0)

def life_cycle(nozzle1, nozzle2, nozzle3, clear_sale):
    pos on nozzle1, nozzle2, nozzle3, clear_sale: phase_step(pos if pos else P0,
        [n for n in [nozzle1 ?? False, nozzle2 ?? False, nozzle3 ?? False] if n], clear_sale ?? False)
    return pos ?? P0

# ---- Fill: liters, the price captured at the start, dollars
def meter(total, pulses, cleared):
    return (0 if cleared else total) + (pulses.n if pulses else 0)

def price_of(fuel, p1, p2, p3):
    return p1 if fuel == 1 else p2 if fuel == 2 else p3 if fuel == 3 else 0.0

def fill(pulses, clear_sale, calibration, price1, price2, price3, lc):
    total on pulses, clear_sale: meter(total if total else 0, pulses ?? False, clear_sale ?? False)
    liters : (total ?? 0) * calibration
    starts : lc.starts
    fill_price on starts: price_of(lc.fuel, price1, price2, price3)      # capturePrice
    price : fill_price ?? 0.0
    return struct(liters = liters, price = price, dollars = liters * price)

# ---- Keypad and Preset
def speed_of(preset, price, dollars, liters):
    if preset == 0 or price == 0.0:
        return "FAST"
    if dollars >= float(preset):
        return "STOPPED"
    return "SLOW" if liters >= preset / price - 0.10 else "FAST"

def keypad_active_of(flowing, speed):
    return not flowing or speed == "FAST"

def key_step(k, key, cleared, active):
    if cleared:
        return struct(value = 0, beeps = k.beeps)
    if not key or not active or key.key == "":
        return k
    if key.key == "C":
        return struct(value = 0, beeps = k.beeps + 1)
    x10 = k.value * 10
    if x10 >= 1000:
        return k              # no beep
    return struct(value = x10 + (int(key.key) ?? 0), beeps = k.beeps + 1)

K0 = struct(value = 0, beeps = 0)

def keypad(keys_in, clear_sale, active):
    """Keypad: up to three digits, beeping on each key that has an effect,
    keys ignored while not active."""
    kp on keys_in, clear_sale: key_step(kp if kp else K0, keys_in ?? False, clear_sale ?? False, active)
    return kp ?? K0

def preset(ke, lc, fl):
    """Preset: the speed (fast, slow near the preset, stopped at it), and
    whether the keypad may be used."""
    speed : speed_of(ke.value, fl.price, fl.dollars, fl.liters)
    return struct(speed = speed, active = keypad_active_of(lc.flowing, speed))

# ---- the pump
lc : life_cycle(nozzle1, nozzle2, nozzle3, clear_sale)
fl : fill(pulses, clear_sale, calibration, price1, price2, price3, lc)
ke : keypad(keypad, clear_sale, pr.active)   # (pr: below, a forward reference)
pr : preset(ke, lc, fl)

def delivery_of(flowing, speed):
    if not flowing or speed == "STOPPED":
        return "OFF"
    return speed + str(flowing)

delivery : delivery_of(lc.flowing, pr.speed)

# ---- outputs
def fmt2(x):                  # "%.2f": the % operator has no %f here
    c = int(x * 100 + 0.5)
    cents = str(c % 100)
    return str(c // 100) + "." + ("0" + cents if len(cents) == 1 else cents)

def price_lcd(fuel, active, fill_price, idle):
    if active:
        return fmt2(fill_price) if active == fuel else ""
    return fmt2(idle)

lcds : [price_lcd(1, lc.fuel, fl.price, price1), price_lcd(2, lc.fuel, fl.price, price2), price_lcd(3, lc.fuel, fl.price, price3)]
print("delivery %s | preset %d | $%s | %sL | prices %s" % (delivery, ke.value, fmt2(fl.dollars), fmt2(fl.liters), lcds))

clears on clear_sale: clears + 1
beeps : ke.beeps + (clears ?? 0)  # sBeep: NotifyPointOfSale's orElse the keypad's
print("beep", beeps)

ends : lc.ends
sale on ends: struct(fuel = lc.fuel, price = fl.price, dollars = fl.dollars, liters = fl.liters)   # sSaleComplete
print("sale complete: fuel %d, %sL at %s = $%s" % (sale.fuel, fmt2(sale.liters), fmt2(sale.price), fmt2(sale.dollars))) if sale else None
