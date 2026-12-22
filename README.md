# Oja: Vetlab&Veteo 0.6.5 z automatyczną trasą

Aplikacja z wydania [1.0](https://github.com/msulikowski96-cmd/Oja/releases/tag/1.0) z jedną zmianą:
punkty w zakładce **W realizacji** układają się w optymalną trasę. Dzieje się to automatycznie,
gdy kierowca przyjmie zlecenie z **Oczekujących**. Reszta APK jest identyczna z oryginałem.

## Jak układana jest trasa

- Start to pozycja GPS kierowcy (jeśli aplikacja ma już zgodę), a przystanki to adresy odbioru.
- Kilka tras początkowych (najbliższy sąsiad, kolejność terminów, kolejność z serwera) jest
  poprawianych metodami 2-opt i Or-opt, a wygrywa najtańsza.
- Koszt to kilometry plus kara za spóźnienie względem końca okna czasowego (1 minuta = 1 km).
- Odległości to linia prosta × 1,3. Korki i objazdy nie są brane pod uwagę.
- Odebranie punktu nie przestawia pozostałych. Nowy punkt przelicza całość.
- Punkty bez ustalonych współrzędnych i anulowane są na końcu listy.
- Przy każdym błędzie zostaje dotychczasowa kolejność.

Parametry są na początku pliku `patch/routeOptimizer.js`.

## Budowanie

Potrzebne: Python 3, Node, `apksigner`, `pip install hermes-dec==0.1.8`, `npm i hermes-compiler@250829098.0.19`.

```sh
unzip -p oryginal.apk assets/index.android.bundle > oryginal.bundle
python3 patch/patch_bundle.py oryginal.bundle patch/routeOptimizer.js nowy.bundle \
  --hermesc node_modules/hermes-compiler/hermesc/linux64-bin/hermesc
python3 patch/repack_apk.py oryginal.apk nowy.bundle niepodpisany.apk
apksigner sign --ks klucz.p12 --v1-signing-enabled false --out Oja.apk niepodpisany.apk
```

Skrypt działa tylko z wersją 0.6.5 (81) i przerywa pracę przy każdej innej.

Testy: `node --test tests/*.test.js`
