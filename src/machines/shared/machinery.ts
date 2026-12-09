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
  BaseNode,
  coerceLocalizedText,
  coerceNodeId,
  DataType,
  EUInformation,
  ExpandedNodeId,
  LocalizedText,
  Namespace,
  NodeId,
  NodeIdType,
  promoteToStateMachine,
  QualifiedName,
  UAEventType,
  UAObject,
  UAObjectType,
  UAVariable,
  UAVariableT,
} from "node-opcua";
import {
  ProcessValueDeviation,
  ProcessValueLimits,
  ProcessValueSimulator,
  ProcessValueStatus,
} from "./simulation";

const MACHINERY_URI = "http://opcfoundation.org/UA/Machinery/";
const PROCESS_VALUES_URI = "http://opcfoundation.org/UA/Machinery/ProcessValues/";
const DI_URI = "http://opcfoundation.org/UA/DI/";
const IA_URI = "http://opcfoundation.org/UA/IA/";

export const RANGE_DATA_TYPE = new NodeId(NodeIdType.NUMERIC, 884, 0);
export const EU_INFORMATION_DATA_TYPE = new NodeId(NodeIdType.NUMERIC, 887, 0);

export interface MachineryContext {
  addressSpace: AddressSpace;
  namespace: Namespace;
  machineryIdx: number;
  diIdx: number;
  processValuesIdx: number;
  iaIdx: number;
}

export function createMachineryContext(
  addressSpace: AddressSpace,
  namespaceUri: string,
): MachineryContext {
  return {
    addressSpace,
    namespace: addressSpace.registerNamespace(namespaceUri),
    machineryIdx: addressSpace.getNamespaceIndex(MACHINERY_URI),
    diIdx: addressSpace.getNamespaceIndex(DI_URI),
    processValuesIdx: addressSpace.getNamespaceIndex(PROCESS_VALUES_URI),
    iaIdx: addressSpace.getNamespaceIndex(IA_URI),
  };
}

function type(ctx: MachineryContext, id: number): UAObjectType {
  return ctx.addressSpace.findNode(`ns=${ctx.machineryIdx};i=${id}`) as UAObjectType;
}

function typeIn(ctx: MachineryContext, namespaceIndex: number, id: number): UAObjectType {
  return ctx.addressSpace.findNode(`ns=${namespaceIndex};i=${id}`) as UAObjectType;
}

function addIn(ctx: MachineryContext, id: number): UAObjectType {
  return ctx.addressSpace.findNode(`ns=${ctx.processValuesIdx};i=${id}`) as UAObjectType;
}

/**
 * Child lookup that ignores the browse name's namespace index: the node set declares
 * these children in the DI / Machinery / ProcessValues namespaces (`2:Manufacturer`,
 * `3:DeviceHealth`, ...), so matching on the plain name is what actually works.
 */
/** Browse-name lookup that ignores the namespace index and matches `<X>` placeholders. */
function childName(child: BaseNode, name: string): boolean {
  return child.browseName.name === name || child.browseName.name === `<${name}>`;
}

function varChild(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return node
    .getComponents()
    .find((child) => childName(child, name)) as UAVariable | undefined;
}

function propChild(node: UAObject | UAVariable, name: string): UAVariable | undefined {
  return node
    .getProperties()
    .find((property) => childName(property, name)) as UAVariable | undefined;
}

function objChild(node: UAObject | UAVariable, name: string): UAObject | UAVariable | undefined {
  return node.getComponents().find((child) => childName(child, name)) as
    | UAObject
    | UAVariable
    | undefined;
}

/**
 * Whitepaper (VDMA 40000) 2.1: the building blocks are AddIns, so every instance has to be
 * reachable through a HasAddIn reference of its host (the machine item, or the
 * MachineryBuildingBlocks folder aggregating the AddIns of a machine).
 */
export function declareAddIn(host: UAObject, instance: UAObject): void {
  instance.addReference({
    referenceType: "HasAddIn",
    nodeId: host.nodeId,
    isForward: false,
  });
}

