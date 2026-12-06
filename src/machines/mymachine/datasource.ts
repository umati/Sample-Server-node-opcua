// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2024 Andreas Heine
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

import { DataType, UAObject, UAVariable } from "node-opcua";
import {
  MachineryContext,
  MonitoringBundle,
  ProcessValueBundle,
  machineStatusText,
  publishProcessValue,
  reportNotification,
  setValueIfChanged,
} from "../shared/machinery";

export interface SimulationHandle {
  stop(): void;
}

export interface SimulationInput {
  ctx: MachineryContext;
  monitoring: MonitoringBundle;
  notifications: UAObject;
  operationCounter: UAObject;
  lifetimeCounters: UAObject;
  processValues: ProcessValueBundle[];
}

/**
 * Drives MyMachine: the process values converge towards their setpoint and get
 * disturbed now and then, so that the LimitAlarm and the DeviationAlarm do
 * fire; the counters advance, and the item state, operation mode, DeviceHealth
 * and stacklight follow whatever the machine is currently doing.
 */
export function startMyMachineSimulation(input: SimulationInput): SimulationHandle {
  const tickMs = 1000;
  const timers: ReturnType<typeof setInterval>[] = [];
  const { processValues } = input;

  processValues.forEach((bundle) => bundle.simulator.start(tickMs));

  // the machine starts running: the first state is written and reported once
  input.monitoring.itemState.setState("Executing");
  input.monitoring.operationMode.setState("Processing");
  updateStacklight(input.monitoring);
  reportNotification(input.ctx, input.notifications, machineStatusText(input.monitoring));

  timers.push(
    setInterval(() => {
      processValues.forEach((bundle) => publishProcessValue(bundle, bundle.simulator));
      advanceCounters(input.operationCounter, input.lifetimeCounters, tickMs);
      updateStacklight(input.monitoring);
    }, tickMs),
  );

  // an operator moves a setpoint every so often
  timers.push(
    setInterval(() => {
      const bundle = pick(processValues);
      const span = bundle.simulator.model.max - bundle.simulator.model.min;
      const next = Math.round(bundle.simulator.model.min + span * (0.3 + Math.random() * 0.4));
      bundle.setpoint.setValueFromSource({ dataType: DataType.Double, value: next });
      bundle.simulator.setSetpoint(next);
    }, 20000),
  );

  // occasional disturbance: sometimes only the deviation from the setpoint is
  // exceeded (DeviationAlarm), sometimes the absolute limit as well (LimitAlarm)
  timers.push(
    setInterval(() => {
      const bundle = pick(processValues);
      const sign = Math.random() < 0.5 ? 1 : -1;
      const target = bundle.simulator.target;
      const beyondLimit = Math.random() < 0.5;
      const boundary = sign > 0 ? bundle.limits.highLimit : bundle.limits.lowLimit;
      const deviation = sign > 0 ? bundle.deviation.highDeviation : bundle.deviation.lowDeviation;
      const offset = beyondLimit
        ? sign * (Math.abs(boundary - target) + 10)
        : sign * (deviation + 5);
      bundle.simulator.disturb(offset, 6);
    }, 25000),
  );

  timers.push(
    setInterval(() => {
      // the item state and the operation mode belong together, so they are always
      // moved as one coherent scenario instead of being picked independently
      const scenario = pick(machineScenarios);
      const changed = input.monitoring.itemState.setState(scenario.itemState);
      const modeChanged = input.monitoring.operationMode.setState(scenario.operationMode);
      const healthChanged = setValueIfChanged(input.monitoring.deviceHealth, {
        dataType: DataType.Int32,
        value: scenario.deviceHealth,
      });
      updateStacklight(input.monitoring);
      if (changed || modeChanged || healthChanged) {
        reportNotification(
          input.ctx,
          input.notifications,
          machineStatusText(input.monitoring),
        );
      }
    }, 15000),
  );

  timers.forEach((timer) => timer.unref?.());

  return {
    stop: () => {
      timers.forEach((timer) => clearInterval(timer));
      processValues.forEach((bundle) => bundle.simulator.stop());
    },
  };
}

/**
 * Coherent machine scenarios: the MachineryItemState, the MachineryOperationMode and
 * the DeviceHealth of a machine always belong together, e.g. a machine that is not
 * executing a job cannot be in Processing.
 */
const machineScenarios = [
  // DeviceHealthEnumeration: NORMAL=0, FAILURE=1, CHECK_FUNCTION=2, OFF_SPEC=3
  { itemState: "Executing", operationMode: "Processing", deviceHealth: 0 },
  { itemState: "Executing", operationMode: "Processing", deviceHealth: 3 }, // OFF_SPEC
  { itemState: "NotExecuting", operationMode: "Setup", deviceHealth: 0 },
  { itemState: "NotExecuting", operationMode: "Maintenance", deviceHealth: 2 }, // CHECK_FUNCTION
  { itemState: "OutOfService", operationMode: "None", deviceHealth: 1 }, // FAILURE
];

function pick<T>(values: T[]): T {
  return values[Math.floor(Math.random() * values.length)];
}

/** Browse-name lookup ignoring the namespace index the node set used for the child. */
function childByName(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return node
    .getComponents()
    .find((child) => child.browseName.name === name) as UAVariable | undefined;
}

function propertyByName(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return node
    .getProperties()
    .find((property) => property.browseName.name === name) as UAVariable | undefined;
}

function advanceCounters(
  operationCounter: UAObject,
  lifetimeCounters: UAObject,
  tickMs: number,
): void {
  const increment = (variable: UAVariable | undefined) => {
    if (!variable) return;
    const current = Number(variable.readValue().value.value ?? 0);
    variable.setValueFromSource({ dataType: DataType.Double, value: current + tickMs / 1000 });
  };
  const cycles = propertyByName(operationCounter, "OperationCycleCounter");
  if (cycles) {
    const current = Number(cycles.readValue().value.value ?? 0);
    cycles.setValueFromSource({ dataType: DataType.UInt64, value: current + 1 });
  }
  increment(propertyByName(operationCounter, "OperationDuration"));
  increment(propertyByName(operationCounter, "PowerOnDuration"));
  increment(childByName(lifetimeCounters, "OperatingTime"));
}

/**
 * The stacklight mirrors the machine: red when unavailable or out of service,
 * amber when idle or being set up, green while processing. A lamp is only written
 * when its colour actually changes.
 */
function updateStacklight(monitoring: MonitoringBundle): void {
  const state = monitoring.itemState.currentState.readValue().value.value?.text;
  const mode = monitoring.operationMode.currentState.readValue().value.value?.text;
  const failing = state === "OutOfService" || state === "NotAvailable";
  const idle = state === "NotExecuting" || mode === "Setup" || mode === "Maintenance";
  monitoring.lamps.forEach((lamp, index) => {
    const on = index === 0 ? failing : index === 1 ? idle : !failing && !idle;
    setValueIfChanged(lamp.signalOn, { dataType: DataType.Boolean, value: on });
  });
}
