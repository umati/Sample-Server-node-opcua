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

import {
  AddressSpace,
  CallMethodResultOptions,
  CallbackT,
  coerceNodeId,
  DataType,
  EUInformation,
  InstantiateObjectOptions,
  ISessionContext,
  LocalizedText,
  standardUnits,
  StatusCodes,
  UAMethod,
  UAObject,
  UAObjectType,
  UAVariable,
  UAVariableT,
  Variant,
} from "node-opcua";
import { ServerRolePermissionGroup } from "../../permissiongroups";
import {
  createMachineryContext,
  EU_INFORMATION_DATA_TYPE,
  MachineryContext,
  promoteItemState,
  ProcessValueBundle,
  RANGE_DATA_TYPE,
  StateMachine,
  setValueIfChanged,
} from "../shared/machinery";
import { ProcessValueDeviation, ProcessValueLimits, ProcessValueSimulator } from "../shared/simulation";
import { startPAEFSSimulation } from "./datasource";

const PAEFS_URI = "http://opcfoundation.org/UA/PAEFS/";

/**
 * OPC 40740 - Process Air Extraction and Filtration Systems (PAEFS) v1.0.1, example 2
 * of the specification (section 6): a laser dust extraction system.
 *
 * The whole system is the machine (`FilterSystemType` in the Machinery Machines folder);
 * the filter unit with three cartridge filters, the filter aid device, the cleaning unit,
 * the discharge system and the shared fan / temperature regulator / safety system are its
 * components, so `OperationOn` and `OperationOff` live on the system.
 */
export const createPAEFSLogic = async (addressSpace: AddressSpace): Promise<void> => {
  const ctx = createMachineryContext(addressSpace, PAEFS_URI);
  ctx.namespace.setDefaultRolePermissions(ServerRolePermissionGroup.DEFAULT);
  // the PAEFS namespace is provided by the official node set, which already carries its
  // model metadata; calling setNamespaceMetaData here would throw "already exists"
  const idx = addressSpace.getNamespaceIndex(PAEFS_URI);

  const machinesFolder = addressSpace.findNode(`ns=${ctx.machineryIdx};i=1001`) as UAObject;
  const machine = paefsType(ctx, 1002).instantiate({
    browseName: { name: "FilterSystem", namespaceIndex: idx },
    nodeId: `ns=${idx};s=PAEFS-FilterSystem`,
    namespace: ctx.namespace,
    organizedBy: machinesFolder,
    optionals: [
      // https://reference.opcfoundation.org/PAEFS/v100/docs/7.5.1
      // the counter properties come from the Machinery interface of FilterSystemType, so
      // they must not be instantiated again here
      "ControlMode",
      "MaintenanceRequested",
      "Malfunction",
      // ConsumptionType keeps its signal under CurrentConsumption (section 7.4)
      "AirConsumption",
      "PowerConsumption",
      "PressureLoss",
      "Identification",
      "MachineryBuildingBlocks",
      "OperationOn",
      "OperationOff",
    ],
  } as InstantiateObjectOptions);

  // ControlModeEnum: Automatic=0, Manual=1, Other=2
  prop(machine, "ControlMode")?.setValueFromSource({ dataType: DataType.Int32, value: 0 });

  // OPC 40740 only borrows two Machinery building blocks (section 7.5.4 and the conformance
  // units in section 11.1): the Identification folder and the MachineryItemState state
  // machine. Both come from the PAEFS node set, so nothing else is added here.
  const itemState = itemStateOf(ctx, machine);

  const machinePower = consumption(ctx, idx, machine, "PowerConsumption", {
    unit: standardUnits.kilowatt,
    range: [0, 16],
    nominal: 8,
    noise: 0.3,
    limits: { highLimit: 12 },
    deviation: { lowDeviation: 3, highDeviation: 3 },
    setpoint: 8,
  });
  const machineAir = consumption(ctx, idx, machine, "AirConsumption", {
    unit: standardUnits.cubic_metre_per_hour,
    range: [0, 3200],
    nominal: 2300,
    noise: 30,
    limits: { lowLimit: 1000, highLimit: 2900 },
    deviation: { lowDeviation: 450, highDeviation: 450 },
    setpoint: 2300,
  });
  const systemSignals = [
    sensor(ctx, idx, machine, "PressureLoss", {
      unit: standardUnits.cubic_metre_per_hour,
      range: [0, 400],
      nominal: 70,
      noise: 5,
      limits: { highLimit: 260 },
      deviation: { lowDeviation: 110, highDeviation: 110 },
      setpoint: 70,
    }),
    machinePower.bundle,
    machineAir.bundle,
  ];

  const filterUnit = createFilterUnit(ctx, idx, machine);
  const filterAidDevice = createFilterAidDevice(ctx, idx, machine);
  const fan = createFan(ctx, idx, machine);
  const temperatureRegulator = createTemperatureRegulator(ctx, idx, machine);
  const safetySystem = createSafetySystem(ctx, idx, machine);

  // example 2: fan, temperature regulator and safety system are shared by several
  // components, which the PAEFS `Uses` reference expresses (section 10.1)
  for (const shared of [fan.object, temperatureRegulator.object, safetySystem]) {
    uses(idx, machine, shared);
    uses(idx, filterUnit.unit, shared);
  }

  // FilterMachineIdentificationType adds NominalAirflow and RatedPower to the DI nameplate
  const identification = obj(machine, "Identification") as UAObject;
  fillNameplate(identification, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "PAEFS-LASER-200",
    SerialNumber: "PAEFS-2025-0001",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:FilterSystem:2025-0001",
    DeviceRevision: "1.0",
    Location: "Hall 1 / Laser cell",
  });
  unitValue(ctx, identification, "NominalAirflow", standardUnits.cubic_metre_per_hour, 2500);
  unitValue(ctx, identification, "RatedPower", standardUnits.kilowatt, 7.5);

  startPAEFSSimulation({
    ctx,
    idx,
    machine,
    itemState,
    systemSignals,
    lifetimes: [
      { lifetime: machinePower.lifetime, bundle: machinePower.bundle },
      { lifetime: machineAir.lifetime, bundle: machineAir.bundle },
      ...filterUnit.lifetimes,
      ...filterAidDevice.lifetimes,
      ...fan.lifetimes,
      ...temperatureRegulator.lifetimes,
    ],
    filterUnit,
    filterAidDevice,
    fan,
    temperatureRegulator,
    safetySystem,
  });

  wireMethods(machine, itemState, filterUnit, filterAidDevice);
};