/** What `UAVariable.setValueFromSource` accepts, so callers can pass a plain literal. */
type SourceValue = Parameters<UAVariable["setValueFromSource"]>[0];

/**
 * Compares a source value with what is currently stored on the variable, so that
 * unchanged values are not written again.
 */
function normalizeValue(value: unknown): unknown {
  if (value instanceof LocalizedText) {
    return `${value.locale ?? ""}\u0000${value.text ?? ""}`;
  }
  if (value instanceof QualifiedName || value instanceof NodeId) {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

/**
 * Writes the source value only if it really differs from the current one. That keeps
 * `SourceTimestamp` meaningful and avoids notifying monitoring subscriptions with
 * values that did not change.
 * Returns `true` when the variable was written.
 */
export function setValueIfChanged(variable: UAVariable | undefined, variant: SourceValue): boolean {
  if (!variable) {
    return false;
  }
  const current = variable.readValue?.()?.value?.value;
  if (current !== undefined && normalizeValue(current) === normalizeValue(variant.value)) {
    return false;
  }
  variable.setValueFromSource(variant);
  return true;
}

function setText(variable: UAVariable | undefined, text: string): void {
  setValueIfChanged(variable, {
    dataType: DataType.LocalizedText,
    value: new LocalizedText({ locale: "en", text }),
  });
}

function setString(variable: UAVariable | undefined, value: string): void {
  setValueIfChanged(variable, { dataType: DataType.String, value });
}

/**
 * Machinery Part 1 - MachineIdentificationType (https://reference.opcfoundation.org/Machinery/v104/docs/8.6).
 */
export interface MachineNameplate {
  manufacturer: string;
  model: string;
  serialNumber: string;
  productInstanceUri: string;
  deviceRevision?: string;
  hardwareRevision?: string;
  softwareRevision?: string;
  location?: string;
  yearOfConstruction?: number;
  initialOperationDate?: Date;
}

export function createMachineIdentification(
  ctx: MachineryContext,
  machine: UAObject,
  plate: MachineNameplate,
): UAObject {
  const identification = type(ctx, 1012).instantiate({
    browseName: { name: "Identification", namespaceIndex: ctx.diIdx },
    namespace: ctx.namespace,
    addInOf: machine,
    // the nameplate fields of IVendorNameplateType are Optional *properties*
    optionals: [
      "Manufacturer",
      "Model",
      "SerialNumber",
      "ProductInstanceUri",
      "DeviceRevision",
      "HardwareRevision",
      "SoftwareRevision",
      "Location",
      "YearOfConstruction",
      "InitialOperationDate",
    ],
  });
  // the nameplate fields are HasProperty children, so they must be looked up as properties
  setText(propChild(identification, "Manufacturer"), plate.manufacturer);
  setText(propChild(identification, "Model"), plate.model);
  setString(propChild(identification, "SerialNumber"), plate.serialNumber);
  setString(propChild(identification, "ProductInstanceUri"), plate.productInstanceUri);
  setString(propChild(identification, "DeviceRevision"), plate.deviceRevision ?? "");
  setString(propChild(identification, "HardwareRevision"), plate.hardwareRevision ?? "");
  setString(propChild(identification, "SoftwareRevision"), plate.softwareRevision ?? "");
  setString(propChild(identification, "Location"), plate.location ?? "");
  propChild(identification, "YearOfConstruction")?.setValueFromSource({
    dataType: DataType.UInt16,
    value: plate.yearOfConstruction ?? 0,
  });
  propChild(identification, "InitialOperationDate")?.setValueFromSource({
    dataType: DataType.DateTime,
    value: plate.initialOperationDate ?? new Date(0),
  });
  return identification;
}

export interface ComponentNameplate {
  browseName: string;
  manufacturer: string;
  serialNumber: string;
  deviceRevision?: string;
}

/**
 * Machinery Part 1 - MachineComponentsType (https://reference.opcfoundation.org/Machinery/v104/docs/11.2).
 */
export function createMachineComponents(
  ctx: MachineryContext,
  machine: UAObject,
  components: ComponentNameplate[],
): UAObject {
  const folder = type(ctx, 1006).instantiate({
    browseName: { name: "Components", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
  });
  components.forEach((component) => {
    const instance = ctx.namespace.addObject({
      browseName: component.browseName,
      componentOf: folder,
      typeDefinition: "BaseObjectType",
    });
    const identification = typeIn(ctx, ctx.machineryIdx, 1005).instantiate({
      browseName: { name: "Identification", namespaceIndex: ctx.diIdx },
      namespace: ctx.namespace,
      addInOf: instance,
      optionals: ["DeviceRevision"],
    });
    setText(propChild(identification, "Manufacturer"), component.manufacturer);
    setString(propChild(identification, "SerialNumber"), component.serialNumber);
    if (component.deviceRevision) {
      setString(propChild(identification, "DeviceRevision"), component.deviceRevision);
    }
  });
  return folder;
}

export interface StateMachine {
  object: UAObject;
  currentState: UAVariable;
  id: UAVariable;
  transitionTime: UAVariable;
  states: Map<string, NodeId>;
  /** Returns `true` when the state actually changed. */
  setState(name: string): boolean;
}

/**
 * The states and transitions live on the node set's type definition, so the instance is
 * turned into a node-opcua state machine: `setState` then writes `CurrentState`, `Id` and
 * raises the TransitionEventType event like a real controller does.
 */
interface PromotedStateMachine {
  setState(name: string): void;
  getStates(): BaseNode[];
  currentStateNode: BaseNode | null;
}

function createStateMachine(
  ctx: MachineryContext,
  typeId: number,
  browseName: string,
  parent: UAObject,
  stateNames: string[],
  host: UAObject,
): StateMachine {
  const object = promoteToStateMachine(
    type(ctx, typeId).instantiate({
      browseName: { name: browseName, namespaceIndex: ctx.machineryIdx },
      namespace: ctx.namespace,
      componentOf: parent,
      optionals: ["CurrentState.Id"],
    }),
  ) as unknown as UAObject & PromotedStateMachine;
  // the state machines live in Monitoring/Status but are AddIns of the machine item
  declareAddIn(host, object);
  return promoteStateMachine(object, stateNames, ctx);
}

/**
 * Turns a `MachineryItemState_StateMachineType` instance that a companion node set already
 * declared into a node-opcua state machine. Companion specifications such as OPC 40740 ship
 * their own item state placeholder inside `MachineryBuildingBlocks`, so the placeholder is
 * promoted instead of another building block being created next to it.
 */
export function promoteItemState(ctx: MachineryContext, object: UAObject): StateMachine {
  const promoted = promoteToStateMachine(object) as unknown as UAObject & PromotedStateMachine;
  // the companion node set already declares the placeholder as an AddIn of its host, so no
  // HasAddIn reference is added here
  return promoteStateMachine(promoted, ["NotAvailable", "OutOfService", "NotExecuting", "Executing"], ctx);
}

function promoteStateMachine(
  object: UAObject & PromotedStateMachine,
  stateNames: string[],
  ctx: MachineryContext,
): StateMachine {
  const states = new Map<string, NodeId>();
  object.getStates().forEach((state) => {
    states.set(state.browseName.name ?? "", state.nodeId);
  });
  stateNames.forEach((name) => {
    if (!states.has(name)) {
      throw new Error(`the node set does not declare the state '${name}'`);
    }
  });
  const currentState = objChild(object, "CurrentState") as UAVariable;
  const id =
    (propChild(currentState, "Id") as UAVariable) ??
    ctx.namespace.addVariable({
      browseName: "Id",
      propertyOf: currentState,
      dataType: DataType.NodeId,
    });
  const transitionTime = ctx.namespace.addVariable({
    browseName: "TransitionTime",
    propertyOf: currentState,
    dataType: DataType.DateTime,
  });
  return {
    object,
    currentState,
    id,
    transitionTime,
    states,
    setState: (name: string) => {
      const target = states.get(name);
      if (!target) {
        throw new Error(`the node set does not declare the state '${name}'`);
      }
      // node-opcua writes CurrentState on every call, so the transition is only
      // performed when the state really changes
      if (object.currentStateNode?.nodeId?.toString() === target.toString()) {
        return false;
      }
      object.setState(name);
      transitionTime.setValueFromSource({ dataType: DataType.DateTime, value: new Date() });
      return true;
    },
  };
}

/**
 * Machinery Part 1 - MachineryItemState_StateMachineType (https://reference.opcfoundation.org/Machinery/v104/docs/12.2).
 */
export function createItemState(ctx: MachineryContext, parent: UAObject, host: UAObject): StateMachine {
  return createStateMachine(
    ctx,
    1002,
    "MachineryItemState",
    parent,
    ["NotAvailable", "OutOfService", "NotExecuting", "Executing"],
    host,
  );
}

/**
 * Machinery Part 1 - MachineryOperationModeStateMachineType (https://reference.opcfoundation.org/Machinery/v104/docs/13.2).
 */
export function createOperationMode(ctx: MachineryContext, parent: UAObject, host: UAObject): StateMachine {
  const machine = createStateMachine(
    ctx,
    1008,
    "MachineryOperationMode",
    parent,
    ["None", "Setup", "Processing", "Maintenance"],
    host,
  );
  ctx.namespace.addVariable({
    browseName: "AllowedOperationModes",
    propertyOf: machine.object,
    dataType: DataType.UInt32,
    valueRank: 1,
    value: { value: [0, 1, 2, 3] },
  });
  ctx.namespace.addVariable({
    browseName: "AutomaticTransition",
    propertyOf: machine.object,
    dataType: DataType.Boolean,
    value: { value: true },
  });
  ctx.namespace.addVariable({
    browseName: "InitialOperationMode",
    propertyOf: machine.object,
    dataType: DataType.UInt32,
    value: { value: 1 },
  });
  return machine;
}

export interface StacklightLamp {
  signalOn: UAVariable;
  color: UAVariable;
  mode: UAVariable;
}

export interface MonitoringBundle {
  monitoring: UAObject;
  health: UAObject;
  deviceHealth: UAVariable | undefined;
  process: UAObject;
  status: UAObject;
  stacklight: UAObject;
  lamps: StacklightLamp[];
  itemState: StateMachine;
  operationMode: StateMachine;
}

/**
 * Machinery Part 1 - MonitoringType (https://reference.opcfoundation.org/Machinery/v104/docs/16.2),
 * including Health/DeviceHealth, Status with the two state machines, and an IA Stacklight.
 */
export function createMonitoring(
  ctx: MachineryContext,
  machine: UAObject,
  addInHost?: UAObject,
): MonitoringBundle {
  const monitoring = type(ctx, 1014).instantiate({
    browseName: { name: "Monitoring", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
    optionals: [
      "Health",
      "Health.DeviceHealth",
      "Process",
      "Status",
      "Status.Stacklight",
      "Status.Stacklight.StacklightMode",
      "Status.Stacklight.StackLevel",
    ],
  });
  const health = objChild(monitoring, "Health") as UAObject;
  const deviceHealth = varChild(health, "DeviceHealth");
  deviceHealth?.setValueFromSource({ dataType: DataType.Int32, value: 0 }); // NORMAL
  const process = objChild(monitoring, "Process") as UAObject;
  const status = objChild(monitoring, "Status") as UAObject;

  const stacklight = objChild(status, "Stacklight") as UAObject;
  const lamps: StacklightLamp[] = [];
  // IA SignalColor enumeration: Off=0, Red=1, Green=2, Blue=3, Yellow=4
  const colors = [1, 4, 2];
  colors.forEach((color, index) => {
    const lamp = typeIn(ctx, ctx.iaIdx, 1006).instantiate({
      browseName: `Lamp${index + 1}`,
      namespace: ctx.namespace,
      componentOf: stacklight,
      // IA 5.2.6: a lamp is switched on through its (optional) control channel
      optionals: ["SignalColor", "SignalMode", "IsPartOfBase"],
    });
    // IA section 5.2.1: the stack elements are ordered from the base of the stacklight
    stacklight.addReference({ referenceType: "HasOrderedComponent", nodeId: lamp.nodeId });
    propChild(lamp, "NumberInList")?.setValueFromSource({
      dataType: DataType.UInt32,
      value: index + 1,
    });
    varChild(lamp, "SignalColor")?.setValueFromSource({ dataType: DataType.Int32, value: color });
    varChild(lamp, "SignalMode")?.setValueFromSource({ dataType: DataType.Int32, value: 0 });
    // IA 5.2.6: a lamp is switched on through its control channel; the node set declares it
    // as a `<ControlChannel>` placeholder, so the instance is created explicitly
    const controlChannel = typeIn(ctx, ctx.iaIdx, 1008).instantiate({
      browseName: "ControlChannel",
      namespace: ctx.namespace,
      componentOf: lamp,
    });
    const signalOn = propChild(controlChannel, "SignalOn") as UAVariable;
    signalOn.setValueFromSource({ dataType: DataType.Boolean, value: false });
    varChild(controlChannel, "ChannelColor")?.setValueFromSource({
      dataType: DataType.Int32,
      value: color,
    });
    varChild(controlChannel, "SignalMode")?.setValueFromSource({ dataType: DataType.Int32, value: 0 });
    lamps.push({
      signalOn,
      color: varChild(lamp, "SignalColor") as UAVariable,
      mode: varChild(lamp, "SignalMode") as UAVariable,
    });
  });
  varChild(stacklight, "StacklightMode")?.setValueFromSource({
    dataType: DataType.Int32,
    value: 0,
  }); // Segmented

  const host = addInHost ?? machine;
  const itemState = createItemState(ctx, status, host);
  const operationMode = createOperationMode(ctx, status, host);

  return { monitoring, health, deviceHealth, process, status, stacklight, lamps, itemState, operationMode };
}

/**
 * Machinery Part 1 - NotificationsType (https://reference.opcfoundation.org/Machinery/v104/docs/18.2).
 */
export function createNotifications(ctx: MachineryContext, machine: UAObject): UAObject {
  return type(ctx, 1017).instantiate({
    browseName: { name: "Notifications", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
  });
}

/**
 * Machinery Part 1 - MachineryEquipmentFolderType (https://reference.opcfoundation.org/Machinery/v104/docs/17.2),
 * the "Equipment" folder of the basic server structure.
 */
export function createMachineryEquipment(ctx: MachineryContext, machine: UAObject): UAObject {
  return type(ctx, 1013).instantiate({
    browseName: { name: "MachineryEquipment", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
  });
}

/**
 * Folder aggregating the AddIns of a machine, as shown in the whitepaper (VDMA 40000) Figure 12.
 * The referenced AddIns keep their normal containment; the folder only provides the HasAddIn entry point.
 */
export function createMachineryBuildingBlocks(ctx: MachineryContext, machine: UAObject): UAObject {
  return ctx.namespace.addObject({
    browseName: { name: "MachineryBuildingBlocks", namespaceIndex: ctx.machineryIdx },
    nodeId: `ns=${ctx.namespace.index};s=${machine.browseName.name ?? "Machine"}-MachineryBuildingBlocks`,
    typeDefinition: "FolderType",
    componentOf: machine,
  });
}

/**
 * Machinery Part 1 - MachineryOperationCounterType (https://reference.opcfoundation.org/Machinery/v104/docs/14.2).
 */
export function createOperationCounter(ctx: MachineryContext, machine: UAObject): UAObject {
  const counter = type(ctx, 1009).instantiate({
    // the DefaultInstanceBrowseName of MachineryOperationCounterType is "OperationCounters"
    browseName: { name: "OperationCounters", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
  });
  propChild(counter, "OperationCycleCounter")?.setValueFromSource({
    dataType: DataType.UInt64,
    value: 0,
  });
  propChild(counter, "OperationDuration")?.setValueFromSource({
    dataType: DataType.Double,
    value: 0,
  });
  propChild(counter, "PowerOnDuration")?.setValueFromSource({
    dataType: DataType.Double,
    value: 0,
  });
  return counter;
}

/**
 * Machinery Part 1 - MachineryLifetimeCounterType (https://reference.opcfoundation.org/Machinery/v104/docs/15.2).
 */
export function createLifetimeCounter(
  ctx: MachineryContext,
  machine: UAObject,
  lifetime: { browseName: string; unit: EUInformation; startValue: number; limitValue: number },
): UAObject {
  const folder = type(ctx, 1015).instantiate({
    browseName: { name: "LifetimeCounters", namespaceIndex: ctx.machineryIdx },
    namespace: ctx.namespace,
    addInOf: machine,
  });
  const variable = ctx.namespace.addVariable({
    browseName: lifetime.browseName,
    componentOf: folder,
    dataType: DataType.Double,
    typeDefinition: new NodeId(NodeIdType.NUMERIC, 468, ctx.diIdx),
    value: { value: lifetime.startValue },
  });
  propChild(variable, "EngineeringUnits")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(EU_INFORMATION_DATA_TYPE, {
      namespaceUri: lifetime.unit.namespaceUri,
      unitId: lifetime.unit.unitId,
      displayName: lifetime.unit.displayName,
      description: lifetime.unit.description,
    }),
  });
  propChild(variable, "LimitValue")?.setValueFromSource({
    dataType: DataType.Double,
    value: lifetime.limitValue,
  });
  propChild(variable, "StartValue")?.setValueFromSource({
    dataType: DataType.Double,
    value: lifetime.startValue,
  });
  return folder;
}

export interface ProcessValueOptions {
  browseName: string;
  description?: string;
  engineeringUnit: EUInformation;
  euRange: { low: number; high: number };
  limits: ProcessValueLimits;
  deviation: ProcessValueDeviation;
  simulator: ProcessValueSimulator;
  /** initial setpoint; the simulation converges towards it */
  setpoint: number;
}

export interface ProcessValueBundle {
  processValue: UAObject;
  simulator: ProcessValueSimulator;
  analogSignal: UAVariable;
  percentageValue: UAVariable | undefined;
  setpoint: UAVariable;
  status: UAVariable;
  alarmSuppression: UAVariable;
  limitAlarm: UAObject;
  deviationAlarm: UAObject;
  limits: ProcessValueLimits;
  deviation: ProcessValueDeviation;
}

/**
 * Machinery Part 2 - ProcessValueType (https://reference.opcfoundation.org/Machinery/v104/docs/16.2.3)
 * with an absolute LimitAlarm and a DeviationAlarm driven by the ProcessValueSetpoint.
 */
export function createProcessValue(
  ctx: MachineryContext,
  parent: UAObject,
  options: ProcessValueOptions,
): ProcessValueBundle {
  const processValue = addIn(ctx, 1003).instantiate({
    browseName: { name: options.browseName, namespaceIndex: ctx.processValuesIdx },
    namespace: ctx.namespace,
    organizedBy: parent,
    optionals: [
      "AlarmSuppression",
      "Status",
      "ProcessValueSetpoint",
      "AnalogSignal.HighHighLimit",
      "AnalogSignal.HighLimit",
      "AnalogSignal.LowLimit",
      "AnalogSignal.LowLowLimit",
      "AnalogSignal.PercentageValue",
    ],
  });
  if (options.description) {
    processValue.setDescription(options.description);
  }
  // Part 8 §5.3: a condition source has to be the target of a HasEventSource reference
  parent.addReference({ referenceType: "HasEventSource", nodeId: processValue.nodeId });

  const analogSignal = objChild(processValue, "AnalogSignal") as UAVariable;
  // the node set declares AnalogSignal as `Number` (ValueRank -2); an alarm input has to
  // be a numeric scalar, so the instance is narrowed to the AnalogItemType Double signal
  analogSignal.dataType = coerceNodeId(DataType.Double);
  analogSignal.valueRank = -1;
  analogSignal.setValueFromSource({
    dataType: DataType.Double,
    value: options.simulator.currentValue,
  });
  propChild(analogSignal, "EURange")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(RANGE_DATA_TYPE, {
      low: options.euRange.low,
      high: options.euRange.high,
    }),
  });
  propChild(analogSignal, "EngineeringUnits")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(EU_INFORMATION_DATA_TYPE, {
      namespaceUri: options.engineeringUnit.namespaceUri,
      unitId: options.engineeringUnit.unitId,
      displayName: options.engineeringUnit.displayName,
      description: options.engineeringUnit.description,
    }),
  });
  const limits = [
    ["LowLowLimit", options.simulator.model.min],
    ["LowLimit", options.limits.lowLimit],
    ["HighLimit", options.limits.highLimit],
    ["HighHighLimit", options.simulator.model.max],
  ] as [string, number][];
  limits.forEach(([name, value]) => {
    varChild(analogSignal, name)?.setValueFromSource({ dataType: DataType.Double, value });
  });

  const percentageValue = varChild(analogSignal, "PercentageValue");
  if (percentageValue) {
    propChild(percentageValue, "EURange")?.setValueFromSource({
      dataType: DataType.ExtensionObject,
      value: ctx.addressSpace.constructExtensionObject(RANGE_DATA_TYPE, { low: 0, high: 100 }),
    });
  }

  const setpoint = objChild(processValue, "ProcessValueSetpoint") as UAVariable;
  // same as the AnalogSignal: the deviation alarm needs a numeric setpoint
  setpoint.dataType = coerceNodeId(DataType.Double);
  setpoint.valueRank = -1;
  setpoint.setValueFromSource({ dataType: DataType.Double, value: options.setpoint });
  propChild(setpoint, "EURange")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(RANGE_DATA_TYPE, {
      low: options.euRange.low,
      high: options.euRange.high,
    }),
  });
  propChild(setpoint, "EngineeringUnits")?.setValueFromSource({
    dataType: DataType.ExtensionObject,
    value: ctx.addressSpace.constructExtensionObject(EU_INFORMATION_DATA_TYPE, {
      namespaceUri: options.engineeringUnit.namespaceUri,
      unitId: options.engineeringUnit.unitId,
      displayName: options.engineeringUnit.displayName,
      description: options.engineeringUnit.description,
    }),
  });

  const status = objChild(processValue, "Status") as UAVariable;
  status.setValueFromSource({ dataType: DataType.UInt16, value: ProcessValueStatus.NONE });

  const alarmSuppression = objChild(processValue, "AlarmSuppression") as UAVariable;
  alarmSuppression.setValueFromSource({ dataType: DataType.UInt16, value: 0 }); // OFF

  // the alarms evaluate the input node as soon as they are installed: start the
  // signal at its initial value so no spurious alarm is raised at server startup
  analogSignal.setValueFromSource({ dataType: DataType.Double, value: options.simulator.currentValue });

  const limitAlarm = ctx.namespace.instantiateExclusiveLimitAlarm("ExclusiveLimitAlarmType", {
    browseName: "LimitAlarm",
    conditionName: `${options.browseName} absolute limit`,
    conditionOf: processValue,
    conditionSource: processValue,
    inputNode: analogSignal,
    lowLowLimit: options.limits.lowLowLimit ?? options.simulator.model.min,
    lowLimit: options.limits.lowLimit,
    highLimit: options.limits.highLimit,
    highHighLimit: options.limits.highHighLimit ?? options.simulator.model.max,
    optionals: ["ConfirmedState", "Confirm"],
  });
  limitAlarm.retain.setValueFromSource({ dataType: DataType.Boolean, value: true });

  const deviationAlarm = ctx.namespace.instantiateExclusiveDeviationAlarm({
    browseName: "DeviationAlarm",
    conditionName: `${options.browseName} deviation from setpoint`,
    conditionOf: processValue,
    conditionSource: processValue,
    inputNode: analogSignal,
    setpointNode: setpoint as unknown as UAVariableT<number, DataType.Double>,
    lowLowLimit: -(options.deviation.lowLowDeviation ?? options.deviation.lowDeviation * 2),
    lowLimit: -options.deviation.lowDeviation,
    highLimit: options.deviation.highDeviation,
    highHighLimit: options.deviation.highHighDeviation ?? options.deviation.highDeviation * 2,
  });
  deviationAlarm.retain.setValueFromSource({ dataType: DataType.Boolean, value: true });

  processValue.addReference({
    referenceType: "HasEventSource",
    nodeId: limitAlarm.nodeId,
  });
  processValue.addReference({
    referenceType: "HasEventSource",
    nodeId: deviationAlarm.nodeId,
  });

  // both alarms compute their state when they are installed; publishing the current
  // value once more makes them evaluate against the real signal and setpoint
  analogSignal.setValueFromSource({ dataType: DataType.Double, value: options.simulator.currentValue });

  return {
    processValue,
    simulator: options.simulator,
    analogSignal,
    percentageValue,
    setpoint,
    status,
    alarmSuppression,
    limitAlarm,
    deviationAlarm,
    limits: options.limits,
    deviation: options.deviation,
  };
}

