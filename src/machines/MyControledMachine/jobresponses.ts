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

import {
  AddressSpace,
  DataType,
  ExtensionObject,
  LocalizedText,
  UADataType,
  Variant,
  coerceDateTime,
  coerceLocalizedText,
} from "node-opcua";
import { JobState } from "./enums";
import { Job } from "./job";

/**
 * Maximum number of job orders the server manages at the same time. It restricts the
 * length of JobOrderList and therefore of JobOrderResponseList as well
 * (ISA95JobOrderReceiverObjectType.MaxDownloadableJobOrders).
 */
export const maxManagedJobOrders = 100;

export interface JobResponseProvider {
  addressSpace: AddressSpace;
  jobResponseDataType: UADataType;
  stateDataType: UADataType;
}

/**
 * The Job Response of a job order, as ISA95JobResponseDataType
 * (https://reference.opcfoundation.org/ISA95JOBCONTROL/v200/docs/6.3.5).
 * The JobResponseID is created once per job order and stays stable, so the entry in
 * JobOrderResponseList, the JobOrderStatusEvent and the RequestJobResponse methods all
 * report the same response (see OPC 10031-4 6.2.7.1).
 */
export class JobResponseStore {
  private readonly responseIds = new Map<string, string>();

  constructor(private readonly provider: JobResponseProvider) {}

  jobResponse(job: Job): ExtensionObject {
    if (!this.responseIds.has(job.jobOrder.jobOrderID)) {
      this.responseIds.set(job.jobOrder.jobOrderID, `${job.jobOrder.jobOrderID}-response`);
    }
    return this.provider.addressSpace.constructExtensionObject(
      this.provider.jobResponseDataType,
      {
        JobResponseID: this.responseIds.get(job.jobOrder.jobOrderID),
        Description: coerceLocalizedText(null),
        JobOrderID: job.jobOrder.jobOrderID,
        StartTime: coerceDateTime(job.startTime ?? job.jobOrder.startTime),
        EndTime: coerceDateTime(job.endTime ?? job.jobOrder.endTime),
        JobState: [
          this.provider.addressSpace.constructExtensionObject(this.provider.stateDataType, {
            // https://reference.opcfoundation.org/ISA95JOBCONTROL/v200/docs/6.3.2
            BrowsePath: null,
            StateText: new LocalizedText({ locale: "en-EN", text: job.state }),
            StateNumber: job.stateNumber,
          }),
        ], // ISA95StateDataType[]
        JobResponseData: [], // ISA95ParameterDataType[]
        PersonnelActuals: [], // ISA95PersonnelDataType[]
        EquipmentActuals: [], // ISA95EquipmentDataType[]
        PhysicalAssetActuals: [], // ISA95PhysicalAssetDataType[]
        MaterialActuals: [], // ISA95MaterialDataType[]
      },
    );
  }

  jobResponseVariant(job: Job): Variant {
    return new Variant({
      value: this.jobResponse(job),
      dataType: DataType.ExtensionObject,
    });
  }

  /**
   * JobOrderResponseList: one entry for each job order in JobOrderList that is not in
   * AllowedToStart or NotAllowedToStart. It is derived from the job orders still managed
   * by JobOrderControl, so states always match JobOrderList and a job order removed from
   * JobOrderList is removed here too (OPC 10031-4 6.2.7.1).
   */
  jobResponseList(jobs: Job[]): ExtensionObject[] {
    return jobs
      .filter((job) => job.state !== JobState.AllowedToStart && job.state !== JobState.NotAllowedToStart)
      .map((job) => this.jobResponse(job));
  }

  /** Responses of all job orders in the given top level state. */
  jobResponsesByState(jobs: Job[], state: string): ExtensionObject[] {
    return jobs.filter((job) => job.state === state).map((job) => this.jobResponse(job));
  }

  /** Forget responses of job orders that are no longer managed. */
  forget(jobOrderId: string): void {
    this.responseIds.delete(jobOrderId);
  }
}

/**
 * Keeps the number of managed job orders below maxManagedJobOrders by clearing the oldest
 * job orders that already ended or were aborted.
 */
export function pruneFinishedJobOrders(
  jobOrders: Map<string, Job>,
  clearJobOrder: (jobOrderId: string, comment: LocalizedText[]) => void,
): void {
  if (jobOrders.size <= maxManagedJobOrders) {
    return;
  }
  const endedAt = (job: Job): number =>
    (job.endTime ?? job.startTime ?? new Date(0)).getTime();
  const finished = Array.from(jobOrders.values())
    .filter((job) => job.state === JobState.Ended || job.state === JobState.Aborted)
    .sort((a, b) => endedAt(a) - endedAt(b));
  for (const job of finished) {
    if (jobOrders.size <= maxManagedJobOrders) break;
    clearJobOrder(job.jobOrder.jobOrderID, []);
  }
}
