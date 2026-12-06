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

import { AddressSpace, setNamespaceMetaData, UAObject, standardUnits } from "node-opcua";
import { ServerRolePermissionGroup } from "../../permissiongroups";
import {
  createLifetimeCounter,
  createMachineComponents,
  createMachineIdentification,
  createMachineryBuildingBlocks,
  createMachineryEquipment,
  createMonitoring,
  createMachineryContext,
  createNotifications,
  createOperationCounter,
  createProcessValue,
  declareAddIn,
  MachineryContext,
  ProcessValueBundle,
} from "../shared/machinery";
import { ProcessValueSimulator } from "../shared/simulation";
import { startMyMachineSimulation, SimulationHandle } from "./datasource";

const degC = standardUnits.degree_celsius;
const mbar = standardUnits.millibar;
const seconds = standardUnits.second;

export const createMyMachineLogic = async (
  addressSpace: AddressSpace,
): Promise<void> => {
  const ctx = createMachineryContext(addressSpace, "http://mynewmachinenamespace/UA");
  ctx.namespace.setDefaultRolePermissions(ServerRolePermissionGroup.DEFAULT);
  setNamespaceMetaData(ctx.namespace);

  const machinesFolder = addressSpace.findNode(
    `ns=${ctx.machineryIdx};i=1001`,
  ) as UAObject;

  const myMachine = ctx.namespace.addObject({
    browseName: "MyMachine",
    nodeId: `ns=${ctx.namespace.index};s=MyMachine`,
    organizedBy: machinesFolder,
  });

  createMachineIdentification(ctx, myMachine, {
    manufacturer: "Andreas Heine",
    model: "Model-123",
    serialNumber: "SerialNumber-123",
    productInstanceUri: "urn:mynewmachinenamespace:MyMachine:123",
    deviceRevision: "1.2",
    hardwareRevision: "HW-3",
    softwareRevision: "SW-1.2.0",
    location: "Hall 2 / Line 3",
    yearOfConstruction: 2023,
    initialOperationDate: new Date("2023-05-04T00:00:00Z"),
  });

  createMachineComponents(ctx, myMachine, [
    {
      browseName: "Spindle",
      manufacturer: "Andreas Heine",
      serialNumber: "SP-2023-0001",
      deviceRevision: "2.1",
    },
    {
      browseName: "CoolingUnit",
      manufacturer: "Andreas Heine",
      serialNumber: "CU-2023-0042",
      deviceRevision: "1.0",
    },
  ]);

  const machineryBuildingBlocks = createMachineryBuildingBlocks(ctx, myMachine);

  const operationCounter = createOperationCounter(ctx, myMachine);
  const lifetimeCounters = createLifetimeCounter(ctx, myMachine, {
    browseName: "OperatingTime",
    unit: seconds,
    startValue: 0,
    limitValue: 24 * 60 * 60 * 1000,
  });
  createMachineryEquipment(ctx, myMachine);

  const monitoring = createMonitoring(ctx, myMachine, machineryBuildingBlocks);

  const notifications = createNotifications(ctx, myMachine);

  // Figure 12 of the whitepaper: the AddIns that are not directly deployed on the
  // machine are reachable through the MachineryBuildingBlocks folder as well
  declareAddIn(machineryBuildingBlocks, lifetimeCounters);

  const processValues = createProcessValues(ctx, monitoring);

  startMyMachineSimulation({
    ctx,
    monitoring,
    notifications,
    operationCounter,
    lifetimeCounters,
    processValues,
  });
}

function createProcessValues(
  ctx: MachineryContext,
  monitoring: ReturnType<typeof createMonitoring>,
): ProcessValueBundle[] {
  const temperature = createProcessValue(ctx, monitoring.process, {
    browseName: "Temperature",
    description: "Spindle bearing temperature",
    engineeringUnit: degC,
    euRange: { low: -20, high: 120 },
    limits: { lowLowLimit: 10, lowLimit: 15, highLimit: 65, highHighLimit: 90 },
    deviation: { lowLowDeviation: 15, lowDeviation: 8, highDeviation: 8, highHighDeviation: 15 },
    setpoint: 42,
    simulator: new ProcessValueSimulator({
      min: -20,
      max: 120,
      nominal: 42,
      initialValue: 40,
      noise: 0.6,
      convergence: 0.25,
    }),
  });

  const pressure = createProcessValue(ctx, monitoring.process, {
    browseName: "Pressure",
    description: "Cooling circuit pressure",
    engineeringUnit: mbar,
    euRange: { low: 0, high: 2000 },
    limits: { lowLowLimit: 400, lowLimit: 600, highLimit: 1500, highHighLimit: 1800 },
    deviation: { lowLowDeviation: 300, lowDeviation: 150, highDeviation: 150, highHighDeviation: 300 },
    setpoint: 1013,
    simulator: new ProcessValueSimulator({
      min: 0,
      max: 2000,
      nominal: 1013,
      initialValue: 1013,
      noise: 12,
      convergence: 0.3,
    }),
  });

  return [temperature, pressure];
}