/** Publish the current simulated value plus the derived `Status` and percentage. */
export function publishProcessValue(
  bundle: ProcessValueBundle,
  simulator: ProcessValueSimulator,
): void {
  setValueIfChanged(bundle.analogSignal, {
    dataType: DataType.Double,
    value: simulator.currentValue,
  });
  const span = simulator.model.max - simulator.model.min;
  const percent = ((simulator.currentValue - simulator.model.min) / span) * 100;
  setValueIfChanged(bundle.percentageValue, { dataType: DataType.Double, value: percent });
  setValueIfChanged(bundle.status, {
    dataType: DataType.UInt16,
    value: simulator.status(bundle.limits, bundle.deviation),
  });
}

/** Human readable summary of the machine's item state and operation mode. */
export function machineStatusText(monitoring: MonitoringBundle): string {
  const state = monitoring.itemState.currentState.readValue().value.value?.text ?? "Unknown";
  const mode = monitoring.operationMode.currentState.readValue().value.value?.text ?? "Unknown";
  return `MachineryItemState=${state}, MachineryOperationMode=${mode}`;
}

/**
 * Machinery Notifications (Part 1, section 18.2): a last message clients can read.
 * It is only written when the message really changed.
 */
export function reportNotification(
  ctx: MachineryContext,
  notifications: UAObject,
  message: string,
): boolean {
  let lastMessage = objChild(notifications, "LastMessage") as UAVariable | undefined;
  if (!lastMessage) {
    lastMessage = ctx.namespace.addVariable({
      browseName: "LastMessage",
      componentOf: notifications,
      dataType: DataType.LocalizedText,
    });
  }
  return setValueIfChanged(lastMessage, {
    dataType: DataType.LocalizedText,
    value: new LocalizedText({ locale: "en", text: message }),
  });
}

export function addGeneratesEvent(
  namespace: Namespace,
  eventSource: UAObject,
  eventType: UAEventType | ExpandedNodeId | string,
): UAEventType {
  eventSource.addReference({ referenceType: "GeneratesEvent", nodeId: eventType });
  return eventType as UAEventType;
}

export { MACHINERY_URI, PROCESS_VALUES_URI, DI_URI, IA_URI, QualifiedName, LocalizedText, coerceNodeId };
