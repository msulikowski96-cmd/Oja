// node --test tests/
const test = require('node:test');
const assert = require('node:assert');
require('../patch/routeOptimizer.js');

const NOW = Date.parse('2026-12-22T08:00:00Z');
const START = { latitude: 52.23, longitude: 21.01 };

/** Uruchamia moduł z atrapami pozostałych modułów aplikacji i minimalnym Reactem. */
function load(env = {}) {
  const calls = { geocode: [], position: 0 };
  let hooks = [];
  let cursor = 0;
  let effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = initial;
      const slot = hooks;
      return [hooks[i], (f) => { slot[i] = f(slot[i]); }];
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!same(hooks[i], deps)) { hooks[i] = deps; effects.push(fn); }
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!hooks[i] || !same(hooks[i].deps, deps)) hooks[i] = { deps, value: fn() };
      return hooks[i].value;
    },
  };
  const modules = {
    8: React,
    1199: { useQuery: (options) => { calls.query = options; return env.query; } },
    1956: { queryKeys: { orders: { lists: { state: (s) => ['orders', s] } } } },
    2615: {
      getForegroundPermissionsAsync: async () => ({ granted: env.granted !== false }),
      getLastKnownPositionAsync: async () => { calls.position++; return env.position === null ? null : { coords: env.position || START }; },
      getCurrentPositionAsync: async () => { throw new Error('brak GPS'); },
    },
    2826: { ORDER_STATES_DTO: { Awaiting: 'Awaiting', Assigned: 'Assigned' } },
    2842: { getOrders: async (request) => { calls.request = request; return []; } },
    3333: { mapCourierOrderFromDto: (dto) => ({ mapped: dto }) },
    3445: { geocode: async (q) => { calls.geocode.push(q); return env.geocode(q); } },
    3449: { getPickupAddressWithLocationOverride: (id, address) => address },
    3451: { default: { fromAddressInfo: (a) => ({ hasLocation: !!a.location, location: a.location, destinationString: a.street }) } },
  };
  const exports = {};
  globalThis.__routeOptimizerModule(globalThis, (id) => modules[id], null, null, {}, exports);
  const render = (orders, state = 'Assigned') => {
    if (!env.query || orders !== env.query.data) env.query = { data: orders, isLoading: false };
    cursor = 0;
    effects = [];
    const result = exports.useOrdersQuery(state);
    effects.forEach((e) => e());
    return result;
  };
  return { exports, calls, render, env };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const ids = (result) => result.data.map((o) => o.orderId);
const order = (orderId, latitude, extra = {}) => ({
  orderId,
  pickupAddress: { street: 'ulica ' + orderId, location: latitude === null ? null : { latitude, longitude: 21.01 } },
  dateTime: { cancellationDate: null, dateTimeRange: {} },
  ...extra,
});