// -----------------------------------------------------------------------------
// components
// -----------------------------------------------------------------------------

interface SensorSpec {
  unit: EUInformation;
  range: [number, number];
  nominal: number;
  noise: number;
  /** absolute limits; missing bounds fall back to the engineering range */
  limits: Partial<ProcessValueLimits>;
  deviation: ProcessValueDeviation;
  setpoint: number;
}

export interface AirConnectionBundle {
  connection: UAObject;
  connectionOpen: UAVariable;
  airflow: ProcessValueBundle;
}

export interface FilterUnitBundle {
  unit: UAObject;
  itemState: StateMachine;
  separators: UAObject[];
  separatorSignals: ProcessValueBundle[];
  cleaningUnit: UAObject;
  valve: UAObject;
  dischargeSystem: UAObject;
  airIntake: AirConnectionBundle;
  airOutlet: AirConnectionBundle;
  airflow: ProcessValueBundle;
  pressure: ProcessValueBundle;
  rotationalSpeed: ProcessValueBundle;
  pressureLoss: ProcessValueBundle;
  cleaningInterval: ProcessValueBundle;
  cleaningEffect: ProcessValueBundle;
  reservoirPressure: ProcessValueBundle;
  fillingLevel: ProcessValueBundle;
  unitPowerConsumption: ProcessValueBundle;
  unitAirConsumption: ProcessValueBundle;
  cleaningAirConsumption: ProcessValueBundle;
  dischargeAirConsumption: ProcessValueBundle;
  lifetimes: { lifetime: UAVariable | undefined; bundle: ProcessValueBundle }[];
}

