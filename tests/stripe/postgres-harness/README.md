# The store kit on a real PostgreSQL

Unfinished work, saved when the cloud threads paused. Not for merging as it is.

`adapter.mjs` is a throwaway adapter for the ports in `src/stripe/ports.ts`, with a schema of its own and not
the one in `src/db`. It shows that the conformance kit can be met on a real database. `run.mjs` runs all
cases of the kit against it. Given the name of a mistake that `adapter.mjs` knows, it runs a broken version.

**It drops its tables (`orders`, `refunds` and others) each time it opens a store.** Give it a cluster of its
own, and never run it twice at once on one cluster.

From the root of the repository, with PostgreSQL 16 (`$PG` is the folder of its programs, `$D` an empty
folder that the user `postgres` owns):

```sh
su postgres -c "$PG/initdb -D $D/data -A trust"
su postgres -c "$PG/pg_ctl -D $D/data -o '-c listen_addresses= -k $D -p 55442' -l $D/log -w start"

H=tests/stripe/postgres-harness
npx tsc --target ES2023 --lib ES2023,DOM --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck \
  --rootDir . --outDir $H/dist tests/stripe/conformance-kit.ts
PGSOCK=$D PGPORT_T=55442 node $H/run.mjs none "correct, try lock" "takes any session"

su postgres -c "$PG/pg_ctl -D $D/data stop -m fast"
```

`none` is the correct adapter. Each run takes about 80 seconds. On the kit of pull request 40, `none` passes
all 84 cases, and "takes any session" fails one: a session that was never saved cannot pay or fail its order.
`$H/dist` is ignored by git.
