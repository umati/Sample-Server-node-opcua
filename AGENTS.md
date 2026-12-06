# AGENTS.md

OPC UA sample server (node-opcua, TypeScript). One package: `src/` is source, `tsc` writes `dst/`.

## Commands

- `npm run dev-start` — compile and run the server. **This is the dev entrypoint.** `npm start` / `dev-start_args` / `dev-debug` run `dst/server.js`, a leftover of an older build layout; `tsc` emits `dst/src/server.js` (`rootDir: "."`), so those run a stale file.
- `npm test` = `pretest` (`rimraf dst && tsc`) + `mocha dst/src/test/test.js`. `npm run dev-test` re-runs mocha against an existing `dst/` without rebuilding. The only test boots the server for 10 s — it guards dependency updates, not behaviour.
- `npm run linting` (`eslint -c .github/linters/eslint.config.mjs`) also lints compiled `dst/**/*.js`; those findings are build noise, act only on `src/*.ts`. CI (super-linter) excludes `dst`.
- Run everything from the repo root: `src/config.ts` and `src/user.ts` read `configuration.json` / `user.json` relative to the cwd (`CONFIGPATH` / `--configpath` only prefixes them).

## How the server is wired

`src/server.ts`: `initialize()` → `createAddressSpace(server)` → `installAlarmsAndConditionsService()` → `start()`. Address-space nodes only exist after `createAddressSpace`, so look up namespace indices there (`addressSpace.getNamespaceIndex(uri)`) — they shift with the node sets loaded, never hardcode them.

`src/addressspace.ts` runs every machine module in parallel: `Promise.all([createXXXLogic(addressSpace), ...])`.

## How to add a machine

1. **Type model** — drop the companion-spec node set in `nodesets/` and add it to `configuration.json` → `nodeset_filename`. Node sets must come **before** the instance models in that list, because instances reference the types.
2. **Instance model** — drop the instance XML in `models/` and add it to the same list. This is what actually creates the machine object in the address space.
3. **Logic** — add `src/machines/<Spec>/<name>.ts` exporting an async `createXXXLogic(addressSpace)`, and register it in `src/addressspace.ts`.

Several machine modules are intentionally empty stubs (`=> {}`): their address space comes entirely from the XML model. Don't "fix" a stub unless the instance XML really doesn't cover something.

Companion-spec types are resolved by hardcoded ids (`getNamespaceIndex(uri)` + `ns=N;i=NNNN`), e.g. in `src/pubsub.ts`. Those break if the address space changes.

## Building blocks and simulation

`src/machines/shared/machinery.ts` builds the OPC 40001-1 building blocks as AddIns of the machine — `createMachineryContext`, `createMachineIdentification` (1012), `createMachineComponents` (1006), `createOperationCounter` (1009), `createLifetimeCounter` (1015), `createMachineryEquipment` (1013), `createMonitoring` (1014, incl. `MachineryItemState`/`MachineryOperationMode` state machines and IA stacklight lamps), `createNotifications` (1017), `createMachineryBuildingBlocks`, and `createProcessValue` (ProcessValueType with Exclusive **Limit** and **Deviation** alarms).

`src/machines/shared/simulation.ts` is the simulation engine: `ProcessValueSimulator` converges towards a target (setpoint when set, otherwise `nominal`), disturbed by a bounded random walk, so alarms fire the way a real machine would produce them. Tune it through `ProcessValueModel` (`min`, `max`, `nominal`, `noise`, `convergence`) and `ProcessValueLimits` / `ProcessValueDeviation` (offsets; `HighHigh`/`LowLow` are optional). `setSetpoint()` moves the target; `tick()` advances the value; `publishProcessValue()` writes value + spec `Status` (`ProcessValueStatus` mirrors the ProcessValues node set, 0..10).

Each machine has a **driver** file that owns the timers (`src/machines/mymachine/datasource.ts`, `src/machines/MyControledMachine/monitoring.ts`). To edit a simulation, change the model/options there — pick scenario tuples (`machineScenarios`) rather than independent random picks so state pairs stay physically coherent, and unref the timers.

**Never write a value that did not change.** Use `setValueIfChanged()` and `StateMachine.setState()`, which return whether anything changed; `reportNotification(ctx, notifications, machineStatusText(monitoring))` then only announces real transitions.

## Gotchas

- Nameplate fields of DI `IVendorNameplateType` are **`HasProperty`** children. Look them up with `getPropertyByName`; a `getComponentByName` lookup resolves to `undefined` and every write silently no-ops.
- `JobOrderControl.CurrentState` inherits `FiniteStateMachineType` only as metadata and shall **always** be Bad (`BadStateNotActive`, `Id` null). Per-job-order state lives in `JobOrderList`; `JobOrderResults.JobOrderResponseList` mirrors only job orders that have started, and both lists must agree.
- Client method calls need `{ objectId, methodId, inputArguments }`, not `nodeId`. Methods require an authenticated session (`admin`/`pw1`, `operator`/`pw2`, `guest`/`pw3`; roles come from `src/utils/createUserFile.ts`, permissions from `src/permissiongroups.ts`).
- node-opcua decodes extension-object fields as camelCase (`jobOrderID`, `stateText`) although the spec XML names them PascalCase — accept both when reading method input.
- Port other than 4840 makes `src/config.ts` set `RegisterServerMethod.LDS`, so a Local Discovery Server must run (`npm run dev-start_lds`). Env/yargs overrides: `IP`, `PORT`, `HOSTNAMES`, `CONFIGPATH`, `--ip`, `--port`, `--configpath`.
- `user.json` is regenerated on every start by `createUserFile()` — change that file, not `user.json`. `pki/`, `user_pki/`, `discovery_pki/` are auto-created on first run.
- PubSub (MQTT JSON) is configured in `src/pubsub.ts` but **disabled**; the `installPubSub(...)` call in `src/server.ts` is commented out.
- The `UA-Nodeset` submodule is not used at runtime or in Docker; the vendored `nodesets/` directory is the real source.

## Conventions

- `.gitignore` ignores `*.js` repo-wide (only `healthcheck.js` is un-ignored) plus `dst` and PKI dirs — never commit generated/compiled JS or scratch scripts.
- Every file in `src/` starts with the SPDX Apache-2.0 header; keep it on new files (`LICENSE` is Apache-2.0 even though `package.json` says ISC).
- `node-opcua` and siblings are pinned to exact versions (Renovate maintains them); don't widen ranges.