function createFilterUnit(ctx: MachineryContext, idx: number, machine: UAObject): FilterUnitBundle {
  const unit = paefsType(ctx, 1012).instantiate({
    browseName: { name: "FilterUnit1", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: machine,
    optionals: [
      // https://reference.opcfoundation.org/PAEFS/v100/docs/7.6.1
      // the counter properties come from the Machinery interface of FilterUnitType
      "MaintenanceRequested",
      "Malfunction",
      // ConsumptionType keeps its signal under CurrentConsumption (section 7.4)
      "AirConsumption",
      "PowerConsumption",
      "PressureLoss",
      "Pressure",
      "Airflow",
      "RotationalSpeed",
      "Identification",
      "MachineryBuildingBlocks",
      "SetAndActivateAirflowSetpoint",
      "SetAndActivatePressureSetpoint",
      "SetAndActivateRotationalSpeedSetpoint",
    ],
  } as InstantiateObjectOptions);
  fillNameplate(obj(unit, "Identification") as UAObject, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "FILTERUNIT-1",
    SerialNumber: "FU-2025-0001",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:FilterUnit1",
    DeviceRevision: "1.0",
  });
  const itemState = itemStateOf(ctx, unit);

  // example 2: three cartridge filters as separators of the filter unit
  const separators: UAObject[] = [];
  const separatorSignals: ProcessValueBundle[] = [];
  for (let i = 1; i <= 3; i++) {
    const separator = paefsType(ctx, 1013).instantiate({
      browseName: { name: `CartridgeFilter${i}`, namespaceIndex: idx },
      namespace: ctx.namespace,
      componentOf: unit,
      optionals: ["FilterMediumState", "Humidity", "Temperature", "FilterMediumOperatingHours", "Identification"],
    } as InstantiateObjectOptions);
    fillNameplate(obj(separator, "Identification") as UAObject, {
      Manufacturer: "PAEFS Sample Manufacturer",
      Model: "CARTRIDGE-H13",
      SerialNumber: `CF-2025-010${i}`,
      ProductInstanceUri: `urn:opcfoundation.org:UA:PAEFS:CartridgeFilter${i}`,
    });
    separatorSignals.push(
      sensor(ctx, idx, separator, "FilterMediumState", {
        unit: standardUnits.millibar,
        range: [0, 400],
        nominal: 40 + i * 12,
        noise: 4,
        limits: { highLimit: 220 },
        deviation: { lowDeviation: 100, highDeviation: 100 },
        setpoint: 40 + i * 12,
      }),
    );
    separators.push(separator);
  }

  const cleaningUnit = paefsType(ctx, 1005).instantiate({
    browseName: { name: "CleaningUnit", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: unit,
    optionals: [
      // https://reference.opcfoundation.org/PAEFS/v100/docs/7.20.1
      "AutomaticCleaningEnabled",
      "CleaningActive",
      "CleaningRecommended",
      "TotalCleaningCycles",
      "Malfunction",
      "CleaningInterval",
      "FilterCleaningEffect",
      "ReservoirPressure",
      "AirConsumption",
      "Identification",
      "RequestCleaning",
    ],
  } as InstantiateObjectOptions);
  prop(cleaningUnit, "AutomaticCleaningEnabled")?.setValueFromSource({ dataType: DataType.Boolean, value: true });
  prop(cleaningUnit, "CleaningActive")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(cleaningUnit, "CleaningRecommended")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(cleaningUnit, "TotalCleaningCycles")?.setValueFromSource({ dataType: DataType.UInt32, value: 0 });
  prop(cleaningUnit, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });

  const valve = paefsType(ctx, 1016).instantiate({
    browseName: { name: "WashingAgentValve", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: cleaningUnit,
    optionals: ["Open", "Malfunction"],
  } as InstantiateObjectOptions);
  prop(valve, "Open")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(valve, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });

  const dischargeSystem = paefsType(ctx, 1006).instantiate({
    browseName: { name: "DischargeSystem", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: unit,
    optionals: [
      "FillingLevel",
      "AirConsumption",
      "DischargeContainerInstalled",
      "DischargeSystemEnabled",
      "MaintenanceSwitchOn",
      "Malfunction",
      "Identification",
    ],
  } as InstantiateObjectOptions);
  prop(dischargeSystem, "DischargeContainerInstalled")?.setValueFromSource({ dataType: DataType.Boolean, value: true });
  prop(dischargeSystem, "DischargeSystemEnabled")?.setValueFromSource({ dataType: DataType.Boolean, value: true });
  prop(dischargeSystem, "MaintenanceSwitchOn")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(dischargeSystem, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });

  const unitPower = consumption(ctx, idx, unit, "PowerConsumption", {
    unit: standardUnits.kilowatt,
    range: [0, 12],
    nominal: 6,
    noise: 0.25,
    limits: { highLimit: 9 },
    deviation: { lowDeviation: 2.5, highDeviation: 2.5 },
    setpoint: 6,
  });
  const unitAir = consumption(ctx, idx, unit, "AirConsumption", {
    unit: standardUnits.cubic_metre_per_hour,
    range: [0, 3000],
    nominal: 2200,
    noise: 25,
    limits: { lowLimit: 1200, highLimit: 2800 },
    deviation: { lowDeviation: 400, highDeviation: 400 },
    setpoint: 2200,
  });
  const cleaningAir = consumption(ctx, idx, cleaningUnit, "AirConsumption", {
    unit: standardUnits.cubic_metre_per_hour,
    range: [0, 300],
    nominal: 90,
    noise: 5,
    limits: { highLimit: 220 },
    deviation: { lowDeviation: 70, highDeviation: 70 },
    setpoint: 90,
  });
  const dischargeAir = consumption(ctx, idx, dischargeSystem, "AirConsumption", {
    unit: standardUnits.cubic_metre_per_hour,
    range: [0, 300],
    nominal: 60,
    noise: 4,
    limits: { highLimit: 220 },
    deviation: { lowDeviation: 70, highDeviation: 70 },
    setpoint: 60,
  });

  return {
    unit,
    itemState,
    separators,
    separatorSignals,
    cleaningUnit,
    valve,
    dischargeSystem,
    airIntake: createAirConnection(ctx, idx, unit, "AirIntakeConnection"),
    airOutlet: createAirConnection(ctx, idx, unit, "AirOutletConnection"),
    airflow: sensor(ctx, idx, unit, "Airflow", {
      unit: standardUnits.cubic_metre_per_hour,
      range: [0, 3000],
      nominal: 2200,
      noise: 25,
      limits: { lowLimit: 1200, highLimit: 2800 },
      deviation: { lowDeviation: 400, highDeviation: 400 },
      setpoint: 2200,
    }),
    pressure: sensor(ctx, idx, unit, "Pressure", {
      unit: standardUnits.millibar,
      range: [-800, 200],
      nominal: -450,
      noise: 15,
      limits: { lowLimit: -700, highLimit: -120 },
      deviation: { lowDeviation: 200, highDeviation: 200 },
      setpoint: -450,
    }),
    rotationalSpeed: sensor(ctx, idx, unit, "RotationalSpeed", {
      unit: standardUnits.revolutions_per_minute,
      range: [0, 3500],
      nominal: 1800,
      noise: 40,
      limits: { lowLimit: 600, highLimit: 3000 },
      deviation: { lowDeviation: 500, highDeviation: 500 },
      setpoint: 1800,
    }),
    pressureLoss: sensor(ctx, idx, unit, "PressureLoss", {
      unit: standardUnits.millibar,
      range: [0, 400],
      nominal: 60,
      noise: 4,
      limits: { highLimit: 250 },
      deviation: { lowDeviation: 100, highDeviation: 100 },
      setpoint: 60,
    }),
    cleaningInterval: sensor(ctx, idx, cleaningUnit, "CleaningInterval", {
      unit: standardUnits.second,
      range: [0, 6000],
      nominal: 1800,
      noise: 30,
      limits: { highLimit: 4500 },
      deviation: { lowDeviation: 800, highDeviation: 800 },
      setpoint: 1800,
    }),
    cleaningEffect: sensor(ctx, idx, cleaningUnit, "FilterCleaningEffect", {
      unit: standardUnits.percent,
      range: [0, 100],
      nominal: 85,
      noise: 3,
      limits: { lowLimit: 55 },
      deviation: { lowDeviation: 25, highDeviation: 25 },
      setpoint: 85,
    }),
    reservoirPressure: sensor(ctx, idx, cleaningUnit, "ReservoirPressure", {
      unit: standardUnits.millibar,
      range: [0, 1200],
      nominal: 600,
      noise: 12,
      limits: { lowLimit: 300, highLimit: 1000 },
      deviation: { lowDeviation: 200, highDeviation: 200 },
      setpoint: 600,
    }),
    fillingLevel: sensor(ctx, idx, dischargeSystem, "FillingLevel", {
      unit: standardUnits.percent,
      range: [0, 100],
      nominal: 35,
      noise: 2,
      limits: { highLimit: 90 },
      deviation: { lowDeviation: 40, highDeviation: 40 },
      setpoint: 35,
    }),
    unitPowerConsumption: unitPower.bundle,
    unitAirConsumption: unitAir.bundle,
    cleaningAirConsumption: cleaningAir.bundle,
    dischargeAirConsumption: dischargeAir.bundle,
    lifetimes: [
      { lifetime: unitPower.lifetime, bundle: unitPower.bundle },
      { lifetime: unitAir.lifetime, bundle: unitAir.bundle },
      { lifetime: cleaningAir.lifetime, bundle: cleaningAir.bundle },
      { lifetime: dischargeAir.lifetime, bundle: dischargeAir.bundle },
    ],
  };
}

