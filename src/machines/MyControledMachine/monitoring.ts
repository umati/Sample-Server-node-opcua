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
import { standardUnits } from "node-opcua";
import {
  createLifetimeCounter,
  createMachineComponents,
  createMachineIdentification,
  createMachineryEquipment,
  createMonitoring,
  createNotifications,
  createOperationCounter,
  createProcessValue,
  declareAddIn,
  MachineryContext,
  machineStatusText,
  MonitoringBundle,
  ProcessValueBundle,
  publishProcessValue,
  reportNotification,
  setValueIfChanged,
} from "../shared/machinery";
import { ProcessValueSimulator } from "../shared/simulation";
import { JobState } from "./enums";

export interface ControledMachineBundle {
  monitoring: MonitoringBundle;
  notifications: UAObject;
  processValues: ProcessValueBundle[];
  /** Called whenever the JobOrderControl state changes: the machine follows the job. */
  onJobOrderStateChanged(state: JobState | null): void;
  stop(): void;
}

/**
 * Machinery Part 1 building blocks plus Part 2 process values for
 * MyControledMachine, driven by the ISA-95 job orders running on it.
 */
export function createControledMachineLogic(
  ctx: MachineryContext,
  machine: UAObject,
  machineryBuildingBlocks?: UAObject,
): ControledMachineBundle {
  createMachineIdentification(ctx, machine, {
    manufacturer: "Andreas Heine",
    model: "ControledMachine-1",
    serialNumber: "CM-2024-0001",
    productInstanceUri: "urn:MyControledMachine-Namespace:MyControledMachine:1",
    deviceRevision: "1.0",
    hardwareRevision: "HW-1",
    softwareRevision: "SW-1.0.0",
    location: "Hall 1 / Cell 2",
    yearOfConstruction: 2024,
    initialOperationDate: new Date("2024-02-19T00:00:00Z"),
  });

  createMachineComponents(ctx, machine, [
    {
      browseName: "Drive",
      manufacturer: "Andreas Heine",
      serialNumber: "DR-2024-0007",
      deviceRevision: "1.1",
    },
    {
      browseName: "Feeder",
      manufacturer: "Andreas Heine",
      serialNumber: "FE-2024-0031",
      deviceRevision: "0.9",
    },
  ]);

  const operationCounter = createOperationCounter(ctx, machine);
  const lifetimeCounters = createLifetimeCounter(ctx, machine, {
    browseName: "OperatingTime",
    unit: standardUnits.second,
    startValue: 0,
    limitValue: 24 * 60 * 60 * 1000,
  });
  createMachineryEquipment(ctx, machine);

  const monitoring = createMonitoring(ctx, machine, machineryBuildingBlocks ?? machine);
  if (machineryBuildingBlocks) {
    // Figure 12: LifetimeCounters is aggregated by the MachineryBuildingBlocks folder
    declareAddIn(machineryBuildingBlocks, lifetimeCounters);
  }
  // no job order has been deployed yet, so the machine is idle
  monitoring.itemState.setState("NotExecuting");
  monitoring.operationMode.setState("None");

  const notifications = createNotifications(ctx, machine);
  reportNotification(ctx, notifications, machineStatusText(monitoring));

  // The job order's work master parameters set the temperature setpoint.
  const temperature = createProcessValue(ctx, monitoring.process, {
    browseName: "Temperature",
    description: "Process temperature of the running job order",
    engineeringUnit: standardUnits.degree_celsius,
    euRange: { low: 0, high: 200 },
    limits: { lowLowLimit: 10, lowLimit: 18, highLimit: 90, highHighLimit: 120 },
    deviation: { lowLowDeviation: 25, lowDeviation: 12, highDeviation: 12, highHighDeviation: 25 },
    setpoint: 60,
    simulator: new ProcessValueSimulator({
      min: 0,
      max: 200,
      nominal: 60,
      initialValue: 22,
      noise: 0.8,
      convergence: 0.2,
    }),
  });

  const throughput = createProcessValue(ctx, monitoring.process, {
    browseName: "Throughput",
    description: "Pieces produced per minute",
    engineeringUnit: standardUnits.revolutions_per_minute,
    euRange: { low: 0, high: 120 },
    limits: { lowLowLimit: 5, lowLimit: 15, highLimit: 95, highHighLimit: 110 },
    deviation: { lowLowDeviation: 30, lowDeviation: 15, highDeviation: 15, highHighDeviation: 30 },
    setpoint: 45,
    simulator: new ProcessValueSimulator({
      min: 0,
      max: 120,
      nominal: 45,
      initialValue: 0,
      noise: 1.5,
      convergence: 0.35,
    }),
  });

  const processValues = [temperature, throughput];
  processValues.forEach((bundle) => bundle.simulator.start(1000));

  const timers: ReturnType<typeof setInterval>[] = [];
  timers.push(
    setInterval(() => {
      processValues.forEach((bundle) => publishProcessValue(bundle, bundle.simulator));
      advanceCounters(operationCounter, lifetimeCounters, monitoring, 1000);
    }, 1000),
  );
  timers.forEach((timer) => timer.unref?.());

  /**
   * The machine follows the JobOrderControl state: only a job order that really runs
   * makes the machine execute, everything else is idle. `null` means no job order at all.
   */
  const followJobOrderState = (state: JobState | null): void => {
    let changed = false;
    switch (state) {
      case JobState.Running:
        changed = monitoring.itemState.setState("Executing");
        changed = monitoring.operationMode.setState("Processing") || changed;
        // a running job pulls the process values towards the setpoint written on them
        processValues.forEach((bundle) => {
          const setpoint = Number(bundle.setpoint.readValue().value.value ?? 0);
          bundle.simulator.setSetpoint(setpoint);
        });
        break;
      case JobState.AllowedToStart:
        // the job order is staged and the recipe is being set up, nothing runs yet
        changed = monitoring.itemState.setState("NotExecuting");
        changed = monitoring.operationMode.setState("Setup") || changed;
        break;
      case JobState.Interrupted:
        // the job order is paused: the machine is idle but still holds the recipe
        changed = monitoring.itemState.setState("NotExecuting");
        changed = monitoring.operationMode.setState("Setup") || changed;
        break;
      case JobState.Ended:
      case JobState.Aborted:
      case JobState.NotAllowedToStart:
      case null:
        // no job order running: the machine has nothing to do
        changed = monitoring.itemState.setState("NotExecuting");
        changed = monitoring.operationMode.setState("None") || changed;
        processValues.forEach((bundle) =>
          bundle.simulator.setSetpoint(bundle.simulator.model.min),
        );
        break;
    }
    if (changed) {
      reportNotification(ctx, notifications, machineStatusText(monitoring));
    }
  };

  return {
    monitoring,
    notifications,
    processValues,
    onJobOrderStateChanged: followJobOrderState,
    stop: () => {
      timers.forEach((timer) => clearInterval(timer));
      processValues.forEach((bundle) => bundle.simulator.stop());
    },
  };
}

