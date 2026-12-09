// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2021-2024 Andreas Heine
//
//   Licensed under the Apache License, Version 2.0 (the 'License');
//   you may not use this file except in compliance with the License.
//   You may obtain a copy of the License at
//
//       http://www.apache.org/licenses/LICENSE-2.0
//
//   Unless required by applicable law or agreed to in writing, software
//   distributed under the License is distributed on an 'AS IS' BASIS,
//   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//   See the License for the specific language governing permissions and
//   limitations under the License.

import { coerceNodeId, DataType, LocalizedText, UAObject, UAVariable } from "node-opcua";
import { MachineryContext, ProcessValueBundle, StateMachine, publishProcessValue, setValueIfChanged } from "../shared/machinery";
import { AirConnectionBundle, ComponentBundle, FilterAidDeviceBundle, FilterUnitBundle } from "./paefs";

export interface SimulationHandle {
  stop(): void;
}

export interface SimulationInput {
  ctx: MachineryContext;
  idx: number;
  machine: UAObject;
  itemState: StateMachine;
  systemSignals: ProcessValueBundle[];
  lifetimes: { lifetime: UAVariable | undefined; bundle: ProcessValueBundle }[];
  filterUnit: FilterUnitBundle;
  filterAidDevice: FilterAidDeviceBundle;
  fan: ComponentBundle;
  temperatureRegulator: ComponentBundle;
  safetySystem: UAObject;
}

/**
 * PAEFS event and condition types (section 8) whose value is derived from a variable:
 * they are raised whenever that variable really changes.
 */
const PAEFS_EVENTS = {
  maintenanceRequested: 1023,
  malfunction: 1025,
  containerOpen: 1024,
  cleaningRecommended: 1037,
  cleaningUnitActive: 1036,
  dischargeContainerInstalled: 1038,
  maintenanceSwitch: 1039,
  compressedAirInterrupted: 1032,
  safetyTriggered: 1041,
  airConnectionChanged: 1040,
  filterAidStatusChanged: 1033,
};

/**
 * Drives the PAEFS laser dust extraction system: the sensors converge towards their
 * setpoint, the cleaning unit and the filter aid device do their work, the discharge
 * system fills up, and the item state follows what the system is currently doing. OPC 40740
 * only borrows the `MachineryItemState` state machine and the `Identification` folder from
 * OPC 40001-1, so the state changes and the announcements are expressed purely with the
 * spec's own variables, conditions and alarms.
 */