/** AirConnectionType (section 7.7.1): AirConnectionOpenEnum Open=0, Closed=1, Opening=2, Closing=3 */
function createAirConnection(ctx: MachineryContext, idx: number, parent: UAObject, browseName: string): AirConnectionBundle {
  const connection = paefsType(ctx, 1007).instantiate({
    browseName: { name: browseName, namespaceIndex: idx },
    nodeId: `ns=${idx};s=PAEFS-${browseName}`,
    namespace: ctx.namespace,
    componentOf: parent,
    optionals: ["ConnectionOpen", "Malfunction", "Airflow", "Pressure", "Open", "Close"],
  } as InstantiateObjectOptions);
  const connectionOpen = prop(connection, "ConnectionOpen") as UAVariable;
  connectionOpen.setValueFromSource({ dataType: DataType.Int32, value: 0 });
  prop(connection, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  return {
    connection,
    connectionOpen,
    airflow: sensor(ctx, idx, connection, "Airflow", {
      unit: standardUnits.cubic_metre_per_hour,
      range: [0, 3000],
      nominal: 2200,
      noise: 25,
      limits: { lowLimit: 900, highLimit: 2800 },
      deviation: { lowDeviation: 400, highDeviation: 400 },
      setpoint: 2200,
    }),
  };
}

export interface FilterAidDeviceBundle {
  device: UAObject;
  fillingLevel: ProcessValueBundle;
  signals: ProcessValueBundle[];
  lifetimes: { lifetime: UAVariable; bundle: ProcessValueBundle }[];
}

/** FilterAidDeviceStatusEnum DeviceActive=0, DeviceInactive=1, FillingActive=2, DischargeActive=3 */
function createFilterAidDevice(ctx: MachineryContext, idx: number, machine: UAObject): FilterAidDeviceBundle {
  const device = paefsType(ctx, 1004).instantiate({
    browseName: { name: "FilterAidDevice", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: machine,
    optionals: [
      // https://reference.opcfoundation.org/PAEFS/v100/docs/7.11.1
      "AutomaticDosingEnabled",
      "CompressedAirSupplyInterrupted",
      "ContainerOpen",
      "DosingRequested",
      "FilterAidDeviceStatus",
      "Malfunction",
      "FillingLevel",
      "DosageAmount",
      "AirConsumption",
      "PowerConsumption",
      "Identification",
      "TriggerDosing",
      "ResetFillingLevel",
    ],
  } as InstantiateObjectOptions);
  fillNameplate(obj(device, "Identification") as UAObject, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "AID-DOSER-200",
    SerialNumber: "AID-2025-0003",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:FilterAidDevice",
  });
  prop(device, "FilterAidDeviceStatus")?.setValueFromSource({ dataType: DataType.Int32, value: 0 });
  prop(device, "AutomaticDosingEnabled")?.setValueFromSource({ dataType: DataType.Boolean, value: true });
  prop(device, "ContainerOpen")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(device, "DosingRequested")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(device, "CompressedAirSupplyInterrupted")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(device, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  const fillingLevel = sensor(ctx, idx, device, "FillingLevel", {
    unit: standardUnits.percent,
    range: [0, 100],
    nominal: 60,
    noise: 1.5,
    limits: { lowLimit: 15 },
    deviation: { lowDeviation: 30, highDeviation: 30 },
    setpoint: 60,
  });
  const dosageAmount = sensor(ctx, idx, device, "DosageAmount", {
    unit: standardUnits.kilogram,
    range: [0, 20],
    nominal: 4,
    noise: 0.3,
    limits: { highLimit: 12 },
    deviation: { lowDeviation: 3, highDeviation: 3 },
    setpoint: 4,
  });
  const powerConsumption = consumption(ctx, idx, device, "PowerConsumption", {
    unit: standardUnits.kilowatt,
    range: [0, 5],
    nominal: 1.4,
    noise: 0.1,
    limits: { highLimit: 3.5 },
    deviation: { lowDeviation: 1.2, highDeviation: 1.2 },
    setpoint: 1.4,
  });
  const airConsumption = consumption(ctx, idx, device, "AirConsumption", {
    unit: standardUnits.cubic_metre_per_hour,
    range: [0, 400],
    nominal: 120,
    noise: 6,
    limits: { highLimit: 300 },
    deviation: { lowDeviation: 80, highDeviation: 80 },
    setpoint: 120,
  });
  return {
    device,
    fillingLevel,
    signals: [fillingLevel, dosageAmount, powerConsumption.bundle, airConsumption.bundle],
    lifetimes: [
      { lifetime: powerConsumption.lifetime, bundle: powerConsumption.bundle },
      { lifetime: airConsumption.lifetime, bundle: airConsumption.bundle },
    ],
  };
}

export interface ComponentBundle {
  object: UAObject;
  signals: ProcessValueBundle[];
  lifetimes: { lifetime: UAVariable; bundle: ProcessValueBundle }[];
}

function createFan(ctx: MachineryContext, idx: number, machine: UAObject): ComponentBundle {
  const fan = paefsType(ctx, 1009).instantiate({
    browseName: { name: "Fan", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: machine,
    optionals: ["RotationalSpeed", "PowerConsumption", "MaintenanceSwitchOn", "Malfunction", "Identification"],
  } as InstantiateObjectOptions);
  fillNameplate(obj(fan, "Identification") as UAObject, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "FAN-R2500",
    SerialNumber: "FAN-2025-0007",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:Fan",
  });
  prop(fan, "MaintenanceSwitchOn")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(fan, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  const rotationalSpeed = sensor(ctx, idx, fan, "RotationalSpeed", {
    unit: standardUnits.revolutions_per_minute,
    range: [0, 3500],
    nominal: 1800,
    noise: 40,
    limits: { lowLimit: 600, highLimit: 3000 },
    deviation: { lowDeviation: 500, highDeviation: 500 },
    setpoint: 1800,
  });
  const power = consumption(ctx, idx, fan, "PowerConsumption", {
    unit: standardUnits.kilowatt,
    range: [0, 12],
    nominal: 5.5,
    noise: 0.2,
    limits: { highLimit: 9 },
    deviation: { lowDeviation: 2.5, highDeviation: 2.5 },
    setpoint: 5.5,
  });
  return {
    object: fan,
    signals: [rotationalSpeed, power.bundle],
    lifetimes: [{ lifetime: power.lifetime, bundle: power.bundle }],
  };
}

function createTemperatureRegulator(ctx: MachineryContext, idx: number, machine: UAObject): ComponentBundle {
  const regulator = paefsType(ctx, 1017).instantiate({
    browseName: { name: "TemperatureRegulator", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: machine,
    optionals: ["Temperature", "PowerConsumption", "Malfunction", "Identification"],
  } as InstantiateObjectOptions);
  fillNameplate(obj(regulator, "Identification") as UAObject, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "TEMP-REG-40",
    SerialNumber: "TR-2025-0005",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:TemperatureRegulator",
  });
  prop(regulator, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  const temperature = sensor(ctx, idx, regulator, "Temperature", {
    unit: standardUnits.degree_celsius,
    range: [-20, 120],
    nominal: 22,
    noise: 0.8,
    limits: { lowLimit: 8, highLimit: 45 },
    deviation: { lowDeviation: 12, highDeviation: 12 },
    setpoint: 22,
  });
  const power = consumption(ctx, idx, regulator, "PowerConsumption", {
    unit: standardUnits.kilowatt,
    range: [0, 8],
    nominal: 2.2,
    noise: 0.15,
    limits: { highLimit: 6 },
    deviation: { lowDeviation: 1.8, highDeviation: 1.8 },
    setpoint: 2.2,
  });
  return {
    object: regulator,
    signals: [temperature, power.bundle],
    lifetimes: [{ lifetime: power.lifetime, bundle: power.bundle }],
  };
}

function createSafetySystem(ctx: MachineryContext, idx: number, machine: UAObject): UAObject {
  const safety = paefsType(ctx, 1008).instantiate({
    browseName: { name: "SafetySystem", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: machine,
    optionals: ["Malfunction", "Triggered", "Identification"],
  } as InstantiateObjectOptions);
  fillNameplate(obj(safety, "Identification") as UAObject, {
    Manufacturer: "PAEFS Sample Manufacturer",
    Model: "SAFE-INTERLOCK-3",
    SerialNumber: "SAFE-2025-0009",
    ProductInstanceUri: "urn:opcfoundation.org:UA:PAEFS:SafetySystem",
  });
  prop(safety, "Triggered")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  prop(safety, "Malfunction")?.setValueFromSource({ dataType: DataType.Boolean, value: false });
  return safety;
}

// -----------------------------------------------------------------------------
// sensors and process values
// -----------------------------------------------------------------------------

/**
 * A PAEFS sensor (`SensorMonitoringType`, `SensorSetpointReadType` or
 * `SensorSetpointWriteType`) holds a Machinery `ProcessValueType` as its `Signal`; that
 * signal gets the engineering data, the simulated value and the Exclusive Limit and
 * Deviation alarms of OPC 40000-2.
 */
function sensor(ctx: MachineryContext, idx: number, host: UAObject, browseName: string, spec: SensorSpec): ProcessValueBundle {
  const sensorObject = obj(host, browseName) as UAObject;
  if (!sensorObject) {
    throw new Error(`${host.browseName.name} has no sensor '${browseName}'`);
  }
  return wireSensor(ctx, idx, sensorObject, spec);
}

/**
 * ConsumptionType (section 7.4) keeps its signal in an optional `CurrentConsumption`
 * sensor and counts the total in a `LifetimeConsumption` AnalogUnitType variable. Both
 * are declared on the type, so they are instantiated on the instance here.
 */
function consumption(
  ctx: MachineryContext,
  idx: number,
  host: UAObject,
  browseName: string,
  spec: SensorSpec,
): { bundle: ProcessValueBundle; lifetime: UAVariable } {
  const wrapper = obj(host, browseName) as UAObject;
  if (!wrapper) {
    throw new Error(`${host.browseName.name} has no consumption '${browseName}'`);
  }
  const current = obj(wrapper, "CurrentConsumption") as UAObject ?? paefsType(ctx, 1010).instantiate({
    browseName: { name: "CurrentConsumption", namespaceIndex: idx },
    namespace: ctx.namespace,
    componentOf: wrapper,
    optionals: ["Signal"],
  } as InstantiateObjectOptions);
  const lifetime = (obj(wrapper, "LifetimeConsumption") as unknown as UAVariable | undefined) ?? ctx.namespace.addVariable({
    browseName: { name: "LifetimeConsumption", namespaceIndex: idx },
    componentOf: wrapper,
    dataType: DataType.Double,
  });
  lifetime.setValueFromSource({ dataType: DataType.Double, value: 0 });
  return { bundle: wireSensor(ctx, idx, current, spec), lifetime };
}

function wireSensor(ctx: MachineryContext, idx: number, sensorObject: UAObject, spec: SensorSpec): ProcessValueBundle {
  // AnalogDigitalEnum: Analog=0, Digital=1
  prop(sensorObject, "SignalForm")?.setValueFromSource({ dataType: DataType.Int32, value: 0 });
  // exactly one setpoint of a filter unit is active at a time
  prop(sensorObject, "IsActiveSetpoint")?.setValueFromSource({ dataType: DataType.Boolean, value: false });

  const signal = obj(sensorObject, "Signal") as UAObject;
  if (!signal) {
    throw new Error(`${sensorObject.browseName.name} has no Signal child`);
  }
  // Part 8 §5.3: a condition source has to be the target of a HasEventSource reference,
  // which has to exist before the alarms are installed on it
  sensorObject.addReference({ referenceType: "HasEventSource", nodeId: signal.nodeId });
  // the node set declares AnalogSignal as `Number`; an alarm input has to be a numeric scalar
  const analogSignal = varChild(signal, "AnalogSignal") as UAVariable;
  analogSignal.dataType = coerceNodeId(DataType.Double);
  analogSignal.valueRank = -1;
  setRange(ctx, analogSignal, spec.range);
  prop(analogSignal, "EngineeringUnits")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(EU_INFORMATION_DATA_TYPE, {
      namespaceUri: spec.unit.namespaceUri,
      unitId: spec.unit.unitId,
      displayName: spec.unit.displayName,
      description: spec.unit.description,
    }),
  });

  const simulator = new ProcessValueSimulator({
    min: spec.range[0],
    max: spec.range[1],
    nominal: spec.nominal,
    initialValue: spec.nominal,
    noise: spec.noise,
    convergence: 0.25,
  });
  analogSignal.setValueFromSource({ dataType: DataType.Double, value: simulator.currentValue });
  // missing absolute limits fall back to the engineering range of the signal
  const limits: ProcessValueLimits = {
    lowLowLimit: spec.limits.lowLowLimit ?? spec.range[0],
    lowLimit: spec.limits.lowLimit ?? spec.range[0],
    highLimit: spec.limits.highLimit ?? spec.range[1],
    highHighLimit: spec.limits.highHighLimit ?? spec.range[1],
  };
  varChild(analogSignal, "LowLimit")?.setValueFromSource({ dataType: DataType.Double, value: limits.lowLimit });
  varChild(analogSignal, "HighLimit")?.setValueFromSource({ dataType: DataType.Double, value: limits.highLimit });

  // ProcessValueSetpoint is optional in ProcessValueType, so it is added when missing
  const setpoint = varChild(signal, "ProcessValueSetpoint") ?? ctx.namespace.addVariable({
    browseName: { name: "ProcessValueSetpoint", namespaceIndex: ctx.processValuesIdx },
    componentOf: signal,
    dataType: DataType.Double,
  });
  setpoint.dataType = coerceNodeId(DataType.Double);
  setpoint.valueRank = -1;
  setpoint.setValueFromSource({ dataType: DataType.Double, value: spec.setpoint });
  setRange(ctx, setpoint, spec.range);

  // `Status` and `AlarmSuppression` are optional in ProcessValueType, so they are added here
  const status = varChild(signal, "Status") ?? ctx.namespace.addVariable({
    browseName: { name: "Status", namespaceIndex: ctx.processValuesIdx },
    componentOf: signal,
    dataType: DataType.UInt16,
  });
  status.setValueFromSource({ dataType: DataType.UInt16, value: 0 });

  // the alarms evaluate their input node as soon as they are installed, so the signal
  // starts at its nominal value and no spurious alarm is raised at server startup
  const limitAlarm = ctx.namespace.instantiateExclusiveLimitAlarm("ExclusiveLimitAlarmType", {
    browseName: "LimitAlarm",
    conditionName: `${sensorObject.browseName.name} absolute limit`,
    conditionOf: signal,
    conditionSource: signal,
    inputNode: analogSignal,
    lowLowLimit: limits.lowLowLimit ?? spec.range[0],
    lowLimit: limits.lowLimit,
    highLimit: limits.highLimit,
    highHighLimit: limits.highHighLimit ?? spec.range[1],
    optionals: ["ConfirmedState", "Confirm"],
  });
  limitAlarm.retain.setValueFromSource({ dataType: DataType.Boolean, value: true });
  const deviationAlarm = ctx.namespace.instantiateExclusiveDeviationAlarm({
    browseName: "DeviationAlarm",
    conditionName: `${sensorObject.browseName.name} deviation from setpoint`,
    conditionOf: signal,
    conditionSource: signal,
    inputNode: analogSignal,
    setpointNode: setpoint as unknown as UAVariableT<number, DataType.Double>,
    lowLowLimit: -(spec.deviation.lowLowDeviation ?? spec.deviation.lowDeviation * 2),
    lowLimit: -spec.deviation.lowDeviation,
    highLimit: spec.deviation.highDeviation,
    highHighLimit: spec.deviation.highHighDeviation ?? spec.deviation.highDeviation * 2,
  });
  deviationAlarm.retain.setValueFromSource({ dataType: DataType.Boolean, value: true });
  signal.addReference({ referenceType: "HasEventSource", nodeId: limitAlarm.nodeId });
  signal.addReference({ referenceType: "HasEventSource", nodeId: deviationAlarm.nodeId });

  const percentageValue = varChild(analogSignal, "PercentageValue");
  prop(percentageValue ?? analogSignal, "EURange")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(RANGE_DATA_TYPE, { low: 0, high: 100 }),
  });
  analogSignal.setValueFromSource({ dataType: DataType.Double, value: simulator.currentValue });

  void idx;
  return {
    processValue: signal,
    simulator,
    analogSignal,
    percentageValue,
    setpoint,
    status,
    alarmSuppression: varChild(signal, "AlarmSuppression") ?? ctx.namespace.addVariable({
      browseName: { name: "AlarmSuppression", namespaceIndex: ctx.processValuesIdx },
      componentOf: signal,
      dataType: DataType.UInt16,
    }),
    limitAlarm,
    deviationAlarm,
    limits,
    deviation: spec.deviation,
  };
}

// -----------------------------------------------------------------------------
// methods
// -----------------------------------------------------------------------------

/** The single `Value` argument of the SetAndActivate...Setpoint methods. */
function inputValue(inputArguments: Variant[]): number | undefined {
  const value = inputArguments[0]?.value;
  return typeof value === "number" ? value : undefined;
}

function succeed(callback: CallbackT<CallMethodResultOptions>): void {
  callback(null, { statusCode: StatusCodes.Good } as CallMethodResultOptions);
}

function wireMethods(
  machine: UAObject,
  itemState: StateMachine,
  filterUnit: FilterUnitBundle,
  filterAidDevice: FilterAidDeviceBundle,
): void {
  // FilterSystemType OperationOn/OperationOff (7.5.2/7.5.3): the filter units are
  // components of this system, so the system owns the operation methods. Only the item
  // state machine is moved; OPC 40740 does not define an operation mode building block.
  bind(machine, "OperationOn", (_args, session, callback) => {
    log(`FilterSystem.OperationOn (session '${session.session?.getSessionId()}')`);
    if (itemState.setState("Executing")) {
      log(`FilterSystem is now ${stateText(itemState)}`);
    }
    succeed(callback);
  });
  bind(machine, "OperationOff", (_args, session, callback) => {
    log(`FilterSystem.OperationOff (session '${session.session?.getSessionId()}')`);
    if (itemState.setState("NotExecuting")) {
      log(`FilterSystem is now ${stateText(itemState)}`);
    }
    succeed(callback);
  });

  // the three mutually exclusive setpoints of FilterUnitType (7.6.2 - 7.6.4)
  const setpointMethods = [
    ["SetAndActivateAirflowSetpoint", "airflow"],
    ["SetAndActivatePressureSetpoint", "pressure"],
    ["SetAndActivateRotationalSpeedSetpoint", "rotationalSpeed"],
  ] as [string, keyof FilterUnitBundle][];
  for (const [method, key] of setpointMethods) {
    bind(filterUnit.unit, method, (args, session, callback) => {
      const value = inputValue(args);
      if (value === undefined) {
        callback(null, { statusCode: StatusCodes.BadTypeMismatch } as CallMethodResultOptions);
        return;
      }
      log(`FilterUnit1.${method}(${value}) (session '${session.session?.getSessionId()}')`);
      const bundle = filterUnit[key] as ProcessValueBundle;
      bundle.setpoint.setValueFromSource({ dataType: DataType.Double, value });
      bundle.simulator.setSetpoint(value);
      // setpoints are mutually exclusive: the other two are deactivated
      const others = ["airflow", "pressure", "rotationalSpeed"].filter((k) => k !== key);
      for (const other of others) {
        const sensorObject = obj(filterUnit.unit, capitalize(other)) as UAObject;
        setValueIfChanged(prop(sensorObject, "IsActiveSetpoint"), { dataType: DataType.Boolean, value: false });
      }
      setValueIfChanged(prop(obj(filterUnit.unit, capitalize(key)) as UAObject, "IsActiveSetpoint"), {
        dataType: DataType.Boolean,
        value: true,
      });
      succeed(callback);
    });
  }

  // AirConnectionType Open/Close (7.7.2/7.7.3)
  for (const air of [filterUnit.airIntake, filterUnit.airOutlet]) {
    bind(air.connection, "Open", (_args, session, callback) => {
      log(`${air.connection.browseName.name}.Open (session '${session.session?.getSessionId()}')`);
      setValueIfChanged(air.connectionOpen, { dataType: DataType.Int32, value: 0 }); // Open
      succeed(callback);
    });
    bind(air.connection, "Close", (_args, session, callback) => {
      log(`${air.connection.browseName.name}.Close (session '${session.session?.getSessionId()}')`);
      setValueIfChanged(air.connectionOpen, { dataType: DataType.Int32, value: 1 }); // Closed
      succeed(callback);
    });
  }

  // CleaningUnitType RequestCleaning (7.20.2)
  bind(filterUnit.cleaningUnit, "RequestCleaning", (_args, session, callback) => {
    log(`CleaningUnit.RequestCleaning (session '${session.session?.getSessionId()}')`);
    setValueIfChanged(prop(filterUnit.cleaningUnit, "CleaningRecommended"), { dataType: DataType.Boolean, value: true });
    succeed(callback);
  });

  // FilterAidDeviceType TriggerDosing / ResetFillingLevel (7.11.2/7.11.3)
  bind(filterAidDevice.device, "TriggerDosing", (_args, session, callback) => {
    log(`FilterAidDevice.TriggerDosing (session '${session.session?.getSessionId()}')`);
    setValueIfChanged(prop(filterAidDevice.device, "DosingRequested"), { dataType: DataType.Boolean, value: true });
    succeed(callback);
  });
  bind(filterAidDevice.device, "ResetFillingLevel", (_args, session, callback) => {
    log(`FilterAidDevice.ResetFillingLevel (session '${session.session?.getSessionId()}')`);
    succeed(callback);
  });
}

function bind(
  host: UAObject,
  browseName: string,
  body: (args: Variant[], session: ISessionContext, callback: CallbackT<CallMethodResultOptions>) => void,
): void {
  const method = host.getMethodByName(browseName) as UAMethod | undefined;
  if (!method) {
    throw new Error(`${host.browseName.name} has no method '${browseName}'`);
  }
  method.bindMethod(function (
    this: unknown,
    args: Variant[],
    session: ISessionContext,
    callback: CallbackT<CallMethodResultOptions>,
  ): void {
    try {
      body(args, session, callback);
    } catch (error) {
      console.log(error);
      callback(null, { statusCode: StatusCodes.BadInternalError } as CallMethodResultOptions);
    }
  });
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------

function paefsType(ctx: MachineryContext, id: number): UAObjectType {
  return ctx.addressSpace.findNode(`ns=${ctx.namespace.index};i=${id}`) as UAObjectType;
}

/**
 * The PAEFS `Uses` reference (section 10.1) links components that share a device without
 * containing it. The reference type has to be given as a node id *string*: passing a NodeId
 * object skips the reference-type lookup and the reference is rejected as invalid.
 */
function uses(idx: number, host: UAObject, used: UAObject): void {
  host.addReference({ referenceType: `ns=${idx};i=4002`, nodeId: used.nodeId });
}

/**
 * The PAEFS node set declares the `MachineryItemState` placeholder inside the optional
 * `MachineryBuildingBlocks` folder (section 7.5.4). It is promoted into a node-opcua state
 * machine instead of OPC 40001-1 creating another building block next to it.
 */
function itemStateOf(ctx: MachineryContext, host: UAObject): StateMachine {
  const buildingBlocks = obj(host, "MachineryBuildingBlocks") as UAObject;
  const itemState = buildingBlocks && obj(buildingBlocks, "MachineryItemState");
  if (!itemState) {
    throw new Error(`${host.browseName.name} has no MachineryItemState placeholder`);
  }
  return promoteItemState(ctx, itemState);
}

/** Child lookup that ignores the namespace index the node set used for the browse name. */
function obj(node: UAObject | UAVariable, name: string): UAObject | undefined {
  return node
    .getComponents()
    .find((c) => c.browseName.name === name || c.browseName.name === `<${name}>`) as UAObject | undefined;
}

function varChild(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return obj(node, name) as unknown as UAVariable | undefined;
}

/** Nameplate fields of DI `IVendorNameplateType` are HasProperty children. */
function prop(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return node.getProperties().find((p) => p.browseName.name === name) as UAVariable | undefined;
}

/** Writes the `EURange` property of an analog signal or setpoint. */
function setRange(ctx: MachineryContext, node: UAVariable, range: [number, number]): void {
  prop(node, "EURange")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(RANGE_DATA_TYPE, { low: range[0], high: range[1] }),
  });
}

