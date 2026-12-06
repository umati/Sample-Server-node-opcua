# AGENTS.md

OPC UA sample server (node-opcua, TypeScript). Single package, no monorepo. Source lives in `src/`, compiled output in `dst/`.

## Commands

- `npm run dev-start` — compile (`tsc`) and run the server. **This is the correct dev entrypoint.**
- `npm start` / `npm run dev-start_args` run `dst/server.js`, which is a leftover from an older build layout; `tsc` today emits `dst/src/server.js` (`rootDir: "."`), so those scripts run a stale file. Prefer `dev-start`.
- `npm test` runs `pretest` (`rimraf dst && tsc`) then `mocha dst/src/test/test.js`. Use `npm run dev-test` to re-run mocha against an existing `dst/` without rebuilding.
- Run everything from the repo root: `src/config.ts` and `src/user.ts` read `configuration.json` / `user.json` relative to the current working directory (`CONFIGPATH` env or `--configpath` only prefixes them).
- `npm run linting` uses `eslint -c .github/linters/eslint.config.mjs`; `npm run lint-fixup` runs prettier over `src/` then `eslint --fix`.
- `npm run dev-update:node-opcua` wipes `node_modules` and bumps all `node-opcua*` packages.

## Lint / CI gotchas

- `npm run linting` also lints compiled `dst/**/*.js` and currently fails (46 errors: `require-yield`, `complexity`, `max-statements`). Those errors are noise from build output — ignore them and only act on `src/*.ts` findings. CI uses super-linter with `IGNORE_GITIGNORED_FILES`/`dst` excluded, so `dst` errors never gate CI.
- CI order: `npm install` → `npm ci` → `npm run pretest` → `npm run test`, on Node 22/24/26 across Ubuntu (x86 + arm) and Windows.

## Address space architecture

- The address space is built from two sources: XML node sets and instance models listed in `configuration.json` → `nodeset_filename` (`nodesets/` and `models/`, both committed), plus programmatic `createXXXLogic(addressSpace)` functions wired in `src/addressspace.ts` via `Promise.all`.
- To add a machine/companion spec: add `src/machines/<Spec>/<name>.ts` exporting an async `createXXXLogic(addressSpace)`, register it in `src/addressspace.ts`, and add its node set / instance XML to `configuration.json`.
- Several machine modules are intentionally empty stubs (`=> {}`); their address space comes entirely from the XML model. Don't "fix" a stub unless the spec instance XML isn't covering it.
- Companion-spec types are resolved by hardcoded ids: `addressSpace.getNamespaceIndex(uri)` + `ns=N;i=NNNN`. Node ids in `src/pubsub.ts` (`ns=1;i=...`) are hardcoded and break if the address space changes.
- Alarms/conditions are installed once via `installAlarmsAndConditionsService()` in `src/server.ts`.

## Runtime / config

- Ports and discovery: if the port is **not** 4840, `src/config.ts` sets `RegisterServerMethod.LDS`, so a Local Discovery Server must be running (`npm run dev-start_lds`, port 4840). At port 4840 registration is `HIDDEN`.
- Overrides come from env or yargs: `IP`, `PORT`, `HOSTNAMES` (comma-separated alternate hostnames), `CONFIGPATH`, plus `--ip`, `--port`, `--configpath`. Docker sets `IP`/`PORT`.
- `user.json` is regenerated on every server start by `createUserFile()` from `src/utils/createUserFile.ts` (passwords are sha512 hex). Editing `user.json` by hand is pointless — change that file instead.
- `pki/`, `user_pki/`, `discovery_pki/` are gitignored and auto-created by `OPCUACertificateManager` on first run. Server PKI accepts unknown certs; user PKI does not.
- PubSub (MQTT JSON) is configured in `src/pubsub.ts` but **disabled**: the `installPubSub(...)` call in `src/server.ts` is commented out. Enabling it means uncommenting that block.
- `.gitignore` ignores `*.js` repo-wide (only `healthcheck.js` is un-ignored) plus `dst` and PKI dirs — never commit generated/compiled JS.
- The `UA-Nodeset` git submodule is not used at runtime or in Docker (`.dockerignore` excludes it); the vendored `nodesets/` directory is the real source of node sets.

## Conventions

- Every file in `src/` starts with an SPDX Apache-2.0 header; keep it on new files (`LICENSE` is Apache-2.0 even though `package.json` says ISC).
- `node-opcua` and its sibling packages are pinned to exact versions (Renovate maintains them); don't widen ranges.
