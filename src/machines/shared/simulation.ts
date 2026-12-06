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

import { DataType, UAVariable } from "node-opcua";

/**
 * How a simulated process value behaves.
 *
 * The value is not random noise: it converges towards a target (the setpoint when
 * there is one, otherwise the nominal operating value), disturbed by a bounded
 * random walk and by occasional excursions, so that limit and deviation alarms
 * trigger in a way a real machine would produce them.
 */
export interface ProcessValueModel {
  /** engineering range of the signal */
  min: number;
  max: number;
  /** value the signal settles at when the setpoint is not moved */
  nominal: number;
  /** initial value */
  initialValue?: number;
  /** amplitude of the per-tick random walk */
  noise?: number;
  /** fraction of the distance to the target covered per tick (0..1) */
  convergence?: number;
}

/** Status enumeration of OPC UA Machinery Process Values (see ProcessValueType/Status). */
export enum ProcessValueStatus {
  NONE = 0,
  UNKNOWN = 1,
  BELOW_LOWLOW_LIMIT = 2,
  BELOW_LOW_LIMIT = 3,
  BELOW_LOWLOW_DEVIATION = 4,
  BELOW_LOW_DEVIATION = 5,
  WITHIN_TOLERANCE = 6,
  ABOVE_HIGH_DEVIATION = 7,
  ABOVE_HIGHHIGH_DEVIATION = 8,
  ABOVE_HIGH_LIMIT = 9,
  ABOVE_HIGHHIGH_LIMIT = 10,
}

export interface ProcessValueLimits {
  lowLowLimit?: number;
  lowLimit: number;
  highLimit: number;
  highHighLimit?: number;
}

/** Absolute limits and deviations from the setpoint, both expressed as offsets. */
export interface ProcessValueDeviation {
  lowLowDeviation?: number;
  lowDeviation: number;
  highDeviation: number;
  highHighDeviation?: number;
}

/**
 * A single process value, driven by a timer.
 *
 * `set()` lets a client write the setpoint (the value the simulation follows),
 * `read()` publishes the measured value together with the spec's `Status`.
 */
export class ProcessValueSimulator {
  readonly model: ProcessValueModel;
  private value: number;
  private setpoint: number | null = null;
  private bias = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(model: ProcessValueModel) {
    this.model = model;
    this.value = model.initialValue ?? model.nominal;
  }

  get currentValue(): number {
    return this.value;
  }

  get currentSetpoint(): number | null {
    return this.setpoint;
  }

  /** Push the signal away from its setpoint for `ticks` iterations. */
  disturb(amplitude: number, ticks = 8): void {
    this.bias = amplitude;
    setTimeout(() => {
      this.bias = 0;
    }, ticks * 1000);
  }

  setSetpoint(value: number): void {
    this.setpoint = value;
  }

  /** The target the value converges towards. */
  get target(): number {
    return this.setpoint ?? this.model.nominal;
  }

  tick(): number {
    const convergence = this.model.convergence ?? 0.2;
    const noise = this.model.noise ?? 0.5;
    const target = this.target + this.bias;
    const drift = (target - this.value) * convergence;
    const jitter = (Math.random() - 0.5) * 2 * noise;
    this.value = clamp(this.value + drift + jitter, this.model.min, this.model.max);
    return this.value;
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * The `Status` value of the spec's ProcessValueType: absolute limits take
   * precedence over deviations from the setpoint.
   */
  status(limits: ProcessValueLimits, deviation: ProcessValueDeviation | null): ProcessValueStatus {
    if (limits.lowLowLimit !== undefined && this.value < limits.lowLowLimit) {
      return ProcessValueStatus.BELOW_LOWLOW_LIMIT;
    }
    if (this.value < limits.lowLimit) {
      return ProcessValueStatus.BELOW_LOW_LIMIT;
    }
    if (limits.highHighLimit !== undefined && this.value > limits.highHighLimit) {
      return ProcessValueStatus.ABOVE_HIGHHIGH_LIMIT;
    }
    if (this.value > limits.highLimit) {
      return ProcessValueStatus.ABOVE_HIGH_LIMIT;
    }
    if (deviation && this.setpoint !== null) {
      const delta = this.value - this.setpoint;
      if (deviation.lowLowDeviation !== undefined && delta < -deviation.lowLowDeviation) {
        return ProcessValueStatus.BELOW_LOWLOW_DEVIATION;
      }
      if (delta < -deviation.lowDeviation) {
        return ProcessValueStatus.BELOW_LOW_DEVIATION;
      }
      if (deviation.highHighDeviation !== undefined && delta > deviation.highHighDeviation) {
        return ProcessValueStatus.ABOVE_HIGHHIGH_DEVIATION;
      }
      if (delta > deviation.highDeviation) {
        return ProcessValueStatus.ABOVE_HIGH_DEVIATION;
      }
    }
    return ProcessValueStatus.WITHIN_TOLERANCE;
  }
}

/**
 * Publish the simulated value on `variable`.
 *
 * `setValueFromSource` is used rather than a bound variable: alarms watch the
 * `value_changed` event of their input node, and only written values raise it.
 */
export function publishSimulatedValue(
  variable: UAVariable,
  simulator: ProcessValueSimulator,
  dataType: DataType = DataType.Double,
): void {
  variable.setValueFromSource({ dataType, value: simulator.currentValue });
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