/**
 * The nameplate fields of DI `IVendorNameplateType` are HasProperty children. `Manufacturer`
 * and `Model` are `LocalizedText`, the other fields are `String`, so the variant has to
 * follow the data type the node set declared.
 */
function fillNameplate(identification: UAObject, plate: Record<string, string>): void {
  for (const [name, value] of Object.entries(plate)) {
    const variable = prop(identification, name);
    if (!variable) continue;
    if (variable.dataType?.value === 21) {
      setValueIfChanged(variable, {
        dataType: DataType.LocalizedText,
        value: new LocalizedText({ locale: "en", text: value }),
      });
    } else {
      setValueIfChanged(variable, { dataType: DataType.String, value });
    }
  }
}

function unitValue(ctx: MachineryContext, host: UAObject, name: string, unit: EUInformation, value: number): void {
  const variable = obj(host, name) as UAVariable | undefined;
  if (!variable) return;
  variable.setValueFromSource({ dataType: DataType.Double, value });
  prop(variable, "EngineeringUnits")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(EU_INFORMATION_DATA_TYPE, {
      namespaceUri: unit.namespaceUri,
      unitId: unit.unitId,
      displayName: unit.displayName,
      description: unit.description,
    }),
  });
}

function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function log(message: string): void {
  console.log(message);
}

/** The text of the item state machine's current state. */
function stateText(itemState: StateMachine): string {
  return itemState.currentState.readValue().value.value?.text ?? "unknown state";
}