export function startPAEFSSimulation(input: SimulationInput): SimulationHandle {
  const tickMs = 1000;
  const timers: ReturnType<typeof setInterval>[] = [];
  const { idx, itemState } = input;

  const signals = [
    ...input.systemSignals,
    input.filterUnit.airflow,
    input.filterUnit.pressure,
    input.filterUnit.rotationalSpeed,
    input.filterUnit.pressureLoss,
    input.filterUnit.unitPowerConsumption,
    input.filterUnit.unitAirConsumption,
    input.filterUnit.cleaningAirConsumption,
    input.filterUnit.dischargeAirConsumption,
    input.filterUnit.cleaningInterval,
    input.filterUnit.cleaningEffect,
    input.filterUnit.reservoirPressure,
    input.filterUnit.fillingLevel,
    ...input.filterUnit.separatorSignals,
    ...input.filterAidDevice.signals,
    ...input.fan.signals,
    ...input.temperatureRegulator.signals,
    input.filterUnit.airIntake.airflow,
    input.filterUnit.airOutlet.airflow,
  ];
  signals.forEach((bundle) => bundle.simulator.start(tickMs));

  // the system starts running: the first state is written once
  itemState.setState("Executing");

  timers.push(
    setInterval(() => {
      signals.forEach((bundle) => publishProcessValue(bundle, bundle.simulator));
      advanceConsumption(input.lifetimes, tickMs);
      raiseChanged(input);
    }, tickMs),
  );

  // an operator moves the active setpoint of the filter unit every so often
  timers.push(
    setInterval(() => {
      const bundle = pick([input.filterUnit.airflow, input.filterUnit.pressure, input.filterUnit.rotationalSpeed]);
      const span = bundle.simulator.model.max - bundle.simulator.model.min;
      const next = Math.round(bundle.simulator.model.min + span * (0.3 + Math.random() * 0.4));
      bundle.setpoint.setValueFromSource({ dataType: DataType.Double, value: next });
      bundle.simulator.setSetpoint(next);
    }, 20000),
  );

  // occasional disturbance: sometimes only the deviation from the setpoint is exceeded
  // (DeviationAlarm), sometimes the absolute limit as well (LimitAlarm)
  timers.push(
    setInterval(() => {
      const bundle = pick(signals);
      const sign = Math.random() < 0.5 ? 1 : -1;
      const beyondLimit = Math.random() < 0.5;
      const boundary = sign > 0 ? bundle.limits.highLimit : bundle.limits.lowLimit;
      const deviation = sign > 0 ? bundle.deviation.highDeviation : bundle.deviation.lowDeviation;
      const offset = beyondLimit ? sign * (Math.abs(boundary - bundle.simulator.target) + 10) : sign * (deviation + 5);
      bundle.simulator.disturb(offset, 6);
    }, 25000),
  );

  // the item state and the spec's flags belong together, so they are moved as one coherent
  // scenario instead of being picked independently
  timers.push(
    setInterval(() => {
      const scenario = pick(machineScenarios);
      applyFlag(input.machine, "MaintenanceRequested", scenario.maintenanceRequested, idx, PAEFS_EVENTS.maintenanceRequested, "Maintenance requested");
      applyFlag(input.machine, "Malfunction", scenario.malfunction, idx, PAEFS_EVENTS.malfunction, "Filter system malfunction");
      const changed = itemState.setState(scenario.itemState);
      if (changed) {
        console.log(`FilterSystem is now '${scenario.itemState}'`);
      }
    }, 15000),
  );

  // cleaning cycles: the cleaning unit is recommended, then active, then done
  timers.push(
    setInterval(() => {
      const unit = input.filterUnit;
      setValueIfChanged(prop(unit.cleaningUnit, "CleaningRecommended"), { dataType: DataType.Boolean, value: true });
      event(unit.cleaningUnit, idx, PAEFS_EVENTS.cleaningRecommended, "Cleaning recommended", prop(unit.cleaningUnit, "CleaningRecommended"));
      setTimeout(() => {
        setValueIfChanged(prop(unit.cleaningUnit, "CleaningActive"), { dataType: DataType.Boolean, value: true });
        setValueIfChanged(prop(unit.valve, "Open"), { dataType: DataType.Boolean, value: true });
        event(unit.cleaningUnit, idx, PAEFS_EVENTS.cleaningUnitActive, "Cleaning cycle started", prop(unit.cleaningUnit, "CleaningActive"));
        setTimeout(() => {
          setValueIfChanged(prop(unit.cleaningUnit, "CleaningActive"), { dataType: DataType.Boolean, value: false });
          setValueIfChanged(prop(unit.valve, "Open"), { dataType: DataType.Boolean, value: false });
          setValueIfChanged(prop(unit.cleaningUnit, "CleaningRecommended"), { dataType: DataType.Boolean, value: false });
          event(unit.cleaningUnit, idx, PAEFS_EVENTS.cleaningUnitActive, "Cleaning cycle stopped", prop(unit.cleaningUnit, "CleaningActive"));
          const cycles = prop(unit.cleaningUnit, "TotalCleaningCycles");
          countUp(cycles, 1);
          // cleaning restores the filter medium: the separators settle back down
          unit.separatorSignals.forEach((bundle) => bundle.simulator.setSetpoint(bundle.simulator.model.nominal));
        }, 6000);
      }, 4000);
    }, 30000),
  );

  // filter aid dosing: the reservoir empties while dosing runs and is refilled. The
  // FilterAidDeviceStatusChanged condition reports every status the device takes (7.8.6)
  timers.push(
    setInterval(() => {
      const aid = input.filterAidDevice;
      const device = aid.device;
      const status = prop(device, "FilterAidDeviceStatus");
      const dosing = prop(device, "DosingRequested");
      setValueIfChanged(dosing, { dataType: DataType.Boolean, value: true });
      setStatus(device, idx, status, 0, "Filter aid device active"); // DeviceActive
      aid.fillingLevel.simulator.setSetpoint(Math.max(0, aid.fillingLevel.simulator.target - 12));
      setTimeout(() => {
        setValueIfChanged(dosing, { dataType: DataType.Boolean, value: false });
        setStatus(device, idx, status, 2, "Filter aid device filling"); // FillingActive
        aid.fillingLevel.simulator.setSetpoint(aid.fillingLevel.simulator.model.nominal);
        setTimeout(() => setStatus(device, idx, status, 0, "Filter aid device active"), 4000);
      }, 5000);
    }, 26000),
  );

  // the discharge container fills up and is replaced once it is full
  timers.push(
    setInterval(() => {
      const system = input.filterUnit.dischargeSystem;
      const installed = prop(system, "DischargeContainerInstalled");
      setValueIfChanged(installed, { dataType: DataType.Boolean, value: false });
      event(system, idx, PAEFS_EVENTS.dischargeContainerInstalled, "Discharge container removed", installed);
      setTimeout(() => {
        setValueIfChanged(installed, { dataType: DataType.Boolean, value: true });
        event(system, idx, PAEFS_EVENTS.dischargeContainerInstalled, "Discharge container installed", installed);
      }, 5000);
    }, 45000),
  );

  // the ducting valves open and close, which the AirConnectionStatusChanged condition reports
  timers.push(
    setInterval(() => {
      for (const air of [input.filterUnit.airIntake, input.filterUnit.airOutlet] as AirConnectionBundle[]) {
        const open = air.connectionOpen.readValue()?.value?.value === 0;
        setValueIfChanged(air.connectionOpen, { dataType: DataType.Int32, value: open ? 1 : 0 });
        event(air.connection, idx, PAEFS_EVENTS.airConnectionChanged, open ? "Air connection closed" : "Air connection opened", air.connectionOpen);
      }
    }, 35000),
  );

  // the safety system triggers now and then; the system is out of service while it is triggered
  timers.push(
    setInterval(() => {
      const safety = input.safetySystem;
      const triggered = prop(safety, "Triggered");
      setValueIfChanged(triggered, { dataType: DataType.Boolean, value: true });
      event(safety, idx, PAEFS_EVENTS.safetyTriggered, "Safety system triggered", triggered);
      if (itemState.setState("OutOfService")) {
        console.log("FilterSystem is out of service while the safety system is triggered");
      }
      setTimeout(() => {
        setValueIfChanged(triggered, { dataType: DataType.Boolean, value: false });
        itemState.setState("Executing");
      }, 8000);
    }, 60000),
  );

  timers.forEach((timer) => timer.unref?.());

  return {
    stop: () => {
      timers.forEach((timer) => clearInterval(timer));
      signals.forEach((bundle) => bundle.simulator.stop());
    },
  };
}

