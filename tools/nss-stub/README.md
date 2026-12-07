# NSS stand-ins for headless capture

Chromium links against `libnss3`, `libnssutil3` and `libnspr4` even when it never opens a TLS
client certificate. A minimal Linux container can lack those packages while still having a C
compiler, which makes `--headless` fail with:

```
/tmp/chromium: error while loading shared libraries: libnspr4.so: cannot open shared object file
```

These three files build tiny shared objects that export exactly the symbols Chromium's binary
imports, with the version tags the loader checks (`NSS_3.2` … `NSS_3.30`, `NSSUTIL_3.12.3`). They
return "not available" / `NULL` from every entry point, so no certificate store is ever
initialised — enough for the browser to start and render pages it reaches by `127.0.0.1`.

```sh
node tools/nss-stub/build.cjs                 # writes the .so files into the output directory
CHROME_LIB_PATH=/tmp/nss-stub/out node tools/capture-screenshots.cjs
```

**These are capture tooling only.** They are never imported by `server.js`, never shipped with the
application and are not needed on a normal machine — if the system already has real NSS libraries,
skip this directory entirely.
