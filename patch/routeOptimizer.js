/**
 * Zamiennik modułu `useOrdersQuery` aplikacji Vetlab&Veteo 0.6.5 (moduł Metro 3332).
 *
 * Zapytanie o zlecenia działa dokładnie jak w oryginale. Jedyna różnica: zlecenia
 * w stanie "Assigned" (zakładka "W realizacji") są układane w optymalną trasę.
 * Trasa jest liczona od nowa, gdy w zakładce pojawi się nowy punkt, czyli także
 * po przyjęciu zlecenia z "Oczekujących". Odebranie punktu nie zmienia kolejności reszty.
 *
 * Plik jest kompilowany hermesc i wstawiany do bundla przez patch/patch_bundle.py.
 */
globalThis.__routeOptimizerModule = function (global, require, importDefault, importAll, module, exports) {
  // Numery modułów Metro w bundlu 0.6.5 (versionCode 81).
  var M_REACT = 8;
  var M_REACT_QUERY = 1199;
  var M_QUERY_KEYS = 1956;
  var M_EXPO_LOCATION = 2615;
  var M_ORDER_STATES = 2826;
  var M_ORDERS_API = 2842;
  var M_MAP_ORDER = 3333;
  var M_GEOCODE = 3445;
  var M_ADDRESS_OVERRIDE = 3449;
  var M_MAP_LOCATION = 3451;

  var AWAITING_REFETCH_MS = 60000;

  // Szacowanie czasu przejazdu: linia prosta * współczynnik dróg / średnia prędkość.
  var ROAD_FACTOR = 1.3;
  var SPEED_KM_PER_MIN = 40 / 60;
  var STOP_MIN = 4;
  // Każda minuta spóźnienia względem okna czasowego "kosztuje" tyle co 1 km drogi.
  var LATE_KM_PER_MIN = 1;

  var GEOCODE_TIMEOUT_MS = 8000;
  var LOCATION_TIMEOUT_MS = 6000;
  var LAST_POSITION_MAX_AGE_MS = 120000;
  var ACCURACY_BALANCED = 3;

  // ---------------------------------------------------------------- algorytm

  function distanceKm(a, b) {
    var rad = Math.PI / 180;
    var s1 = Math.sin(((b.latitude - a.latitude) * rad) / 2);
    var s2 = Math.sin(((b.longitude - a.longitude) * rad) / 2);
    var h = s1 * s1 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * s2 * s2;
    return 12742 * Math.asin(Math.min(1, Math.sqrt(h))) * ROAD_FACTOR;
  }

  /**
   * stops: [{latitude, longitude, deadline: ms | null}], start: {latitude, longitude} | null.
   * Zwraca kolejność indeksów. Kilka tras startowych, każda ulepszana przez 2-opt i Or-opt.
   */
  function optimizeStops(stops, start, now) {
    var n = stops.length;
    var i, j;
    var identity = [];
    for (i = 0; i < n; i++) identity.push(i);
    if (n < 2) return identity;

    var fromStart = [];
    var dist = [];
    var due = [];
    for (i = 0; i < n; i++) {
      fromStart.push(start ? distanceKm(start, stops[i]) : 0);
      // Punkt już spóźniony liczymy od teraz: przeszłości nie da się nadrobić.
      due.push(stops[i].deadline === null ? Infinity : Math.max(0, (stops[i].deadline - now) / 60000));
      dist.push([]);
      for (j = 0; j < n; j++) dist[i].push(distanceKm(stops[i], stops[j]));
    }

    function cost(order) {
      var km = 0;
      var late = 0;
      for (var k = 0; k < n; k++) {
        var s = order[k];
        km += k === 0 ? fromStart[s] : dist[order[k - 1]][s];
        var arrival = km / SPEED_KM_PER_MIN + k * STOP_MIN;
        if (arrival > due[s]) late += arrival - due[s];
      }
      return km + late * LATE_KM_PER_MIN;
    }

    function nearestNeighbour(first) {
      var used = [];
      var order = [];
      var current = first;
      while (true) {
        if (current >= 0) {
          used[current] = true;
          order.push(current);
        }
        if (order.length === n) return order;
        var best = -1;
        var bestKm = Infinity;
        for (var k = 0; k < n; k++) {
          if (used[k]) continue;
          var km = current < 0 ? fromStart[k] : dist[current][k];
          if (km < bestKm) {
            bestKm = km;
            best = k;
          }
        }
        current = best;
      }
    }

    function improve(order) {
      var bestCost = cost(order);
      var improved = true;
      while (improved) {
        improved = false;
        for (var a = 0; a < n; a++) {
          for (var b = 0; b < n; b++) {
            if (a === b) continue;
            var candidate;
            var c;
            if (b > a) {
              candidate = order.slice(0, a).concat(order.slice(a, b + 1).reverse(), order.slice(b + 1));
              c = cost(candidate);
              if (c < bestCost - 1e-9) {
                order = candidate;
                bestCost = c;
                improved = true;
              }
            }
            for (var len = 1; len <= 3 && a + len <= n; len++) {
              var rest = order.slice(0, a).concat(order.slice(a + len));
              if (b > rest.length) continue;
              candidate = rest.slice(0, b).concat(order.slice(a, a + len), rest.slice(b));
              c = cost(candidate);
              if (c < bestCost - 1e-9) {
                order = candidate;
                bestCost = c;
                improved = true;
              }
            }
          }
        }
      }
      return { order: order, cost: bestCost };
    }

    var seeds = [identity, nearestNeighbour(start ? -1 : 0)];
    seeds.push(
      identity.slice().sort(function (x, y) {
        return due[x] === due[y] ? x - y : due[x] < due[y] ? -1 : 1;
      })
    );
    // Przy większej liczbie punktów ograniczamy starty, żeby nie blokować interfejsu.
    var extra = n <= 12 ? n : n <= 25 ? 4 : 0;
    for (i = 0; i < extra; i++) seeds.push(nearestNeighbour(i));

    var best = null;
    for (i = 0; i < seeds.length; i++) {
      var result = improve(seeds[i]);
      if (best === null || result.cost < best.cost - 1e-9) best = result;
    }
    return best.order;
  }

  // ------------------------------------------------------------ dane wejściowe

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('timeout'));
      }, ms);
      promise.then(
        function (value) {
          clearTimeout(timer);
          resolve(value);
        },
        function (error) {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  /** Ostatnia znana lub bieżąca pozycja kierowcy. Nigdy nie pyta o uprawnienia. */
  function getDriverPosition() {
    return Promise.resolve()
      .then(function () {
        var location = require(M_EXPO_LOCATION);
        return location.getForegroundPermissionsAsync().then(function (permission) {
          if (!permission || !permission.granted) return null;
          return location.getLastKnownPositionAsync({ maxAge: LAST_POSITION_MAX_AGE_MS }).then(function (last) {
            if (last) return last;
            return withTimeout(
              location.getCurrentPositionAsync({ accuracy: ACCURACY_BALANCED }),
              LOCATION_TIMEOUT_MS
            ).catch(function () {
              return location.getLastKnownPositionAsync();
            });
          });
        });
      })
      .then(function (position) {
        return position ? position.coords : null;
      })
      .catch(function () {
        return null;
      });
  }

  var geocoded = new Map(); // adres -> {latitude, longitude} | null (adres nieznaleziony)

  /** Te same współrzędne, których używa mapa zlecenia. `undefined` = chwilowy błąd, warto ponowić. */
  function getStopPosition(order) {
    return Promise.resolve()
      .then(function () {
        var address = require(M_ADDRESS_OVERRIDE).getPickupAddressWithLocationOverride(
          order.orderId,
          order.pickupAddress
        );
        var place = require(M_MAP_LOCATION).default.fromAddressInfo(address);
        if (place.hasLocation) return place.location;
        var query = place.destinationString;
        if (!query) return null;
        if (geocoded.has(query)) return geocoded.get(query);
        return withTimeout(require(M_GEOCODE).geocode(query), GEOCODE_TIMEOUT_MS).then(function (found) {
          geocoded.set(query, found || null);
          return found || null;
        });
      })
      .catch(function () {
        return undefined;
      });
  }

  function getDeadline(order) {
    var range = order.dateTime && order.dateTime.dateTimeRange;
    var to = range && range.to;
    var ms = to ? new Date(to).getTime() : NaN;
    return isNaN(ms) ? null : ms;
  }

  // -------------------------------------------------------------------- trasa

  var rank = new Map(); // orderId -> miejsce na trasie
  var planned = new Set(); // zlecenia uwzględnione w ostatnim przeliczeniu
  var runningKey = null;
  var runId = 0;
  var listeners = new Set();

  function isActive(order) {
    return !(order.dateTime && order.dateTime.cancellationDate);
  }

  function planRoute(orders) {
    var active = orders.filter(isActive);
    var hasNew = active.some(function (order) {
      return !planned.has(order.orderId);
    });
    if (!hasNew) return;
    var key = active
      .map(function (order) {
        return String(order.orderId);
      })
      .sort()
      .join('|');
    if (key === runningKey) return;
    runningKey = key;
    var run = ++runId;

    Promise.all([getDriverPosition(), Promise.all(active.map(getStopPosition))])
      .then(function (results) {
        if (run !== runId) return; // w międzyczasie doszedł kolejny punkt
        var stops = [];
        var located = [];
        var unlocated = [];
        var done = new Set();
        active.forEach(function (order, index) {
          var position = results[1][index];
          if (position !== undefined) done.add(order.orderId);
          if (!position) {
            unlocated.push(order);
            return;
          }
          located.push(order);
          stops.push({
            latitude: position.latitude,
            longitude: position.longitude,
            deadline: getDeadline(order),
          });
        });
        var route = optimizeStops(stops, results[0], Date.now()).map(function (index) {
          return located[index];
        });
        rank = new Map();
        route.concat(unlocated).forEach(function (order, index) {
          rank.set(order.orderId, index);
        });
        planned = done;
        listeners.forEach(function (listener) {
          listener();
        });
      })
      .catch(function () {
        // Zostaje dotychczasowa kolejność.
      })
      .then(function () {
        if (run === runId) runningKey = null;
      });
  }

  /** Punkty spoza trasy (świeżo dodane, anulowane) zostają na końcu w kolejności z serwera. */
  function sortByRoute(orders) {
    if (rank.size === 0) return orders;
    return orders
      .map(function (order, index) {
        var place = isActive(order) ? rank.get(order.orderId) : undefined;
        return { order: order, index: index, place: place === undefined ? Infinity : place };
      })
      .sort(function (a, b) {
        return a.place === b.place ? a.index - b.index : a.place < b.place ? -1 : 1;
      })
      .map(function (item) {
        return item.order;
      });
  }

  function useRouteOrder(orders, enabled) {
    var React = require(M_REACT);
    var state = React.useState(0);
    var version = state[0];
    var setVersion = state[1];

    React.useEffect(
      function () {
        if (!enabled) return undefined;
        var listener = function () {
          setVersion(function (value) {
            return value + 1;
          });
        };
        listeners.add(listener);
        return function () {
          listeners.delete(listener);
        };
      },
      [enabled]
    );

    React.useEffect(
      function () {
        if (enabled && orders) planRoute(orders);
      },
      [enabled, orders]
    );

    return React.useMemo(
      function () {
        return enabled && orders ? sortByRoute(orders) : orders;
      },
      [enabled, orders, version]
    );
  }

  // ---------------------------------------------------------- useOrdersQuery

  function selectOrders(orders) {
    return orders.map(require(M_MAP_ORDER).mapCourierOrderFromDto);
  }

  function useOrdersQuery(orderState) {
    var states = require(M_ORDER_STATES).ORDER_STATES_DTO;
    var query = require(M_REACT_QUERY).useQuery({
      queryKey: require(M_QUERY_KEYS).queryKeys.orders.lists.state(orderState),
      queryFn: function (context) {
        return require(M_ORDERS_API).getOrders({
          pathParams: { state: orderState },
          signal: context.signal,
        });
      },
      select: selectOrders,
      refetchInterval: orderState === states.Awaiting ? AWAITING_REFETCH_MS : false,
    });
    var isRoute = orderState === states.Assigned;
    var data = useRouteOrder(query.data, isRoute);
    if (!isRoute) return query;
    // Prototyp zachowuje śledzenie użytych pól przez react-query.
    return Object.create(query, { data: { value: data, enumerable: true } });
  }

  Object.defineProperty(exports, '__esModule', { value: true });
  exports.useOrdersQuery = useOrdersQuery;
  exports.__optimizeStops = optimizeStops;
};