/**
 * Coherent system scenarios: the item state and the spec's flags always belong together, e.g.
 * a system that is out of service cannot request maintenance at the same time.
 */
const machineScenarios = [
  { itemState: "Executing", maintenanceRequested: false, malfunction: false },
  { itemState: "Executing", maintenanceRequested: true, malfunction: false },
  { itemState: "NotExecuting", maintenanceRequested: false, malfunction: false },
  { itemState: "NotExecuting", maintenanceRequested: false, malfunction: true },
];

function pick<T>(values: T[]): T {
  return values[Math.floor(Math.random() * values.length)];
}

/**
 * The spec ties each PAEFS condition and alarm to a variable (MaintenanceRequested,
 * Malfunction, ContainerOpen, ...). A condition is only raised when that variable
 * really changed, so monitoring clients see real transitions.
 */
function raiseChanged(input: SimulationInput): void {
  const { idx, machine, filterUnit, filterAidDevice, fan, temperatureRegulator } = input;

  const aidDevice = filterAidDevice.device;
  const fanObject = fan.object;
  const regulatorObject = temperatureRegulator.object;

  const booleans = [
    [machine, prop(machine, "MaintenanceRequested"), PAEFS_EVENTS.maintenanceRequested, "Maintenance requested"],
    [machine, prop(machine, "Malfunction"), PAEFS_EVENTS.malfunction, "Filter system malfunction"],
    [filterUnit.unit, prop(filterUnit.unit, "Malfunction"), PAEFS_EVENTS.malfunction, "Filter unit malfunction"],
    [aidDevice, prop(aidDevice, "ContainerOpen"), PAEFS_EVENTS.containerOpen, "Filter aid container open"],
    [aidDevice, prop(aidDevice, "CompressedAirSupplyInterrupted"), PAEFS_EVENTS.compressedAirInterrupted, "Compressed air supply interrupted"],
    [aidDevice, prop(aidDevice, "Malfunction"), PAEFS_EVENTS.malfunction, "Filter aid device malfunction"],
    [fanObject, prop(fanObject, "Malfunction"), PAEFS_EVENTS.malfunction, "Fan malfunction"],
    [fanObject, prop(fanObject, "MaintenanceSwitchOn"), PAEFS_EVENTS.maintenanceSwitch, "Fan maintenance switch on"],
    [regulatorObject, prop(regulatorObject, "Malfunction"), PAEFS_EVENTS.malfunction, "Temperature regulator malfunction"],
    [filterUnit.dischargeSystem, prop(filterUnit.dischargeSystem, "MaintenanceSwitchOn"), PAEFS_EVENTS.maintenanceSwitch, "Discharge system maintenance switch on"],
    [filterUnit.dischargeSystem, prop(filterUnit.dischargeSystem, "Malfunction"), PAEFS_EVENTS.malfunction, "Discharge system malfunction"],
  ] as [UAObject, UAVariable | undefined, number, string][];

  for (const [host, variable, eventId, text] of booleans) {
    if (!variable) continue;
    // a boolean flag is only disturbed occasionally, so most ticks write nothing
    if (Math.random() > 0.06) continue;
    const next = !variable.readValue()?.value?.value;
    if (setValueIfChanged(variable, { dataType: DataType.Boolean, value: next })) {
      event(host, idx, eventId, next ? text : `${text} cleared`, variable);
    }
  }
}

