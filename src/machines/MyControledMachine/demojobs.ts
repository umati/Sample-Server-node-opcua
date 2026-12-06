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

import { LocalizedText } from "node-opcua";
import { ISA95_Method_ReturnCode, JobState } from "./enums";
import { Job } from "./job";
import { ISA95JobOrderDataType } from "./interfaces";

export interface DemoJobControl {
  storeJobOrder(
    jobOrder: ISA95JobOrderDataType,
    comment: LocalizedText[],
  ): ISA95_Method_ReturnCode;
  clearJobOrder(
    jobOrderId: string,
    comment: LocalizedText[],
  ): ISA95_Method_ReturnCode;
  jobOrders: Map<string, Job>;
}

/** How long a showcase job order runs before it is ended. */
const jobDurationMs = 15 * 1000;
/** Finished job orders are cleared soon after they end. */
const clearIntervalMs = 10 * 1000;
/**
 * A new showcase job order is deployed only after a gap, so the machine really spends
 * some time with no job order at all: JobOrderControl.CurrentState then carries
 * BadStateNotActive and the machinery states are idle.
 */
const redeployIntervalMs = 35 * 1000;

/**
 * Deploys showcase job orders so MyControledMachine really runs: without a client
 * calling the JobOrderControl methods the machine would stay idle forever and
 * Notifications/LastMessage would never change.
 */
export function startDemoJobCycle(control: DemoJobControl): void {
  let demoJobCounter = 0;
  let lastDeployedAt = 0;

  const deployDemoJobOrder = (): void => {
    demoJobCounter += 1;
    const jobOrderId = `DemoJobOrder-${demoJobCounter}`;
    lastDeployedAt = Date.now();
    const code = control.storeJobOrder(
      {
        jobOrderID: jobOrderId,
        description: [
          new LocalizedText({
            locale: "en",
            text: `Showcase job order ${demoJobCounter}`,
          }),
        ],
        workMasterID: [],
        startTime: new Date(),
        endTime: new Date(Date.now() + jobDurationMs),
        priority: 1,
        jobOrderParameters: [],
        personnelRequirements: [],
        equipmentRequirements: [],
        physicalAssetRequirements: [],
        materialRequirements: [],
      },
      [],
    );
    if (code !== ISA95_Method_ReturnCode.NoError) {
      return;
    }
    // NotAllowedToStart -> AllowedToStart; the job lifecycle interval starts and stops it
    control.jobOrders.get(jobOrderId)?.start();
  };

  const clearFinishedJobOrders = (): void => {
    Array.from(control.jobOrders.entries()).forEach(([jobOrderId, job]) => {
      if (job.state === JobState.Ended || job.state === JobState.Aborted) {
        control.clearJobOrder(jobOrderId, []);
      }
    });
  };

  deployDemoJobOrder();
  const timer = setInterval(() => {
    clearFinishedJobOrders();
    if (control.jobOrders.size === 0 && Date.now() - lastDeployedAt >= redeployIntervalMs) {
      deployDemoJobOrder();
    }
  }, clearIntervalMs);
  timer.unref?.();
}