const optimize = load().exports.__optimizeStops;
const seeded = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const km = (a, b) => {
  const r = Math.PI / 180;
  const h = Math.sin(((b.latitude - a.latitude) * r) / 2) ** 2 +
    Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(((b.longitude - a.longitude) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
const length = (stops, route) => route.reduce((sum, s, i) => sum + km(i ? stops[route[i - 1]] : START, stops[s]), 0);
const randomStops = (n, rnd) => Array.from({ length: n }, () => ({
  latitude: 52.1 + rnd() * 0.3, longitude: 20.8 + rnd() * 0.45, deadline: null,
}));

test('trasa jest najkrótsza z możliwych (porównanie ze wszystkimi kolejnościami)', () => {
  const permutations = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => permutations(a.filter((_, j) => j !== i)).map((p) => [x, ...p])));
  const all = permutations([0, 1, 2, 3, 4, 5, 6]);
  const rnd = seeded(7);
  for (let k = 0; k < 40; k++) {
    const stops = randomStops(7, rnd);
    const best = Math.min(...all.map((p) => length(stops, p)));
    assert.ok(length(stops, optimize(stops, START, NOW)) <= best * 1.0001);
  }
});

test('punkt z kończącym się oknem czasowym jest odbierany wcześniej', () => {
  const at = (latitude, minutes) => ({ latitude, longitude: 21.01, deadline: minutes === null ? null : NOW + minutes * 60000 });
  const stops = [at(52.25, null), at(52.27, null), at(52.10, 30)];
  assert.strictEqual(optimize(stops, START, NOW)[0], 2);
  stops[2].deadline = NOW + 600 * 60000;
  assert.strictEqual(optimize(stops, START, NOW)[2], 2);
});

test('zwraca każdy punkt dokładnie raz, także dla 0, 1 i 60 punktów', () => {
  for (const n of [0, 1, 2, 3, 26, 60]) {
    const stops = randomStops(n, seeded(n + 1));
    assert.deepStrictEqual([...optimize(stops, null, NOW)].sort((a, b) => a - b), stops.map((_, i) => i));
  }
});

test('zakładka "Oczekujące" działa jak w oryginale', () => {
  const app = load();
  const data = [order(2, 52.3), order(1, 52.24)];
  const result = app.render(data, 'Awaiting');
  assert.strictEqual(result, app.env.query);
  assert.strictEqual(app.calls.query.refetchInterval, 60000);
  assert.deepStrictEqual(app.calls.query.select([1]), [{ mapped: 1 }]);
  app.calls.query.queryFn({ signal: 's' });
  assert.deepStrictEqual(app.calls.request, { pathParams: { state: 'Awaiting' }, signal: 's' });
});

test('"W realizacji" układa się po przyjęciu nowego punktu', async () => {
  const app = load();
  const first = [order('c', 52.4), order('a', 52.24)];
  app.render(first);
  await tick();
  assert.deepStrictEqual(ids(app.render(first)), ['a', 'c']);

  const second = [...first, order('b', 52.3)];
  assert.deepStrictEqual(ids(app.render(second)), ['a', 'c', 'b']);
  await tick();
  const result = app.render(second);
  assert.deepStrictEqual(ids(result), ['a', 'b', 'c']);
  assert.strictEqual(result.isLoading, false);
  assert.strictEqual(app.calls.query.refetchInterval, false);
});

test('odebranie punktu nie przestawia reszty ani nie przelicza trasy', async () => {
  const app = load();
  const all = [order('c', 52.4), order('a', 52.24), order('b', 52.3)];
  app.render(all);
  await tick();
  const before = app.calls.position;
  app.env.position = { latitude: 52.5, longitude: 21.01 };
  const rest = [all[0], all[2]];
  app.render(rest);
  await tick();
  assert.deepStrictEqual(ids(app.render(rest)), ['b', 'c']);
  assert.strictEqual(app.calls.position, before);
});

test('brak współrzędnych: geokodowanie, a nieznany adres na końcu', async () => {
  const app = load({ geocode: async (q) => (q === 'ulica g' ? { latitude: 52.25, longitude: 21.01 } : null) });
  const data = [order('x', null), order('c', 52.4), order('g', null)];
  app.render(data);
  await tick();
  assert.deepStrictEqual(ids(app.render(data)), ['g', 'c', 'x']);
  const more = [...data, order('d', 52.35)];
  app.render(more);
  await tick();
  assert.strictEqual(app.calls.geocode.length, 2);
});

test('błąd geokodowania, brak GPS i anulowane zlecenia niczego nie psują', async () => {
  const app = load({ granted: false, geocode: async () => { throw new Error('offline'); } });
  const gone = order('z', 52.24, { dateTime: { cancellationDate: new Date(), dateTimeRange: {} } });
  const data = [gone, order('x', null), order('a', 52.24)];
  app.render(data);
  await tick();
  assert.deepStrictEqual(ids(app.render(data)), ['a', 'x', 'z']);
  assert.strictEqual(app.calls.position, 0);
  app.env.geocode = async () => ({ latitude: 52.2, longitude: 21.01 });
  const refreshed = [...data];
  app.render(refreshed);
  await tick();
  assert.strictEqual(app.calls.geocode.length, 2);
});

test('brak danych podczas ładowania', () => {
  assert.strictEqual(load().render(undefined).data, undefined);
});