/** Writes a spec flag and raises the condition the spec ties to it, only on a real change. */
function applyFlag(host: UAObject, name: string, value: boolean, idx: number, eventId: number, message: string): void {
  const variable = prop(host, name);
  if (setValueIfChanged(variable, { dataType: DataType.Boolean, value })) {
    event(host, idx, eventId, value ? message : `${message} cleared`, variable);
  }
}

/**
 * FilterAidDeviceStatusEnum DeviceActive=0, DeviceInactive=1, FillingActive=2,
 * DischargeActive=3; the spec ties the FilterAidDeviceStatusChanged condition to it.
 */
function setStatus(device: UAObject, idx: number, status: UAVariable | undefined, value: number, message: string): void {
  if (setValueIfChanged(status, { dataType: DataType.Int32, value })) {
    event(device, idx, PAEFS_EVENTS.filterAidStatusChanged, message, status);
  }
}

/** Raises a PAEFS condition or alarm event from its event source. */
function event(source: UAObject, idx: number, typeId: number, message: string, value: UAVariable | undefined): void {
  source.raiseEvent(coerceNodeId(typeId, idx), {
    sourceNode: { dataType: DataType.NodeId, value: source.nodeId },
    message: { dataType: DataType.LocalizedText, value: new LocalizedText({ locale: "en", text: message }) },
    severity: { dataType: DataType.UInt16, value: 500 },
    retain: { dataType: DataType.Boolean, value: true },
  });
}

/**
 * Counts a counter variable up, writing it in the data type the node set declared
 * (UInt32 / UInt64 / Double), so the value never mismatches the variable.
 */
function countUp(variable: UAVariable | undefined, delta: number): void {
  if (!variable) return;
  const current = Number(variable.readValue().value.value ?? 0);
  const next = current + delta;
  const id = variable.dataType?.value;
  if (id === 7) {
    variable.setValueFromSource({ dataType: DataType.UInt32, value: Math.round(next) });
  } else if (id === 8) {
    variable.setValueFromSource({ dataType: DataType.UInt64, value: BigInt(Math.round(next)) });
  } else {
    variable.setValueFromSource({ dataType: DataType.Double, value: next });
  }
}

/** ConsumptionType counts the lifetime consumption up from the current signal (7.4). */
function advanceConsumption(lifetimes: { lifetime: UAVariable | undefined; bundle: ProcessValueBundle }[], tickMs: number): void {
  for (const { lifetime, bundle } of lifetimes) {
    countUp(lifetime, (bundle.simulator.currentValue * tickMs) / 1000);
  }
}

/** Property lookup that ignores the namespace index the node set used. */
function prop(node: UAObject, name: string): UAVariable | undefined {
  return node.getProperties().find((p) => p.browseName.name === name) as UAVariable | undefined;
}