function advanceCounters(
  operationCounter: UAObject,
  lifetimeCounters: UAObject,
  monitoring: MonitoringBundle,
  tickMs: number,
): void {
  const running =
    monitoring.itemState.currentState.readValue().value.value?.text === "Executing";
  const mode = monitoring.operationMode.currentState.readValue().value.value?.text;
  const propertyByName = (node: UAObject, name: string): UAVariable | undefined =>
    node
      .getProperties()
      .find((property) => property.browseName.name === name) as UAVariable | undefined;

  // counters always advance, so they always change
  const increment = (variable: UAVariable | null | undefined, delta: number) => {
    if (!variable) return;
    const current = Number(variable.readValue().value.value ?? 0);
    variable.setValueFromSource({ dataType: DataType.Double, value: current + delta });
  };
  increment(propertyByName(operationCounter, "PowerOnDuration"), tickMs / 1000);
  if (running) {
    increment(propertyByName(operationCounter, "OperationDuration"), tickMs / 1000);
    increment(
      lifetimeCounters
        .getComponents()
        .find((child) => child.browseName.name === "OperatingTime") as UAVariable | undefined,
      tickMs / 1000,
    );
    const cycles = propertyByName(operationCounter, "OperationCycleCounter");
    if (cycles) {
      const current = Number(cycles.readValue().value.value ?? 0);
      cycles.setValueFromSource({ dataType: DataType.UInt64, value: current + 1 });
    }
  }
  // DeviceHealthEnumeration: NORMAL=0, FAILURE=1, CHECK_FUNCTION=2, OFF_SPEC=3
  setValueIfChanged(monitoring.deviceHealth, {
    dataType: DataType.Int32,
    value: mode === "Maintenance" ? 2 : 0,
  });
  monitoring.lamps.forEach((lamp, index) => {
    const on = index === 0 ? false : index === 1 ? mode === "Setup" : running;
    setValueIfChanged(lamp.signalOn, { dataType: DataType.Boolean, value: on });
  });
}
