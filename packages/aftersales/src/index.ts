import type { BusinessPackage } from "@reckon/kernel";
import { assessAftersales } from "./assess.ts";
import { createBusinessService } from "./business-service.ts";
import { suggestNextStep } from "./handoff.ts";
import { systemPrompt } from "./prompt.ts";
import { queryAftersalesTool } from "./query-aftersales.ts";
import { queryAftersalesRulesTool } from "./query-aftersales-rules.ts";
import { queryOrderTool } from "./query-order.ts";
import { submitReturnTool } from "./submit-return.ts";

export interface AftersalesOptions {
  businessServiceUrl: string;
}

export function createAftersalesPackage(options: AftersalesOptions): BusinessPackage {
  const business = createBusinessService(options.businessServiceUrl);
  return {
    systemPrompt,
    tools: [
      queryOrderTool(business),
      queryAftersalesRulesTool(business),
      queryAftersalesTool(business),
      submitReturnTool(business),
    ],
    suggestNextStep,
    assess: assessAftersales,
  };
}
