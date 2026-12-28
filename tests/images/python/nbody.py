"""The n-body problem, from the Computer Language Benchmarks Game: floating point in pure Python."""
PI = 3.14159265358979323
SOLAR_MASS = 4 * PI * PI
DAYS = 365.24
BODIES = [
    ([0.0, 0.0, 0.0], [0.0, 0.0, 0.0], SOLAR_MASS),
    ([4.84143144246472090e00, -1.16032004402742839e00, -1.03622044471123109e-01],
     [1.66007664274403694e-03 * DAYS, 7.69901118419740425e-03 * DAYS, -6.90460016972063023e-05 * DAYS],
     9.54791938424326609e-04 * SOLAR_MASS),
    ([8.34336671824457987e00, 4.12479856412430479e00, -4.03523417114321381e-01],
     [-2.76742510726241480e-03 * DAYS, 4.99852801234917238e-03 * DAYS, 2.30417297573763929e-05 * DAYS],
     2.85885980666130812e-04 * SOLAR_MASS),
    ([1.28943695621391310e01, -1.51111514016986312e01, -2.23307578892655734e-01],
     [2.96460137564761618e-03 * DAYS, 2.37847173959480950e-03 * DAYS, -2.96589568540237556e-05 * DAYS],
     4.36624404335156298e-05 * SOLAR_MASS),
    ([1.53796971148509165e01, -2.59193146099879641e01, 1.79258772950371181e-01],
     [2.68067772490389322e-03 * DAYS, 1.62824170038242295e-03 * DAYS, -9.51592254519715870e-05 * DAYS],
     5.15138902046611451e-05 * SOLAR_MASS),
]
PAIRS = [(a, b) for i, a in enumerate(BODIES) for b in BODIES[i + 1 :]]


def advance(dt, steps):
    for _ in range(steps):
        for ((x1, y1, z1), v1, m1), ((x2, y2, z2), v2, m2) in PAIRS:
            dx, dy, dz = x1 - x2, y1 - y2, z1 - z2
            force = dt * ((dx * dx + dy * dy + dz * dz) ** -1.5)
            for v, mass, sign in ((v1, m2, -1), (v2, m1, 1)):
                v[0] += sign * dx * mass * force
                v[1] += sign * dy * mass * force
                v[2] += sign * dz * mass * force
        for position, velocity, _ in BODIES:
            for axis in range(3):
                position[axis] += dt * velocity[axis]


def energy():
    total = sum(0.5 * mass * sum(v * v for v in velocity) for _, velocity, mass in BODIES)
    for (p1, _, m1), (p2, _, m2) in PAIRS:
        total -= m1 * m2 / sum((a - b) ** 2 for a, b in zip(p1, p2)) ** 0.5
    return total


momentum = [sum(velocity[axis] * mass for _, velocity, mass in BODIES) for axis in range(3)]
BODIES[0][1][:] = [-p / SOLAR_MASS for p in momentum]
print(f"{energy():.9f}")
advance(0.01, 15_000)
print(f"{energy():.9f}")
