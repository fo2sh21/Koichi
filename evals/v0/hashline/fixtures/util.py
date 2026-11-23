def total(items):
    s = 0
    for x in items:
        s += x
    return s


def average(items):
    if len(items) == 0:
        return 0
    return total(items) / len(items)


def clamp(v, lo, hi):
    if v < lo:
        return lo
    if v > hi:
        return hi
    return v
